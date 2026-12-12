import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { pool } from './db.js';

const app = express();

const PORT = process.env.PORT || 3000;
const VERSION = process.env.APP_VERSION || '1.0.0';
const WORKLOAD_FAULT_FILE = process.env.WORKLOAD_FAULT_FILE;

// Testing response delay failures
function readNonNegativeInt(name) {
  const raw = process.env[name];
  if (raw === undefined) return 0;

  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0) {
    console.error(`${name} must be a non-negative integer (got "${raw}")`);
    process.exit(1);
  }
  return value;
}

const ERROR_EVERY_N_REQUESTS =
  readNonNegativeInt('ERROR_EVERY_N_REQUESTS');

const RESPONSE_DELAY_MS =
  readNonNegativeInt('RESPONSE_DELAY_MS');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const metricsEnabled = process.env.METRICS_ENABLED ?? 'false';
const metricsPort = process.env.METRICS_PORT ?? '9464';

if (metricsEnabled !== 'true' && metricsEnabled !== 'false') {
  console.error('METRICS_ENABLED must be true or false');
  process.exit(1);
}
if (metricsEnabled === 'true' &&
    (!/^[1-9][0-9]*$/.test(metricsPort) || Number(metricsPort) > 65535)) {
  console.error('METRICS_PORT must be an integer from 1 to 65535');
  process.exit(1);
}

let metrics;
if (metricsEnabled === 'true') {
  const { createMetrics } = await import('./metrics.js');
  metrics = createMetrics();
  app.use(metrics.recordRequest);
}

const uiDirectory = fileURLToPath(new URL('./ui/dist/', import.meta.url));
app.use('/ui', express.static(uiDirectory, {
  setHeaders(response, path) {
    // Vite puts generated, content-hashed assets in this directory.
    response.setHeader('Cache-Control', path.startsWith(uiDirectory + 'assets/')
      ? 'public, max-age=31536000, immutable'
      : 'no-cache');
  }
}));

// root endpoint
app.get('/', (req, res) => {
  res.json({
    message: 'Health-aware deployment sample app',
    version: VERSION
  });
});

// health endpoint
app.get('/health', (req, res) => {
  res.status(200).json({ status: 'ok' });
});

// Readiness check: verify database connectivity
app.get('/ready', async (req, res) => {
  try {
    await pool.query('SELECT 1');

    res.status(200).json({
      status: 'ready'
    });
  } catch (error) {
    console.error('Database readiness check failed:', error.message);

    res.status(503).json({
      status: 'not_ready',
      reason: 'database_unavailable'
    });
  }
});

let workRequestCount = 0;

app.get('/api/work', async (req, res) => {
  workRequestCount += 1;

  if (RESPONSE_DELAY_MS > 0) {
    await sleep(RESPONSE_DELAY_MS);
  }

  const runtimeFaultActive = WORKLOAD_FAULT_FILE && existsSync(WORKLOAD_FAULT_FILE);
  if (
    runtimeFaultActive ||
    (ERROR_EVERY_N_REQUESTS > 0 &&
      workRequestCount % ERROR_EVERY_N_REQUESTS === 0)
  ) {
    return res.status(500).json({
      status: 'error',
      message: 'Simulated failure',
      request: workRequestCount,
      version: VERSION
    });
  }


  try {
    await pool.query('SELECT 1');
  } catch (error) {
    console.error('Workload database query failed:', error.message);

    return res.status(503).json({
      status: 'error',
      reason: 'database_unavailable',
      request: workRequestCount,
      version: VERSION
    });
  }

  res.json({
    status: 'ok',
    request: workRequestCount,
    version: VERSION
  });

});

const startupMessage = () => console.log(`App version ${VERSION} listening on port ${PORT}`);
const server = metrics ? createServer(app) : app.listen(PORT, startupMessage);
const listeners = [server];
if (metrics) listeners.push(metrics.listener);

let stopping = false;
const startupAbort = metrics ? new AbortController() : undefined;

async function shutdown(reason, exitCode = 0) {
  if (stopping) return;
  stopping = true;
  startupAbort?.abort();
  console.log(`${reason}, shutting down`);

  // Close listeners before draining connections or closing the shared pool.
  const closed = listeners.map(listener => new Promise(resolve => {
    listener.close(() => resolve());
    listener.closeIdleConnections();
  }));

  setTimeout(() => {
    console.log('Closing remaining HTTP connections...');
    for (const listener of listeners) listener.closeAllConnections();
  }, 1000).unref();

  setTimeout(() => {
    console.error('Forced shutdown after timeout');
    process.exit(1);
  }, 3000).unref();

  await Promise.all(closed);
  console.log('HTTP listeners closed');

  try {
    await pool.end();
    console.log('PostgreSQL connection pool closed');
    process.exit(exitCode);
  } catch (error) {
    console.error('Failed to close PostgreSQL pool:', error.message);
    process.exit(1);
  }
}

process.on('SIGTERM', () => shutdown('SIGTERM received'));
process.on('SIGINT', () => shutdown('SIGINT received'));

if (metrics) {
  function listenerError(label, error) {
    console.error(`${label} failed: ${error.message}`);
    return shutdown('HTTP listener failure', 1);
  }

  const endpoints = [
    [metrics.listener, Number(metricsPort), `Metrics HTTP listener (METRICS_PORT=${metricsPort})`],
    [server, PORT, `Application HTTP listener (PORT=${PORT})`]
  ];
  for (const [listener, port, label] of endpoints) {
    if (stopping) break;
    listener.on('error', error => listenerError(label, error));
    try {
      listener.listen(port);
      await once(listener, 'listening', { signal: startupAbort.signal });
    } catch (error) {
      if (!stopping) await listenerError(label, error);
      break;
    }
  }
  if (!stopping) startupMessage();
}
