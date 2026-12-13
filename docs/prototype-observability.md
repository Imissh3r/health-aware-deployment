# Prototype observability

The [final prototype guide](final-prototype.md) covers the deployment
modes, Compose order and shutdown. The controller-enabled WP4B environment
used Nginx on 38080 and Grafana on 33000. The separately verified refined
project used a static stable route on 38180 and Grafana on 33100. Both
sets of ports were loopback-only. The projects and their data are retained.

## Private environment instructions

Use a fresh, dedicated checkout and Bash with OpenSSL. Confirm that
`.env.prototype` is ignored and absent, and that the project, volumes,
network and selected ports are unused. For example, with the proposed
project name and the default prototype ports, inspect the following.

```bash
git check-ignore .env.prototype
docker ps -a --filter label=com.docker.compose.project=health-aware-final-demo
docker volume ls --filter name=health-aware-final-demo
docker network ls --filter name=health-aware-final-demo
ss -ltn '( sport = :38080 or sport = :33000 )'
```

For empty stores only, generate credentials once. Stop if generation fails.
Keep the private file with its corresponding volumes across restarts.

```bash
(
  set -e -o noclobber
  umask 077
  db_password=$(openssl rand -hex 32)
  grafana_password=$(openssl rand -hex 32)
  printf 'POSTGRES_USER=prototype\nPOSTGRES_DB=prototype\nPOSTGRES_PASSWORD=%s\nPROTOTYPE_GRAFANA_USER=prototype-admin\nPROTOTYPE_GRAFANA_PASSWORD=%s\n' \
    "$db_password" "$grafana_password" > .env.prototype
)
stat -c '%a %n' .env.prototype
```

Expect mode 600. Never publish the file, expanded environment or full
resolved Compose output. Changing bootstrap values does not rotate existing
database credentials. Use the [setup sequence](final-prototype.md#future-controller-compatible-setup)
before running any services.

## Check the running stack

- Require HTTP 200 from Grafana `/api/health`, database `ok` and version
  13.4.0. During the initial bounded startup only, a refusal or reset before
  a response can be pending. A complete 503 with database `ok` and
  `apiserver` equal to `not ready` can also be pending. Never ignore a failed
  database check, interrupted response or regression after readiness.
- Inspect fresh logs for SQLite errors, locks, failed migrations and plugin
  problems. The refined startup completed migrations. Missing optional
  plugin and alerting provisioning directories produced log errors, and
  Grafana warned about duplicate plugin loading, a deprecated security
  setting and a provisioned external ID. The required checks below passed.
- Verify the provisioned `prototype-prometheus` datasource at
  `http://prometheus:9090`, its health and the six queries in
  `/d/prototype-observability`. Use the private login. Confirm the
  [dashboard definition](../infra/grafana/dashboards/prototype.json)
  matches the served panels.
- Inspect Prometheus `/api/v1/targets` and `/api/v1/status/runtimeinfo`
  internally. Expect two recent successful scrapes and 90-day retention.
  PostgreSQL, Prometheus, the application services and their metrics ports
  have no host publications in the integrated configuration.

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

In the verified copy, both historical scrape status and workload rate
matched the retained reference observations. The operator also inspected
12 December 2026, 03:10:21–03:20:21 UTC. Data ages out of a running TSDB.
New stores cannot reproduce that history. Preserve independent evidence
before migration and use verified copies for continuity checks.

## Shutdown

Use the [scoped shutdown](final-prototype.md#controlled-shutdown). Retain
the full Grafana directory, including any SQLite sidecars. Preserve the
Prometheus TSDB separately from the closed study's client evidence.
