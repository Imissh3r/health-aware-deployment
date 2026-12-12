# Prototype workload interface

Use Node.js 24.24.0 LTS. The frontend pins React and React DOM 19.3.1, Vite 8.4.2, and
the DOM test tools in its package manifest and lockfile. From the worktree root:

```bash
cd apps/sample-app/ui
npm ci
npm test
npm run build
```

For local development, start the prototype with the observability runbook,
then run `npm run dev` here and open `http://127.0.0.1:5173/ui/`. The Vite
dev server forwards the metadata and workload calls to the loopback Nginx
listener. The combined image builds the frontend with Vite in a separate
stage and copies only its generated output into the Node.js runtime image.
When running Express from a checkout with no frontend build, backend APIs
remain available and the UI path returns HTTP 404.

## Manual browser check

After starting the isolated project, open `http://127.0.0.1:38080/ui/`.
Check that the application name and metadata version 1.0.0 appear.
Click **Run workload** once. Confirm the pending state and that the final
result shows HTTP 200, outcome, request number, workload version, browser
duration, and a readable JSON body. Click again and confirm numbering
advances. Reload with the browser cache enabled and then with it disabled.
Use responsive mode at a narrow viewport, tab to the button, and confirm
that the content remains usable and the browser console has no errors.
Check Grafana at `http://127.0.0.1:33000/d/prototype-observability` if needed.

Metadata comes from `GET /` on load and after a workload attempt.
`GET /api/work` is requested only on a button click, with caching bypassed
and one in-flight operation at a time. Workload and metadata versions
describe independent responses. The UI distinguishes 200, structured 500,
database 503, malformed responses, network failures, and an eight-second
timeout. The body is shown as text. Fields that were not received are
omitted.

Browser duration uses the monotonic performance clock from before fetch
until the body is read. It includes browser and network time through
Nginx and differs from the Prometheus application-side response histogram
and the closed experiment's client measurements.

The HTML revalidates on navigation and Vite's content-hashed assets are
cacheable for one year. Both WP3 slots serve the same frontend build.
During a switch between different builds, an already loaded page can
request hashes the new slot does not have. WP4 must verify cold and warm
loads and workload interactions before promotion, after promotion, and
after rollback under the actual delivered configuration.
