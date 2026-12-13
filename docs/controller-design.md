# Deployment Controller Design

The [final guide](final-prototype.md) distinguishes the controller-enabled
WP4B demonstration at `3fb94ad` from the static refined environment at
`dd3a6ab`. These commands require a controller-managed Nginx directory,
a shared Compose environment and one routing operator. Set
`DEPLOYMENT_PROXY_URL` explicitly to the selected proxy's workload URL.
The fallback uses port 8080. Prometheus and Grafana observe traffic.
Controller decisions come from direct and routed HTTP probes.

## Candidate validation

Run `node tools/controller/validate.mjs` for a standalone decision.

The host CLI probes the running `candidate` service from inside the Compose network.
It uses the Node runtime in `app` to reach `http://candidate:3000`. An operator
starts the two application instances and Nginx using the `routing` profile.

The CLI checks `/health` and `/ready`, then makes five sequential `/api/work`
requests. A passing candidate returns HTTP 200 and version `2.0.0` on every
workload response. Each probe has its own timeout. The starting settings are a
1,500 ms timeout and a maximum workload latency of 1,000 ms per successful
response. The standalone validator accepts `--timeout-ms` and `--max-latency-ms`.
Promotion invokes the validator with its defaults.

Workload error rate is failed attempts divided by attempts. HTTP failures,
connection failures, and timeouts count as failed workload attempts. Version
and latency criteria are evaluated separately. Zero attempted workload
requests gives an undefined error rate, recorded as JSON `null`.

| Decision | Exit code | Meaning |
|---|---|---|
| `ELIGIBLE_FOR_PROMOTION` | 0 | The candidate met the validation criteria. |
| `REJECTED` | 2 | An observed health or workload result violated a criterion. |
| `INCONCLUSIVE` | 3 | The probe could run, but it returned insufficient evidence, for example a transport failure during an initial health check. |
| `FAILED` | 1 | A controller operation failed, such as a Compose execution error. |

Each invocation emits a JSON event with its decision, reason, timestamps, and
available probe results. Redirect stdout to save the event for a test run.
Standalone validation leaves the active Nginx configuration unchanged.

Acceptance checks use a healthy candidate and then a candidate configured to
return HTTP 500 on every workload request. They verify the logged decision and
fresh responses from version `1.0.0` at the proxy in both cases.

## Routing and comparison

Promotion and rollback use the verified Nginx switch. Validate the configuration,
reload it, and confirm the expected version and successful responses through
the proxy. If promotion verification fails after a switch, attempt to restore
the previously verified upstream and verify the result. Record the promotion
failure separately from the recovery outcome.

The [conventional controller](../tools/controller/conventional-release.mjs)
checks liveness and readiness, then switches without a workload gate.
In the later study the fault runner consumed an external alert and scheduled
a scripted restoration. The health-aware monitor confirms its own detection
under lock. The earlier [Frozen V1 study](formal-paired-trial-protocol.md)
used the monitor's operator-delay mode for a different comparison.

## Verified promotion

Run `node tools/controller/promote.mjs` from the host with the routing stack
running. Save stdout to retain the promotion event. The command expects the
saved Nginx config to point to `app` and a live response version of `1.0.0`.
It runs the existing validator before changing the upstream and records
`PROMOTION_BLOCKED` if validation rejects the candidate or is inconclusive.

The command replaces the config through a temporary file in the mounted
directory, tests it with `nginx -t`, and reloads Nginx. It records `PROMOTED`
after three consecutive fresh HTTP 200 responses identify version `2.0.0`.
Verification uses a five-second window and polls every 200 ms by default.
Use `--verification-window-ms` and `--verification-interval-ms` to adjust
these settings. The event records attempts, elapsed time, and the last result.

If the candidate config fails its syntax check, the CLI restores the saved
file and checks the live stable route. If reload was attempted, it tests and
reloads the saved file before checking the proxy. A failed promotion keeps its
own `PROMOTION_FAILED` result and records recovery as `RESTORED` only when the
file is restored, required Nginx operations succeed, and three fresh HTTP 200
responses identify version `1.0.0`. Other recovery results are `RECOVERY_FAILED`.
The CLI exits 1 on promotion failure even when recovery succeeds. Validation
rejection and inconclusive decisions retain exit codes 2 and 3.

A successful promotion leaves the candidate active. Attach the monitor
immediately using the deployment ID from the promotion event. Confirm healthy
observations and sole ownership before any post-promotion fault.

## Candidate-only workload fault

In an authorized isolated test, the candidate checks a container-local
file on each workload request. To introduce the controlled HTTP 500 fault
use `docker compose exec -T candidate touch /tmp/health-aware-workload-fault`.
Liveness and database readiness can still pass.

- **Before promotion**, require workload rejection, stable routing and
  settled ownership. Check the reason in the validation event.
- **After promotion**, keep the monitor active and capture the qualifying
  failures, locked confirmation and verified recovery for the same ID.
  Do not edit the live route to simulate recovery.

Once the decision and routing evidence are secure, clear the marker with
`docker compose exec -T candidate rm -f /tmp/health-aware-workload-fault`.
Verify unchanged container identity, direct candidate success and stable
routed responses. Clearing the marker does not promote the candidate.

## Runtime monitoring and ownership

Run `node tools/controller/monitor.mjs <deployment-id>` after promotion.
The monitor targets one `/api/work` probe per second through Nginx. Three
consecutive HTTP 500 responses containing the candidate version from the
manifest (currently `2.0.0`) trigger an ownership check. Any other result
breaks the streak. Each request, including its response body, has a
1,000 ms timeout.

Routine probes run outside the routing lock. When the lock is acquired,
require the monitored ID to match the active ID, the pending ID to be
`null`, the manifest to be `PROMOTED`, and the installed Nginx config
to match the saved candidate config byte for byte. Confirm the failure
with one fresh probe while holding the lock.

| Monitor event | Behaviour |
|---|---|
| `ROLLED_BACK` | The locked rollback verified the previous version and cleared routing ownership. Exit 0. |
| `LOST_OWNERSHIP` | The ownership check failed. Exit 2 without a confirmation probe. |
| `DEGRADATION_CLEARED` | The confirmation did not qualify. Release the lock, reset the streak, and continue probing. |
| `LOCK_BUSY` | Continue probing outside the lock. Retry on the next probe if the streak still qualifies. |
| `ROLLBACK_FAILED` | Recovery stopped before verifying the previous version. Exit 1. |
| `FINALIZATION_FAILED` | The previous version was verified and an ownership or manifest write failed. Exit 1. |
| `RECONCILIATION_REQUIRED` | An active deployment has an unresolved rollback. Exit 1 and use the operator command below. |
| `MONITOR_FAILED` | An input, state read, or controller operation failed. Exit 1. |

The CLI emits JSON lines on stdout. The rollback event includes timestamps
for detection, confirmation and recovery verification. Run
`node --test tools/controller/monitor.test.mjs` to check detection, lock
contention, stale ownership and recovery failures.

## Runtime rollback and operator reconciliation

The monitor keeps the routing lock through confirmation, recovery and
finalization. After a qualifying confirmation, record
`ROLLBACK_IN_PROGRESS` in the deployment manifest, atomically install the
exact previous Nginx config, run `nginx -t`, and reload Nginx. Require
three consecutive HTTP 200 responses from the previous version (currently
`1.0.0`) through the proxy within five seconds.

Record `RECOVERY_VERIFIED_PENDING_FINALIZATION` in the manifest before
clearing the active ID. The manifest preserves verification evidence.
The rollback is finalized when the shared routing record releases the
deployment ID. Reading the two records together distinguishes verified
recovery awaiting finalization from a finalized rollback without a
third metadata write.

On failure, the result records the failed step, installed-config status,
and last observed proxy response. A failure before the verified manifest
write leaves the manifest in progress if the initial attempt was recorded.
A failure clearing the ID preserves the verified manifest and the active
ID. Promotion refuses to replace an active deployment in either unresolved
state.

To resume an unresolved rollback after inspecting the failure, run
`node tools/controller/monitor.mjs --reconcile <deployment-id>`.
The command requires the same active ID, no pending promotion, and an
installed config matching either saved snapshot. It reuses the locked
test, reload, verification and finalization sequence. It exits 1 with
`RECONCILIATION_REFUSED` if there is no unresolved rollback for the owner
or the config conflicts with both snapshots. Ordinary monitoring surfaces
unresolved rollback for operator action.

The experiment driver records client-visible responses independently.

## Deployment handoff

Each promotion reserves a unique directory under `deployments/`. Save
`previous-nginx.conf`, `candidate-nginx.conf`, and `deployment.json` before
switching traffic. The snapshots retain the exact bytes used by the
promotion. The manifest records the deployment ID, expected versions,
config mode, state, and timestamps. The local records outlive the
promotion process and are ignored by Git.

Promotion holds the shared `routing.lock` using Linux `flock`. The same
lock guards rollback. The shared `active-deployment.json` has either
an active deployment ID, a pending deployment ID, or two null IDs.
After validation passes, publish the pending ID and mark the manifest
`PROMOTION_IN_PROGRESS` before writing the candidate config. After
proxy verification, mark the manifest `PROMOTED` and atomically replace
the shared record with the active ID. The shared record is authoritative
for handoff. A later monitor must match the active ID and the candidate
config before changing the route.

If final publication fails after a switch, restore and verify the previous
route. If the CLI exits with a pending ID, the next invocation checks
the saved route against that deployment's two snapshots. A recognized
route permits reloading and verifying the previous config under the lock.
Record `PROMOTION_INTERRUPTED` and clear the pending marker after
reconciliation. A config conflict or failed recovery leaves the pending
marker in place for investigation.

Keep snapshots, manifests and the routing record together. A manual file
replacement can leave stale ownership and invalidate the monitor's checks.
Preserve any unresolved state for explicit operator review.
