# Prototype observability

Run these commands from the root of the `prototype-integration` worktree
using Node.js 24.24.0 LTS, Bash, OpenSSL and Docker Compose v5.7.0. The overlay uses
Prometheus `prom/prometheus:v3.13.7`, Grafana `grafana/grafana:13.4.0-ubuntu`,
and PostgreSQL 17.12 and Nginx 1.30.9 Alpine images. It builds
`health-aware-prototype-app:wp4a` and `health-aware-prototype-candidate:wp4a`
from the same modernized app source. Runtime version settings distinguish
the stable (1.0.0) and candidate (2.0.0) services.

## Isolated startup

For the existing prototype, keep `.env.prototype` and start with the
validated `-wp4a` volume copies. See the [modernization runbook](prototype-modernization.md)
before migrating an existing WP3 installation. The credential creation
command below applies only to a fresh project.


On first use, verify that the project name and both ports are available.
Generate the ignored private environment file once. Keep the same file
for subsequent starts with these volumes.

```bash
git check-ignore .env.prototype
docker ps -a --filter label=com.docker.compose.project=health-aware-prototype
docker volume ls --filter name=health-aware-prototype
docker network ls --filter name=health-aware-prototype
ss -ltn '( sport = :38080 or sport = :33000 )'
(
  set -e -o noclobber
  umask 077
  printf 'POSTGRES_USER=prototype\nPOSTGRES_DB=prototype\nPOSTGRES_PASSWORD=%s\nPROTOTYPE_GRAFANA_USER=prototype-admin\nPROTOTYPE_GRAFANA_PASSWORD=%s\n' \
    "$(openssl rand -hex 32)" "$(openssl rand -hex 32)" > .env.prototype
)
stat -c '%a %n' .env.prototype  # expect 600
```

Set the following in each operator shell. The controller inherits these
settings and uses the same worktree's `runtime/nginx/` and `deployments/`.

```bash
unset POSTGRES_USER POSTGRES_PASSWORD POSTGRES_DB PROTOTYPE_GRAFANA_USER PROTOTYPE_GRAFANA_PASSWORD COMPOSE_DISABLE_ENV_FILE
export COMPOSE_FILE="$PWD/compose.yaml:$PWD/compose.prototype.yaml"
export COMPOSE_ENV_FILES="$PWD/.env.prototype"
export COMPOSE_PROJECT_NAME=health-aware-prototype
export COMPOSE_PROFILES=routing
export DEPLOYMENT_PROXY_URL=http://127.0.0.1:38080/api/work

node tools/controller/init-nginx-runtime.mjs
docker compose config --quiet
docker compose config --services
docker compose config --images
docker compose pull --policy missing db nginx prometheus grafana
docker run --rm --network none --entrypoint /bin/promtool \
  --mount "type=bind,src=$PWD/infra/prometheus/prometheus.yml,dst=/etc/prometheus/prometheus.yml,readonly" \
  prom/prometheus:v3.13.7 check config /etc/prometheus/prometheus.yml
docker compose build app candidate
docker compose up -d --no-build --pull never --wait --wait-timeout 120
```

The stack publishes Nginx at `http://127.0.0.1:38080` and Grafana at
`http://127.0.0.1:33000`. Sign in with the credentials in the private
environment file and open `/d/prototype-observability`. Grafana uses the
internal data source UID `prototype-prometheus`. Compose does not publish
host ports for Prometheus, PostgreSQL, either app, or the metrics listeners.

## Read the dashboard

Prometheus uses Compose DNS to scrape `app:9464/metrics` and
`candidate:9464/metrics` every five seconds with a two-second timeout.
Both targets are in `sample-app` with static `slot` labels. A slot
identifies a service. Direct candidate probes do not establish public
candidate exposure or change Nginx routing.

The dashboard uses scrape health (`up`), total request rate, HTTP 5xx rate,
and aborted request rate from `http_requests_total`. It uses
`http_request_duration_seconds` for estimated p95 and completed
observation rate. Workload panels select `route="/api/work"` and use
one-minute rates grouped by slot. P95 is an estimate from server-side
histogram buckets. Observation rate provides context when traffic is sparse.
The dissertation's closed study used client-side measurements separately.

Series are created lazily. An outcome never observed is absent. A
previously sampled counter can yield a zero rate when it stops changing.
A newly sampled series needs at least two points for a rate, and p95
requires completed observations. Failed scrapes show DOWN in the status
panel. Time-series panels leave missing values as gaps.

## Bounded functional demonstration

Run a few requests through Nginx and directly to the candidate. Observe
both slots before injecting a fault. Allow at least two scrapes before
checking rates, and repeat the candidate failure after an intervening scrape
to capture a positive 5xx rate on the initially lazy series.

```bash
for i in 1 2 3; do curl --noproxy '*' -fsS "$DEPLOYMENT_PROXY_URL"; echo; done
docker compose exec -T app node -e 'fetch("http://candidate:3000/api/work").then(async r => console.log(r.status, await r.text()))'
sleep 11
(
  set -e
  trap 'docker compose exec -T candidate rm -f /tmp/health-aware-workload-fault' EXIT
  docker compose exec -T candidate touch /tmp/health-aware-workload-fault
  for i in 1 2; do
    docker compose exec -T app node -e 'fetch("http://candidate:3000/api/work").then(async r => { console.log(r.status, await r.text()); if (r.status !== 500) process.exitCode = 1; })'
    sleep 6
  done
)
docker compose exec -T app node -e 'fetch("http://candidate:3000/api/work").then(async r => { console.log(r.status, await r.text()); if (!r.ok) process.exitCode = 1; })'
```

If interrupted, explicitly clear `/tmp/health-aware-workload-fault` in
the prototype candidate using the trap command above. Leave routing under
the existing controller. This check does not exercise promotion or recovery.

## Storage and shutdown

Prometheus uses `storage.tsdb.retention.time: 90d` and the persistent
`health-aware-prototype_prometheus-data-wp4a` volume. This policy applies to
operational monitoring data only. It is a time window, so disk use depends
on sample volume and series cardinality. While running, inspect usage with
`docker compose exec -T prometheus du -sh /prometheus` and inspect the
volume identity with `docker volume inspect health-aware-prototype_prometheus-data-wp4a`.

```bash
docker compose --project-name health-aware-prototype stop grafana prometheus nginx candidate app db
docker compose --project-name health-aware-prototype ps --all
```

The stop command preserves the prototype containers, network and volumes
for the next development phase.
