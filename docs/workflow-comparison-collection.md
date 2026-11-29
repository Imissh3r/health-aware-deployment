# Workflow-comparison collection controls

WP4 implements Draft v1.2 coordination for the three approved single-arm runners. Gate E supplies the actual seed, clean collection commit and verified environment. The example seed below is for inspection only.

```sh
node tools/experiments/formal-collection.mjs plan 01234567
node tools/experiments/formal-collection.mjs inspect /path/to/collection
node --test --test-isolation=none tools/experiments/{formal-collection,run-formal-healthy-release,run-formal-faulty-candidate,run-formal-post-rollout-degradation,workflow-client-classifier,formal-trial-classifier}.test.mjs
```

The CLI is read-only. `plan` emits a draft with null Git and environment fields. `inspect` checks the manifest by regenerating it, replays the ledger, and displays the next eligible arm or the reason collection is blocked. The tests exercise the same collection API with fixture runners, a fixture verifier and separate `fixture-evidence` directories. Fixture ledgers are labeled and cannot dispatch live runners.

## Manifest

Schema version 1 records the protocol revision, algorithm, lowercase hex seed, full Git revision, frozen environment metadata, schedule ID and ordered pairs. Each pair contains the scenario, pair ID, assigned order and its original attempt. Each arm records position, H/C assignment, trial ID and intended Driver V1 run ID. The schedule ID is `wc-` plus SHA-256 of the compact JSON provenance object assembled by the generator.

`sha256-fisher-yates-v1` shuffles four `HC` and four `CH` entries independently for each scenario. For each descending Fisher–Yates index, take the first four bytes of SHA-256 of the UTF-8 text `sha256-fisher-yates-v1:<seed>:<scenario>:<counter>` as a big-endian unsigned integer. The decimal counter starts at zero per scenario and advances for every draw. Reject integers in the incomplete modulo bucket at the top of the 32-bit range, then reduce modulo the number of available positions. The manifest lists S1, S2, S3 in that order, with eight pairs each. Pair IDs append the scenario and pair ordinal to the schedule ID. Attempt IDs append `r01`, `r02` or `r03`, and trial IDs append H or C. Replacements keep their pair's original order.

## Coordinator API

- `generateCollectionManifest({ seed, gitRevision, frozen })` and `initializeCollection(directory, manifest, { mode })` create the plan and publish it into a new directory. Use an existing parent directory and a local filesystem with hard-link and directory-fsync support.
- `openCollection(directory, { verifyEnvironment })` exposes `inspect()`, `runNext()`, `reconcile(details)` and `decidePair(details)`. Each `runNext()` attempts at most one arm. The formal API dispatches the approved scenario runner. Fixture mode requires an explicit injected runner map and never falls back to live runners.
- The formal admission check requires the expected branch, exact Git revision, clean checkout, frozen hostname, explicit `COMPOSE_PROJECT_NAME` and `DEPLOYMENT_PROXY_URL`, and a verifier supplied by the collection operator. The verifier receives a copy of the expected metadata and must independently observe and return `{ gitRevision, frozen }` for comparison on every launch. Frozen metadata contains the host, Compose project, canonical loopback proxy URL, stable config SHA-256, environment fingerprint, sanitized effective Compose config digest and reference, immutable image digests by service and preflight reference. The verifier should report only sanitized failure reasons. Each runner also runs its own preflight.
- The manifest and numbered ledger events are create-once. The coordinator publishes each ledger event via a flushed temporary file and an exclusive hard link. A durable start precedes runner invocation and records the assigned and attempted arm, evidence path and process owner. The outcome event preserves the full returned summary after checking it against the runner's evidence file. Each event includes a manifest hash, sequence, timestamp and mode. Runner artifacts remain in their own create-once directories.

## Continuation and adjudication

- An arm can start only at the next manifest position. The coordinator requires the runner's `nextArmAllowed`, compatible cleanup status and a verified reset with evidence before continuing. A preflight mismatch or unsafe reset blocks further launches. A recorded start without an outcome also blocks launches, including after a restart.
- `reconcile` requires `authorizedBy`, `reason`, `evidenceRef`, `operationsSettled: true` and `resetVerified: true`. The operator must positively verify settlement and stable reset and reference that evidence. A still-active starting coordinator cannot be reconciled. An interrupted arm with a usable summary can recover that summary in place. A missing or unusable summary requires `aborted: true`, which preserves partial evidence and leaves validity undecided. The same trial ID is never launched again after a start. A reconciled preflight failure can retry admission because the arm was never started.
- A technically valid round advances after both arms, regardless of workflow outcome. An invalid, uncertain or aborted result leaves the pair pending review after both slots are resolved. `decidePair` records `retain` or `replace` with an authorizer, reason and evidence reference. Replacement also requires the affected `invalidTrialId`, `matchingInvalid: true` and a `technicalReason`. An uncertain or aborted result needs an explicit `adjudicatedValidity: 'invalid'` finding supported by the review evidence. The decision links both preceding trial IDs. After `r03`, retain the available evidence and record the remaining shortfall in the disposition.
- Gate E must designate the authorized coordinator, collection directory, reviewers and source of reset evidence for the frozen environment. Use one collection directory per authorized schedule on that environment. The ledger enforces exclusion within that directory. Gate E must also supply the independent live environment verifier and freeze the host, effective Compose configuration and bindings, immutable image identities, source revision, protocol, preflight report and final seed. Final evidence packaging and metric selection belong to WP5.

## Comparison stack for an authorized rehearsal

The persistent `compose.comparison.yaml` override replaces the two published-port lists. Select it explicitly with the base file. It requires Compose 2.24.4 or newer for the `!override` tag. The override selects the historical comparison project, Nginx loopback port 18080 and stable app loopback port 13000. The base defines the internal candidate and database, database volume and read-only Nginx runtime mount.

Run the following only after live startup is separately authorized. Keep these exports in the shell that will invoke the rehearsal API so the runner and its controller subprocesses select the same files.

```sh
cd /home/sree_odin/projects/health-aware-workflow-comparison
unset COMPOSE_PATH_SEPARATOR
export COMPOSE_PROJECT_NAME=health-aware-workflow-comparison
export COMPOSE_FILE="$(pwd -P)/compose.yaml:$(pwd -P)/compose.comparison.yaml"
export DEPLOYMENT_PROXY_URL=http://127.0.0.1:18080/api/work
docker compose --profile routing up -d --no-build --no-recreate --pull never
```

Before startup, verify the existing comparison containers' image IDs, mount and volume, and verify that both intended host ports are free. The startup command preserves existing containers and their volume. Gate D must still verify the running ports, service health, fault flag and stable route. Compose obtains credentials from its usual local environment or ignored `.env` file.

## Real rehearsal provenance

Use `generateRehearsalManifest({ sessionId, gitRevision, frozen, arms })` with a unique session ID and an ordered array of selected `{ scenario, arm }` values. Initialize a new collection directory with `initializeCollection(directory, manifest, { mode: 'rehearsal' })`. Store it separately from formal and archived evidence. Operate only one active collection or rehearsal against the comparison stack at a time. There is no seed, pair, or replacement round in a rehearsal plan. Trial IDs begin with `rehearsal-` and evidence lives under `rehearsal-evidence/`.

Read the plan and ledger with the existing offline `inspect` command. For an authorized live call use `openCollection(directory, { expectedMode: 'rehearsal', verifyEnvironment })` and call `runNext()` once per selected arm. The explicit mode is also required for `reconcile()`. Rehearsal execution applies the existing clean-checkout, Git, host, environment, and reset checks and requires the comparison Compose file list above. The operator's verifier must independently check the rehearsal environment. Reuse the same directory and manifest on resume. An unsafe outcome or unresolved start blocks continuation until explicitly reconciled. Started IDs are never reused. To rehearse another arm after finishing the plan, authorize a new session with a new ID.

## Operator launcher for the first S1 H rehearsal

`tools/experiments/run-s1-rehearsal.mjs` supports one fixed S1 H arm. It uses the exports in **Comparison stack for an authorized rehearsal** above. Run from the reviewed clean `workflow-comparison` checkout on WSL. Supply the full Git revision approved for rehearsal, including this launcher after review and commit. Select one unused session ID. The evidence destination is derived as `experiments/results/rehearsal-<session>` and must be absent. The results parent must already exist at its normal repository path.

```sh
node tools/experiments/run-s1-rehearsal.mjs check \
  --session d2-first --git-revision "$APPROVED_REVISION"
```

`check` prints the proposed manifest and sanitized facts. It uses Git, Docker metadata and Compose rendering, reads the stable route files, and checks tool versions, including `flock --version`. It creates no files and performs no HTTP requests, lock acquisition, container exec, or trial operations. Review the printed `manifest.frozen.environmentFingerprint` before any authorization to execute.

**Future execution command — not run during Gate D2.5**

```sh
node tools/experiments/run-s1-rehearsal.mjs execute \
  --session d2-first --git-revision "$APPROVED_REVISION" \
  --fingerprint "$REVIEWED_FINGERPRINT" --authorize-s1-h
```

Set `APPROVED_REVISION` and `REVIEWED_FINGERPRINT` to the reviewed literal values. Execution reobserves the environment and checks the fingerprint before initializing WP4. It writes create-once sanitized Compose and preflight artifacts into the new rehearsal directory, then calls WP4 `runNext()` once. WP4's injected verifier independently reobserves the environment again at admission and verifies the artifacts against their expected content. A change detected there records a WP4 preflight block without invoking S1. A session left behind by a crash, blocked admission, or unsafe reset requires WP4 inspection and authorized reconciliation. The launcher refuses to reopen it or retry the arm.

Use a WSL shell that grants Node child processes permission to run Git, Docker Compose and `flock`. The metadata check establishes read-only child-process access when run from that shell. S1 still requires Docker exec for candidate preflight and Nginx operations, Node IPC for Driver V1 and the monitor, and `flock` on the inherited routing-lock descriptor. These live capabilities are outside the metadata check. Operate a single rehearsal or collection against the comparison stack.

### Fingerprint and provenance

Both check and execution use the same observer. Canonical bytes are UTF-8 compact JSON with object keys sorted recursively by JavaScript's default string order, arrays kept in semantic order, and one trailing LF. SHA-256 is encoded as lowercase hex.

- `comparison-compose.redacted.json` is the `s1-rehearsal-compose/v1` projection of the effective model. It covers the project, ordered files, profile, named network and volume, and the four services' image/build references, ports, mounts, dependency targets, profiles, allowed app settings, and database health check. Dependency health conditions and the Nginx mount policy are validated before serialization. Its canonical bytes produce `composeConfigSha256`.
- `rehearsal-preflight.json` is the `s1-rehearsal-environment/v1` facts object. It binds Git HEAD, WSL hostname and kernel, tool versions, project, proxy URL, ordered Compose files, the projected Compose digest, the runtime stable-config digest, bridge identity, volume name and creation metadata, and per-service container and image IDs. Hashing its canonical bytes produces `environmentFingerprint`.
- Compose credentials are checked for presence and equality with running container settings in memory. Credentials, arbitrary container environment values and command stderr are omitted from the artifacts and hashes. This means a change in credentials alone is not a fingerprint change. The running comparison identities, mounts, bindings and health metadata must agree with the effective model. Missing required observations or mismatches fail the check.
- WP4 calls its image identity field `imageDigests`. For this launcher those values are Docker Engine image IDs, corroborated by the running container and local image inspection. The field does not assert registry manifest digests or image signatures.

These are locally reproducible rehearsal facts. Gate E still requires independently bound source and environment provenance, immutable image provenance, and full evidence artifact integrity. The launcher does not establish application response or fault absence through metadata. The approved S1 live preflight makes those checks after authorization.

## Operator launcher for one S2 C rehearsal

Use the same comparison exports, canonical provenance recipe and clean WSL checkout as for S1. Select a new session ID, such as `d3-s2-c`, distinct from `d2-first`. Set `APPROVED_REVISION` to the full reviewed commit containing the launcher.

**Future read-only check (NOT EXECUTED during implementation)**

```sh
node tools/experiments/run-s2-rehearsal.mjs check \
  --session d3-s2-c --git-revision "$APPROVED_REVISION"
```

Review the one-arm `S2 / C` manifest and its `manifest.frozen.environmentFingerprint`. The check only reads source and comparison metadata and creates no session or evidence.

**Future execution, after separate S2 C authorization**

```sh
node tools/experiments/run-s2-rehearsal.mjs execute \
  --session d3-s2-c --git-revision "$APPROVED_REVISION" \
  --fingerprint "$REVIEWED_FINGERPRINT" --authorize-s2-c
```

Use the reviewed fingerprint from the same session's check. Execute requires candidate Docker exec, Driver V1 IPC and the inherited routing lock. It reobserves the environment before initialization and at WP4 admission. An existing session requires offline inspection and any applicable authorized reconciliation.

Review `summary.json`, `events.jsonl` and `classifier.json` under the session's `rehearsal-evidence/` directory. Check the three preparation intervals, the alert's source samples, the actual alert-to-restore interval, cutoff and follow-up attribution, and verified stable reset with the fault flag absent. `collection_complete` indicates safe completion of the assigned slot. Use the evidence to assess validity and workflow outcome separately.

## Operator launcher for one S2 H rehearsal

The dedicated launcher fixes the assignment to one S2 H arm. Use the comparison-stack exports and canonical provenance recipe above on the reviewed clean `workflow-comparison` checkout. Confirm that the proposed session `d4-s2-h` is unused and that `experiments/results/rehearsal-d4-s2-h` is absent. Set `APPROVED_REVISION` to the full reviewed revision containing the S2 H launcher.

**Future read-only metadata check**

```bash
node tools/experiments/run-s2-h-rehearsal.mjs check \
  --session d4-s2-h \
  --git-revision "$APPROVED_REVISION"
```

Review the fixed S2 H manifest and `manifest.frozen.environmentFingerprint` for the actual approved source revision and observed environment. Use that reviewed fingerprint for execution. The previous S2 C fingerprint requires a fresh check and review for this revision and environment.

**Future live execution, after separate S2 H authorization**

```bash
node tools/experiments/run-s2-h-rehearsal.mjs execute \
  --session d4-s2-h \
  --git-revision "$APPROVED_REVISION" \
  --fingerprint "$REVIEWED_FINGERPRINT" \
  --authorize-s2-h
```

Execution uses the shared independent environment observations before initialization and at WP4 admission. It initializes a fresh rehearsal session, publishes create-once provenance artifacts and attempts one arm. Blocked or interrupted sessions require separate review. The launcher refuses to reopen an existing session.

Review the manifest, provenance and ledger alongside `summary.json`, `events.jsonl`, `classifier.json`, controller output and the Driver V1 files under `rehearsal-evidence/`. Check the following evidence.

- Stable preflight with the candidate fault flag absent, prospective Driver V1 clock alignment, and completion of the five-second warm-up before fault activation.
- Candidate-only fault write and independent direct observations of workload HTTP 500/version 2.0.0 with HTTP 200 from health and readiness.
- All three preparation intervals (acknowledgment to confirmation, confirmation to deployment, and acknowledgment to deployment) and the five-second confirmation-to-deployment tolerance.
- Actual health-aware workload validation and controller outcome, sampled public stable continuity, and public candidate exposure accounting.
- Successful prevention and recovery inapplicability when supported by the evidence. If unexpected promotion or rollback occurs, retain the outcome and review routing ownership, monitor admission and settlement, and rollback attribution.
- Complete primary request accounting and observed natural follow-up through Driver completion.
- Explicit cleanup attribution, confirmed fault absence, and verified stable reset.

Successful prevention is the expected workflow outcome. Preserve unfavorable outcomes and assess each on its evidence. `collection_complete` describes safe completion of the assigned slot. Assess experimental validity, workflow outcome and measurement completeness separately.

## Prerequisites for the remaining single-arm launchers

Use the comparison-stack exports and canonical provenance recipe above. Run the future metadata check from the clean reviewed checkout. Set `APPROVED_REVISION` to the full reviewed commit containing the launcher. Confirm that the proposed session and its `experiments/results/rehearsal-<session>` directory are unused. Review the returned fixed assignment and set `REVIEWED_FINGERPRINT` to the fingerprint observed for that approved revision and environment.

Each future execution requires separate arm-specific authorization and successful prerequisite verification. The shared launcher independently observes the environment before initialization and again at WP4 admission. It publishes create-once rehearsal provenance and calls WP4 once. Preserve adverse outcomes and stage failures. Assess the workflow outcome, experimental validity and measurement completeness separately from safe slot completion.

Review the manifest, provenance snapshots and ledger with the trial summary, events, classifier, controller logs and Driver V1 artifacts. Record missing or incomplete evidence for the affected measures.

## Operator launcher for one S1 C rehearsal

**Future read-only metadata check**

```bash
node tools/experiments/run-s1-c-rehearsal.mjs check \
  --session d7-s1-c \
  --git-revision "$APPROVED_REVISION"
```

**Future live execution, after separate S1 C authorization**

```bash
node tools/experiments/run-s1-c-rehearsal.mjs execute \
  --session d7-s1-c \
  --git-revision "$APPROVED_REVISION" \
  --fingerprint "$REVIEWED_FINGERPRINT" \
  --authorize-s1-c
```

Review this arm's acceptance evidence.

- Stable preflight, prospective Driver V1 clock alignment, completed warm-up and sufficient primary horizon.
- Actual conventional health and readiness validation, switch outcome and candidate-version client responses.
- Earliest certifiable sustained candidate-service milestone, including deployment-overhead applicability and clock bounds.
- Primary accounting and natural follow-up, with recovery metrics marked inapplicable where supported.
- Explicit post-observation cleanup restoration and verified stable reset.

## Operator launcher for one S3 H rehearsal

**Future read-only metadata check**

```bash
node tools/experiments/run-s3-h-rehearsal.mjs check \
  --session d7-s3-h \
  --git-revision "$APPROVED_REVISION"
```

**Future live execution, after separate S3 H authorization**

```bash
node tools/experiments/run-s3-h-rehearsal.mjs execute \
  --session d7-s3-h \
  --git-revision "$APPROVED_REVISION" \
  --fingerprint "$REVIEWED_FINGERPRINT" \
  --authorize-s3-h
```

Review this arm's acceptance evidence.

- Initial health-aware rollout outcome, independent candidate verification, the required settling interval and prospective horizon checks.
- Candidate-only fault activation and the fault-write origin evidence, including acknowledgment or uncertainty.
- Actual detection timing, lock-held actionable confirmation and owned automatic rollback when observed.
- Client exposure, failed requests, sampled disruption, the earliest certifiable recovery milestone and separate primary and supplementary recovery classifications.
- Full Driver and observer lifecycle, settled operations, clear attribution of workflow recovery and cleanup, explicit fault clearance and verified stable reset.

## Operator launcher for one S3 C rehearsal

**Future read-only metadata check**

```bash
node tools/experiments/run-s3-c-rehearsal.mjs check \
  --session d7-s3-c \
  --git-revision "$APPROVED_REVISION"
```

**Future live execution, after separate S3 C authorization**

```bash
node tools/experiments/run-s3-c-rehearsal.mjs execute \
  --session d7-s3-c \
  --git-revision "$APPROVED_REVISION" \
  --fingerprint "$REVIEWED_FINGERPRINT" \
  --authorize-s3-c
```

Review this arm's acceptance evidence.

- Initial conventional rollout outcome, independent candidate verification, the required settling interval and prospective horizon checks.
- Candidate-only fault activation and the fault-write origin evidence, including acknowledgment or uncertainty.
- Actual detection timing, qualifying alert samples, the scripted operator delay and owned conventional restoration when observed.
- Client exposure, failed requests, sampled disruption, the earliest certifiable recovery milestone and separate primary and supplementary recovery classifications.
- Full Driver and observer lifecycle, settled operations, clear attribution of workflow recovery and cleanup, explicit fault clearance and verified stable reset.

## Single-operator cross-session admission

The operator approved one operator, one comparison stack, one active collection and no concurrent or unattended execution on November 28, 2026. This procedure applies to every admission, including rehearsals. WP4 enforces holds for the collection being opened. The routing lock protects routing operations. Cross-session stop-all enforcement depends on operator compliance.

The registered parent for this checkout is the canonical repository `experiments/results` directory. The six restricted launchers call `launchReviewedRehearsal` in `tools/experiments/rehearsal-environment.mjs`, which derives `experiments/results/rehearsal-<session>` and checks the parent resolves to that repository path. The existing registered WP4 roots are `rehearsal-d2-first`, `rehearsal-d3-s2-c`, `rehearsal-d4-s2-h`, `rehearsal-d7-s1-c`, `rehearsal-d7-s3-h`, `rehearsal-d7-s3-h-r01` and `rehearsal-d7-s3-c` under that parent. Older pilot directories are historical artifacts, not approved WP4 execution roots. The `initializeCollection(directory, manifest, { mode })` API accepts caller-supplied paths, and scenario runners receive a caller-supplied evidence root. Those capabilities grant no permission to use another root. No additional rehearsal or formal root is authorized by this register. A later authorization must explicitly name the canonical destination and controlling launcher or coordinator before it is added.

Before each arm, the operator records the canonical checkout and comparison project, approved launcher or coordinator invocation, registered roots and enumeration result, intended collection and assignment, and current authorization. Compare the register with prior authorizations, durable execution records, the actual launcher path derivation and approved configuration. Enumerate the parent, classify every entry, and account for all collection manifests and ledgers. Check that no other launcher, checkout, project, coordinator, Driver or recovery process was used or remains active. An unexplained path, conflicting configuration, incomplete execution history, or unreadable root is a stop-all condition.

Inspect each existing WP4 root with the read-only `node tools/experiments/formal-collection.mjs inspect <directory>` command. Check effective ledger state, unfinished starts, reset holds, controller/monitor settlement, ownership and outstanding operations. Record independently verified stable reset and settlement observations with time, source artifact references and digests. Reconciliation requires separate explicit authorization and the existing append-only operator record. Keep the original invalid outcome and consumed trial ID. After reconciliation, re-inspect all roots and record a separate authorization to resume the exact approved next assignment. An alternate launcher, session directory or root cannot clear a hold.

| Observed condition | Decision |
| --- | --- |
| All registered collections safely complete, register proven complete, authorized intended next assignment, stable reset and operations independently verified | Safe to continue with the explicitly authorized assignment |
| Unresolved `reset_blocked` collection | Stop all |
| Interrupted or unfinished attempt | Stop all |
| Pending or uncertain controller, monitor, lock or ownership state | Stop all |
| Reconciled invalid attempt with preserved outcome, verified reset/settlement, no other hold and explicit resume authorization | Safe to continue with the explicitly authorized assignment |
| Registered root unreadable, not enumerable, missing unexpectedly, or ambiguous | Stop all |
| Configuration or execution history disagrees with the register | Stop all |
| Attempted continuation through another session while a hold exists | Stop all |
| Concurrent, unattended, or unauthorized launcher attempted | Stop all |

Any future concurrency or unattended model requires separate approval and an enforced admission design. This procedure cannot prevent an independent process from bypassing it.

## Runtime admission evidence

The prospective `trigger_admission_limit_ns` is the conservative schedule horizon, while `trigger_admission_closure` records the parent observing closure. Historical S3 `trigger_admission_end_ns` was only a prospective limit. Driver lifecycle evidence distinguishes the last observed slot, last completion, drain bounds and process exit. A complete final-slot drain may precede the nominal horizon. Parent stop requests and worker closure observations are separate events. Worker closure records an observed local transition when available, not an assumed IPC delivery timestamp.

The health-aware worker checks admission at lock entry and again before calling the original rollback operation, after the lock-held ownership and degradation checks. Closure that wins before the final gate prevents rollback and suppresses an actionable confirmation marker for that refused operation. Already-admitted operations retain ownership and may settle under the existing guard. The 30-second settlement deadline remains anchored to observed Driver finalization, and unresolved operations block normal cleanup and continuation.

### Approved offline provenance

The verified bootstrap checks separately approved source, runtime, manifest
and scope before importing the execution coordinator. Production operations
and real-runner invocation remain locked. Production database transport and
runtime qualification are pending.

The isolated execution path retains an admission commitment before durable
dispatch intent. After intent publication, it validates the final freshness
sample and records it in memory before synchronous invocation. The terminal
or interruption record and its commitment retain that evidence when available.
An intent or an absent final sample cannot establish dispatch. Uncertain
termination or process loss retains the hold and consumed identity. The
observer, post-arm check and WP5 derive the epoch from retained material
identities, excluding permitted idle-client count changes.

The existing rehearsal launchers retain their historical behavior.
