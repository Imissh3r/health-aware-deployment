# Final prototype guide

Use the [two-service quick start](../README.md#try-the-application) to explore
the UI from source. Use this guide to interpret the verified deployments,
prepare an isolated demonstration or trace a release back to its image.
The host runs the controller. GitHub Actions ends at image delivery.

## Choose the right environment

| Scope | Source and routing | Evidence |
|---|---|---|
| Original integrated prototype (WP4B) | `3fb94adf50f429ca0c5c454264b76bef365a857d`, controller-managed Nginx on 38080, Grafana on 33000 | Faulty candidate blocked, healthy candidate promoted, sustained post-promotion fault automatically rolled back |
| Refined presentation | `dd3a6abe943c268bb095ebf35e2d49020ea27119`, static stable Nginx on 38180, Grafana on 33100 | Both slots checked directly, routed stable workloads, browser and dashboard checks, retained data and shutdown verified |
| Future refined controller demonstration | Same refined image in both slots with a new project, private override and controller-managed bind | Proposed configuration. Requires separate setup and verification before use |

Both historical projects are stopped and retained. The refined project
mounted `infra/nginx/conf.d` directly. The controller writes to
`runtime/nginx/conf.d`. Identical initial file bytes do not connect those
directories. Never run the promotion controller against the static project.

## Runtime contract

The [multi-stage image](../apps/sample-app/Dockerfile) builds the React UI
with Vite and runs Express as the unprivileged Node user. The JavaScript
backend uses a [PostgreSQL pool](../apps/sample-app/db.js) with up to five
connections per process. Both slots reach `db:5432`. The workload exercises
database connectivity with `SELECT 1` and requires no business tables.

| GET path | Meaning |
|---|---|
| `/` | JSON application metadata and the responding instance's version |
| `/health` | HTTP 200 liveness independent of database readiness |
| `/ready` | HTTP 200 after a database query, 503 on database failure |
| `/api/work` | Versioned workload with process counter. Success returns 200, a simulated failure returns 500 and database unavailability returns 503 |
| `/ui/` | Built [browser interface](prototype-frontend.md) and links to hashed assets |
| `/metrics` on port 9464 | Internal application metrics when enabled |

The [server](../apps/sample-app/server.js) increments the workload counter
before delay, fault evaluation and SQL. `ERROR_EVERY_N_REQUESTS` controls
periodic failures and `RESPONSE_DELAY_MS` adds delay in milliseconds. Both
are zero in the prototype overlay. Only the candidate opts into
`WORKLOAD_FAULT_FILE`. The selected marker affects workload requests while
liveness and database readiness can remain successful.

Prometheus scrapes each slot every five seconds with a two-second timeout.
The [dashboard](../infra/grafana/dashboards/prototype.json) shows scrape
status, workload request rate, HTTP 5xx rate, aborted request rate, completed
p95 duration and completed observation rate. A successful scrape establishes
metrics availability. Use versioned responses through Nginx to establish
routing. Direct validation, monitoring and browser traffic can all contribute
to slot counters. See [metric definitions](application-metrics.md).

## Future controller-compatible setup

These are preparation instructions for a **new** environment. The additional
override described below is required and is not supplied in this repository.

Use a dedicated checkout of the refined revision on Linux or WSL 2, Bash,
Docker Engine with Linux containers, Compose supporting `!reset` and
`!override` (tested with 5.7.0), Node.js 24.24.0, npm 11.21.3, OpenSSL,
`flock`, `ss` and curl. Use a compatible Linux amd64 runtime and authorized
GHCR access. The [version record](prototype-modernization.md) lists exact
dependency and infrastructure versions.

1. Choose an unused project name and free loopback ports. The examples assume
   `health-aware-final-demo`, 38080 and 33000. Check both Windows and Linux
   listeners on WSL. Check stopped containers, existing networks and volumes
   too. A separate project name alone cannot isolate host files.
2. Create an ignored, owner-only `.env.prototype` in that checkout using the
   [private environment instructions](prototype-observability.md). Retain it
   with the new volumes. Do not reuse historical credentials or writable data.
3. Prepare a separately reviewed, private Compose override outside Git. Set
   `app.image` to the full refined reference below, remove `app.build` with
   `!reset null`, and set both application pull policies to `never`. The
   [delivery overlay](../compose.prototype-delivery.yaml) already removes
   `candidate.build` and sets its image from the supplied digest. Verify both
   resolved references. Do not build over the historical `:wp4a` tags.
4. Keep the directory bind from [compose.yaml](../compose.yaml). Its host
   source is `runtime/nginx/conf.d`, mounted read-only at `/etc/nginx/conf.d`
   inside Nginx. Keep `deployments/` private to this checkout. Use the
   [prototype overlay](../compose.prototype.yaml) with dedicated project-scoped
   `db-data-wp4a`, `prometheus-data-wp4a` and `grafana-data-wp4a` volumes.
   Fresh stores have no historical observations. For a continuity check,
   restore verified copies into separate empty destinations first.

From the checkout root in each shell, set `DEMO_OVERRIDE` to the absolute
path of the reviewed override. Stop on any failure or unexpected identity.

```bash
unset POSTGRES_USER POSTGRES_PASSWORD POSTGRES_DB PROTOTYPE_GRAFANA_USER PROTOTYPE_GRAFANA_PASSWORD
unset COMPOSE_DISABLE_ENV_FILE
: "${DEMO_OVERRIDE:?Set the absolute path of the reviewed private override}"
export COMPOSE_PROJECT_NAME=health-aware-final-demo
export COMPOSE_ENV_FILES="$PWD/.env.prototype"
export COMPOSE_PROFILES=routing
export COMPOSE_FILE="$PWD/compose.yaml:$PWD/compose.prototype.yaml:$PWD/compose.prototype-delivery.yaml:$DEMO_OVERRIDE"
export PROTOTYPE_CANDIDATE_DIGEST=sha256:2007aa9289a110fa12df1318c535e92039f89c32f65edc80323cc10adf95d280
export DEPLOYMENT_PROXY_URL=http://127.0.0.1:38080/api/work
docker compose config --quiet
docker compose config --services
docker compose config --images
```

Inspect the resolved configuration privately. Require only Nginx and Grafana
published on loopback, the project default network, internal database and
metrics ports, read-only infrastructure binds and no shared writable paths.
Check the local image identities before starting. Obtain missing images by
approved references separately. Keep startup free of builds and pulls.

Run `node tools/controller/init-nginx-runtime.mjs` once from the new checkout. It preserves an
existing file. Require a single stable `proxy_pass http://app:3000;`, no
active or pending deployment, and no residual fault marker. Start one
service at a time with the following command pattern, setting `SERVICE`
to each of `db`, `app`, `candidate`, `nginx`, `prometheus`, `grafana` in order.

```bash
docker compose up -d --no-deps --no-build --no-recreate --pull never "${SERVICE:?Select one service}"
docker compose ps --all
```

Detached startup alone does not establish readiness. Bound each operation
and check the expected running inventory before advancing. Verify fresh
native health for this start, authenticated SQL, both workload versions and
the stable proxy. Allow Grafana up to 300 seconds from initial running
confirmation. Check database health, current scrapes, retention and all six
queries as described in the [observability guide](prototype-observability.md).
Stop on unresolved operations, instability or a failed required check.

With the example ports, open [the UI](http://127.0.0.1:38080/ui/) and
[Grafana](http://127.0.0.1:33000/d/prototype-observability). Confirm the
actual image IDs, source labels, asset hashes, headers and stable route
before considering any traffic change. Verify `/health`, `/ready` and
`/api/work` in each slot. Check that the dashboard is provisioned and that
`/metrics` on the application port and proxy returns 404. Use the internal
Prometheus targets to check the separate metrics listeners.

## Controller lifecycle

Only proceed in a prepared controller-enabled environment with supervision,
a bounded recovery plan and separate authorization for controlled faults.

1. Check `curl --noproxy '*' -fsS "$DEPLOYMENT_PROXY_URL"` for stable
   `1.0.0`. The standalone check is `node tools/controller/validate.mjs`.
2. `node tools/controller/promote.mjs` runs validation itself. It requires
   liveness, readiness and five successful workload responses identifying
   `2.0.0` within the latency threshold. Inspect the decision and exit code.
   A blocked promotion must leave stable traffic intact.
3. After `PROMOTED`, use the returned ID immediately in
   `node tools/controller/monitor.mjs <deployment-id>`. Replace the
   placeholder with the actual ID. Keep the process supervised. Verify
   routed HTTP 200 from `2.0.0` and healthy monitor observations.
4. The monitor requires three consecutive candidate-version HTTP 500s.
   It checks ownership and snapshot bytes under lock and confirms the fault
   with a new probe. It restores the previous configuration, tests and
   reloads Nginx, and verifies three successful stable responses before
   releasing ownership. Require `ROLLED_BACK`, cleared IDs and stable traffic.
   Manual restoration cannot establish automatic recovery.

See [controller design](controller-design.md) for fault handling, interrupted
operations and reconciliation. The conventional commands are
`node tools/controller/conventional-release.mjs switch` and
`node tools/controller/conventional-release.mjs restore <deployment-id>`.
They use a health-only gate and explicit restoration. The formal runner
supplied the alert and scripted delay.

## Delivery and branch roles

The intended canonical branch is `main`. Preserve `workflow-comparison` as
the formal implementation milestone, `ci-cd-integration` for the
[earlier delivery](ci-cd-integration.md), and protected
`prototype-integration` as the trusted application and publication ref.

The [prototype workflow](../.github/workflows/prototype-delivery.yaml)
validates pushes and pull requests targeting `prototype-integration`. It
tests the application, builds the combined image and smoke-tests that image
against PostgreSQL. Pushes to `main` trigger neither validation nor publication.

For an authorized release, verify the intended branch SHA and ensure the
workflow file is on the default branch. Select **Prototype delivery → Run
workflow → prototype-integration** in GitHub Actions. Packaging, upload and
publication require `workflow_dispatch` in `Imissh3r/health-aware-deployment`
on protected `refs/heads/prototype-integration`. A dispatch on `main` cannot
publish. Preserve these guards when restoring the default branch.

The publisher checks the saved artifact checksums, loads the tested image,
checks its ID and OCI revision and publishes `prototype-sha-<full-sha>`.
For independent verification compare the downloaded ZIP with GitHub's
artifact digest, validate member safety and checksums, hash the saved image
configuration and compare the registry manifest, layers, OCI source and
revision. Use the digest for deployment.

[Refined delivery run 49015845976](https://github.com/Imissh3r/health-aware-deployment/actions/runs/49015845976)
produced the following identities.

```text
Source         dd3a6abe943c268bb095ebf35e2d49020ea27119
Image          ghcr.io/imissh3r/health-aware-deployment@sha256:2007aa9289a110fa12df1318c535e92039f89c32f65edc80323cc10adf95d280
Configuration  sha256:be48cd6d18a28e1eaa18255768efc2515dcee2e55a57f9e5b5ac7afbccec3b90
```

A later documentation commit on `main` does not change the image source
revision or require republication.

## Automated tests

Use a clean source checkout with Node selected from `.nvmrc`. The first
backend run assumes no pre-existing UI build. Run from the repository root
in this order, stopping on any error.

```bash
(cd apps/sample-app && npm ci && npm test)
(cd apps/sample-app/ui && npm ci && npm test && npm run build)
(cd apps/sample-app && VERIFY_BUILT_UI=true npm test)
node --test tools/driver/driver.test.mjs tools/controller/monitor.test.mjs \
  tools/controller/init-nginx-runtime.test.mjs tools/controller/conventional-release.test.mjs
```

This is the local test subset from prototype delivery. The workflow also
builds and smoke-tests the image. The [browser checklist](prototype-frontend.md)
covers presentation and real browser caching separately.

## Research evidence

The [Frozen V1 protocol](formal-paired-trial-protocol.md) compared automatic
rollback with a scripted operator delay after detection. The later formal
study compared **workflows**, including prevention before exposure. Its
[collection controls](workflow-comparison-collection.md) and
[analysis rules](workflow-comparison-analysis.md) define the evidence units.

| Scenario | Authenticated matched pairs | Comparison |
|---|---:|---|
| S1 | 6 | Healthy release |
| S2 | 8 | Candidate already failing at release |
| S3 | 8 | Workload degradation after a healthy release |

The accepted cross-collection reconciliation accounted for all **48 original
starts** and authenticated **22 of 24 planned pairs**. Six historical S1 pairs
and sixteen later S2/S3 pairs retained their original evidence. Two historical
S1 provenance shortfalls remained, one involving reset and sealing and the
other observer finalization. No outcomes were transferred. The operator
accepted the reconciliation for dissertation reporting. A single collection
report cannot establish the combined result.

The conventional fault scenarios used an external alert after three
consecutive candidate-version HTTP 500 responses and a scripted ten-second restoration delay. This models
a response policy without measuring human participants. Interpret detection,
recovery, observed downtime, failed requests, recovery success and deployment
overhead using the applicable scenario denominators, censoring and timing
bounds. Prevention and recovery are distinct outcomes. The single-host
HTTP 500 study supports descriptive comparisons within its tested scope.
It establishes neither statistical significance nor general production
reliability. Private evidence stays outside Git.

### Functional verification boundaries

- R04 retained its HOLD after a supplementary journal timeout and repeated
  diagnostic. Its completed integrated measurements were accepted separately.
- Session B retained its HOLD. Prevention and promotion passed, followed by
  an explicit safety restoration. A separate B3 continuation demonstrated
  automatic rollback. Earlier PostgreSQL incidents remain unexplained.
- The first refined startup retained its HOLD after an inspection exceeded
  the clock coverage budget. A separately authorized compatibility check
  used three successful observations about five seconds apart, followed by
  Windows browser checks. Clock discrepancies remain unexplained. The
  samples do not demonstrate uninterrupted native health-history coverage.
- The earlier Grafana exit 137 did not recur. The refined run recorded plugin
  exits, all modules stopped and exit 0. The earlier cause remains unresolved.

These demonstrations contribute no additional formal trials.

## Controlled shutdown

First settle routing ownership, clear any authorized test marker, verify
stable traffic and resolve any monitor process. Close the dashboard or pause
refresh as a precaution. From the same isolated shell, verify the project,
container IDs and mounts before stopping only that project.

```bash
docker compose --project-name "$COMPOSE_PROJECT_NAME" stop grafana prometheus nginx candidate app db
docker compose --project-name "$COMPOSE_PROJECT_NAME" ps --all
```

Record exit codes and fresh shutdown logs, verify PostgreSQL's completed
checkpoint and shutdown, inspect Grafana plugin termination and check that
the loopback ports are free. Retain the volumes, images, environment file
and routing records. Avoid volume deletion, pruning or repeated restarts.
