import { createServer } from 'node:http';
import { Counter, Histogram, Registry } from '@prometheus-io/client';

const routes = new Set(['/', '/health', '/ready', '/api/work']);

export function createMetrics() {
  const registry = new Registry();
  const requests = new Counter({
    name: 'http_requests_total',
    help: 'Application HTTP requests observed by the server',
    labelNames: ['route', 'outcome'],
    registers: [registry]
  });
  const duration = new Histogram({
    name: 'http_request_duration_seconds',
    help: 'Server-side duration of completed application HTTP responses',
    labelNames: ['route'],
    buckets: [0.005, 0.010, 0.025, 0.050, 0.100, 0.250, 0.500, 1, 2.5, 5],
    registers: [registry]
  });

  function recordRequest(req, res, next) {
    const start = process.hrtime.bigint();
    let recorded = false;

    function record(completed) {
      if (recorded) return;
      recorded = true;
      // Express supplies the matched route pattern, including for HEAD,
      // case-insensitive matches and the optional trailing slash.
      const path = req.route?.path;
      const route = routes.has(path) ? path : 'other';
      const outcome = completed ? `${Math.floor(res.statusCode / 100)}xx` : 'aborted';
      requests.inc({ route, outcome });
      if (completed) {
        duration.observe({ route }, Number(process.hrtime.bigint() - start) / 1e9);
      }
    }

    res.once('finish', () => record(true));
    res.once('close', () => record(res.writableFinished));
    next();
  }

  const listener = createServer(async (req, res) => {
    if (req.url !== '/metrics') {
      res.writeHead(404).end();
      return;
    }
    if (req.method !== 'GET') {
      res.writeHead(405, { Allow: 'GET' }).end();
      return;
    }
    try {
      const body = await registry.metrics();
      res.writeHead(200, { 'Content-Type': registry.contentType }).end(body);
    } catch (error) {
      console.error('Metrics exposition failed:', error.message);
      res.writeHead(500).end();
    }
  });

  return { recordRequest, listener };
}
