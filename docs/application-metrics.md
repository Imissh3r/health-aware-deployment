# Application request metrics

Metrics are disabled by default. Set `METRICS_ENABLED=true` to enable them.
The flag accepts the exact values `true` and `false`. With metrics enabled,
`METRICS_PORT` defaults to `9464` and accepts decimal TCP ports from 1 to
65535. With metrics disabled, the port setting is ignored.

The metrics HTTP listener serves `GET /metrics` on its own port. Other
paths return 404 and other methods on that path return 405. Keep this
listener on the internal network. The application port and Nginx continue
to serve the existing application endpoints. If either required listener
fails to bind in metrics-enabled mode, the process reports the listener
and port and exits with an error.

- `http_requests_total{route,outcome}` counts server-observed requests once.
  Completed responses are grouped by final HTTP status class, from `2xx`
  through `5xx`. Prematurely closed responses count as `aborted`. Use the
  `5xx` series for server-error counts.
- `http_request_duration_seconds{route}` records completed responses only.
  It measures server-side elapsed time with a monotonic clock. Buckets
  are 0.005, 0.010, 0.025, 0.050, 0.100, 0.250, 0.500, 1, 2.5, and 5
  seconds, plus the implicit infinite bucket.

Labels use the matched Express route pattern. They are limited to `/`,
`/health`, `/ready`, `/api/work`, and `other`. Scrapes never enter the
application middleware. Health checks, controller workload probes and
user requests do enter it. A finished server response does not establish
successful client receipt. Metrics are in memory and reset on process
restart. The registry uses `@prometheus-io/client@0.16.1`. Prometheus will assign stable and candidate target labels in WP2.

Run `npm ci` and `npm test` from `apps/sample-app` with Node.js 24.
The tests use ephemeral HTTP listeners and a controlled PostgreSQL
client double. Container-image and real PostgreSQL checks are deferred
to WP2.
