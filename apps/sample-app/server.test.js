import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { existsSync } from 'node:fs';
import { get } from 'node:http';
import { createServer } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { createMetrics } from './metrics.js';

const fixture = fileURLToPath(new URL('./test/controlled-server.js', import.meta.url));

function launch(t, overrides = {}) {
  const child = fork(fixture, {
    execArgv: [],
    env: { PATH: process.env.PATH, PORT: '0', ...overrides },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc']
  });
  const messages = [];
  let stdout = '';
  let stderr = '';
  child.on('message', message => messages.push(message));
  child.stdout.on('data', chunk => { stdout += chunk; });
  child.stderr.on('data', chunk => { stderr += chunk; });
  const closed = once(child, 'close');
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await closed;
  });

  async function until(predicate) {
    const deadline = performance.now() + 4000;
    while (!predicate()) {
      if (child.exitCode !== null || performance.now() > deadline) {
        assert.fail(`Expected child event. stdout: ${stdout}\nstderr: ${stderr}`);
      }
      await delay(10);
    }
  }

  function listener(requested) {
    return messages.find(message => message.event === 'listening' && message.requested === requested);
  }

  return {
    child, messages, closed, until,
    get stdout() { return stdout; },
    get stderr() { return stderr; },
    async ready() {
      await until(() => listener(overrides.PORT ?? '0') && stdout.includes('App version'));
      return {
        app: 'http://127.0.0.1:' + listener(overrides.PORT ?? '0').port,
        metrics: listener('9464') && 'http://127.0.0.1:' + listener('9464').port
      };
    },
    async stop() {
      assert.ok(child.kill('SIGTERM'));
      assert.deepEqual(await closed, [0, null]);
      assert.equal(messages.filter(message => message.event === 'pool-end').length, 1);
    }
  };
}

async function scrape(base) {
  const response = await fetch(base + '/metrics');
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /^text\/plain; version=0\.0\.4/);
  return response.text();
}

function sample(body, metric, labels) {
  const prefix = metric + '{' +
    Object.entries(labels).map(([key, value]) => key + '="' + value + '"').join(',') + '} ';
  const line = body.split('\n').find(row => row.startsWith(prefix));
  return line ? Number(line.slice(prefix.length)) : 0;
}

function requests(body, route, outcome) {
  return sample(body, 'http_requests_total', { route, outcome });
}

function count(body, route) {
  return sample(body, 'http_request_duration_seconds_count', { route });
}

test('default-disabled startup, endpoint contracts, and graceful shutdown', async t => {
  const run = launch(t, { APP_VERSION: 'wp1-test', METRICS_PORT: 'unused' });
  const { app, metrics } = await run.ready();
  assert.equal(metrics, undefined);
  assert.deepEqual(run.messages.map(message => message.event), ['listening']);
  assert.deepEqual(await (await fetch(app)).json(), {
    message: 'Health-aware deployment sample app', version: 'wp1-test'
  });
  assert.deepEqual(await (await fetch(app + '/health')).json(), { status: 'ok' });
  assert.deepEqual(await (await fetch(app + '/ready')).json(), { status: 'ready' });
  assert.deepEqual(await (await fetch(app + '/api/work')).json(), {
    status: 'ok', request: 1, version: 'wp1-test'
  });
  assert.equal((await fetch(app + '/metrics')).status, 404);
  await run.stop();
});

test('enabled exposition, canonical routes, status classes, and exactly-once completion', async t => {
  const run = launch(t, { METRICS_ENABLED: 'true', TEST_DATABASE_DOWN: 'true' });
  const { app, metrics } = await run.ready();
  const initial = await scrape(metrics);
  assert.deepEqual(initial.split('\n').filter(line => line.startsWith('# TYPE')), [
    '# TYPE http_requests_total counter',
    '# TYPE http_request_duration_seconds histogram'
  ]);
  assert.equal((await fetch(metrics + '/unknown')).status, 404);
  const rejected = await fetch(metrics + '/metrics', { method: 'POST' });
  assert.equal(rejected.status, 405);
  assert.equal(rejected.headers.get('allow'), 'GET');

  assert.equal((await fetch(app)).status, 200);
  assert.equal((await fetch(app + '/HEALTH/?unique=one', { method: 'HEAD' })).status, 200);
  const ready = await fetch(app + '/READY/?unique=two');
  assert.equal(ready.status, 503);
  assert.deepEqual(await ready.json(), { status: 'not_ready', reason: 'database_unavailable' });
  const work = await fetch(app + '/API/WORK/?unique=three');
  assert.equal(work.status, 503);
  assert.deepEqual(await work.json(), {
    status: 'error', reason: 'database_unavailable', request: 1, version: '1.0.0'
  });
  assert.equal((await fetch(app + '/api/work', { method: 'OPTIONS' })).status, 200);
  assert.equal((await fetch(app + '/unknown-path?private-token=value')).status, 404);
  const body = await scrape(metrics);
  assert.equal(requests(body, '/', '2xx'), 1);
  assert.equal(requests(body, '/health', '2xx'), 1);
  assert.equal(requests(body, '/ready', '5xx'), 1);
  assert.equal(requests(body, '/api/work', '5xx'), 1);
  assert.equal(requests(body, 'other', '2xx'), 1);
  assert.equal(requests(body, 'other', '4xx'), 1);
  assert.equal(count(body, '/api/work'), 1);
  assert.equal(count(body, 'other'), 2);
  assert.equal(body.split('\n').filter(line => line.startsWith('http_requests_total{')).length, 6);
  assert.doesNotMatch(body, /unique|private-token|unknown-path|aborted/);
  assert.equal(await scrape(metrics), body);
  assert.equal(run.messages.filter(message => message.event === 'query').length, 2);
  await run.stop();
});

test('scrapes preserve workload numbering, failure cadence, fault marker and delay', async t => {
  const { mkdtemp, writeFile, unlink, rmdir } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const directory = await mkdtemp(join(tmpdir(), 'wp1-fault-'));
  const marker = join(directory, 'fault');
  t.after(async () => {
    await unlink(marker).catch(error => { if (error.code !== 'ENOENT') throw error; });
    await rmdir(directory);
  });

  const run = launch(t, {
    METRICS_ENABLED: 'true', ERROR_EVERY_N_REQUESTS: '2',
    RESPONSE_DELAY_MS: '80', WORKLOAD_FAULT_FILE: marker
  });
  const { app, metrics } = await run.ready();
  async function checkWork(number, status) {
    const response = await fetch(app + '/api/work');
    assert.equal(response.status, status);
    assert.deepEqual(await response.json(), {
      status: status === 200 ? 'ok' : 'error',
      ...(status === 500 ? { message: 'Simulated failure' } : {}),
      request: number,
      version: '1.0.0'
    });
  }

  await checkWork(1, 200);
  const previous = await scrape(metrics);
  assert.equal(await scrape(metrics), previous);
  assert.equal(count(previous, '/api/work'), 1);
  assert.ok(sample(previous, 'http_request_duration_seconds_sum', { route: '/api/work' }) >= 0.075);
  assert.ok(previous.includes('http_request_duration_seconds_bucket{le="0.05",route="/api/work"} 0'));
  await checkWork(2, 500);
  await writeFile(marker, '');
  await checkWork(3, 500);
  await checkWork(4, 500);
  await unlink(marker);
  await checkWork(5, 200);
  const body = await scrape(metrics);
  assert.equal(requests(body, '/api/work', '2xx'), 2);
  assert.equal(requests(body, '/api/work', '5xx'), 3);
  assert.equal(count(body, '/api/work'), 5);
  assert.equal(run.messages.filter(message => message.event === 'query').length, 2);
  await run.stop();
});

test('premature client disconnect counts once and skips completed duration', async t => {
  const run = launch(t, { METRICS_ENABLED: 'true', TEST_HOLD_QUERY: 'true' });
  const { app, metrics } = await run.ready();
  const request = get(app + '/api/work');
  request.on('error', () => {});
  await run.until(() => run.messages.some(message => message.event === 'query'));
  request.destroy();

  let body;
  const deadline = performance.now() + 3000;
  do {
    body = await scrape(metrics);
    if (requests(body, '/api/work', 'aborted')) break;
    await delay(20);
  } while (performance.now() < deadline);

  assert.equal(requests(body, '/api/work', 'aborted'), 1);
  assert.equal(count(body, '/api/work'), 0);
  run.child.send('release the aborted request');

  const next = fetch(app + '/api/work');
  await run.until(() => run.messages.filter(message => message.event === 'query').length === 2);
  run.child.send('release the second request');
  assert.equal((await (await next).json()).request, 2);
  body = await scrape(metrics);
  assert.equal(requests(body, '/api/work', 'aborted'), 1);
  assert.equal(requests(body, '/api/work', '2xx'), 1);
  assert.equal(count(body, '/api/work'), 1);
  await run.stop();
});

test('rejects ambiguous enablement and invalid enabled ports', async t => {
  for (const [env, diagnostic] of [
    [{ METRICS_ENABLED: '1' }, /METRICS_ENABLED must/],
    [{ METRICS_ENABLED: 'true', METRICS_PORT: '65536' }, /METRICS_PORT must/],
    [{ METRICS_ENABLED: 'true', METRICS_PORT: '0' }, /METRICS_PORT must/]
  ]) {
    const run = launch(t, env);
    assert.deepEqual(await run.closed, [1, null]);
    assert.match(run.stderr, diagnostic);
    assert.doesNotMatch(run.stdout, /App version/);
    assert.deepEqual(run.messages, []);
  }
});

test('both listener bind failures exit cleanly and close the pool once', async t => {
  const blocker = createServer().listen(0);
  await once(blocker, 'listening');
  t.after(() => new Promise(resolve => blocker.close(resolve)));
  const port = String(blocker.address().port);

  for (const [env, label, expectedListeners] of [
    [{ METRICS_PORT: port }, /Metrics HTTP listener \(METRICS_PORT=/, 0],
    [{ PORT: port }, /Application HTTP listener \(PORT=/, 1]
  ]) {
    const run = launch(t, { METRICS_ENABLED: 'true', ...env });
    assert.deepEqual(await run.closed, [1, null]);
    assert.match(run.stderr, label);
    assert.match(run.stderr, /EADDRINUSE/);
    assert.doesNotMatch(run.stdout, /App version/);
    assert.equal(run.messages.filter(message => message.event === 'listening').length, expectedListeners);
    assert.equal(run.messages.filter(message => message.event === 'pool-end').length, 1);
  }
});

test('records a final redirect once and bounds unmatched aborts', async t => {
  const { recordRequest, listener } = createMetrics();
  listener.listen(0, '127.0.0.1');
  await once(listener, 'listening');
  t.after(() => new Promise(resolve => listener.close(resolve)));

  const req = {};
  const res = new EventEmitter();
  res.statusCode = 200;
  recordRequest(req, res, () => {
    req.route = { path: '/health' };
    res.statusCode = 302;
    res.writableFinished = true;
    res.emit('close');
    res.emit('finish');
  });

  const aborted = new EventEmitter();
  recordRequest({ url: '/unmatched?private=value' }, aborted, () => aborted.emit('close'));

  const body = await scrape('http://127.0.0.1:' + listener.address().port);
  assert.equal(requests(body, '/health', '3xx'), 1);
  assert.equal(requests(body, '/health', '2xx'), 0);
  assert.equal(count(body, '/health'), 1);
  assert.equal(requests(body, 'other', 'aborted'), 1);
  assert.equal(count(body, 'other'), 0);
  assert.doesNotMatch(body, /unmatched|private/);
  assert.deepEqual(
    [...body.matchAll(/^http_request_duration_seconds_bucket\{le="([^"]+)",route="\/health"\}/gm)]
      .map(match => match[1]),
    ['0.005', '0.01', '0.025', '0.05', '0.1', '0.25', '0.5', '1', '2.5', '5', '+Inf']
  );
});

test('enabled shutdown bounds an active application connection', async t => {
  const run = launch(t, { METRICS_ENABLED: 'true', TEST_HOLD_QUERY: 'true' });
  const { app, metrics } = await run.ready();
  await scrape(metrics);
  const request = get(app + '/api/work');
  request.on('error', () => {});
  const requestClosed = once(request, 'close').catch(() => {});
  await run.until(() => run.messages.some(message => message.event === 'query'));
  await run.stop();
  await requestClosed;
  assert.match(run.stdout, /Closing remaining HTTP connections/);
});

test('scoped static UI preserves the API and bounded metrics', async t => {
  const run = launch(t, { METRICS_ENABLED: 'true' });
  const { app, metrics } = await run.ready();
  const built = existsSync(new URL('./ui/dist/index.html', import.meta.url));
  if (process.env.VERIFY_BUILT_UI === 'true') assert.ok(built, 'Build the frontend before this run');
  const index = await fetch(app + '/ui/');
  if (built) {
    assert.equal(index.status, 200);
    assert.match(index.headers.get('content-type'), /^text\/html/);
    assert.equal(index.headers.get('cache-control'), 'no-cache');
    const html = await index.text();
    const assets = [...html.matchAll(/(?:src|href)="(\/ui\/assets\/[^"]+)"/g)].map(([, url]) => url);
    assert.deepEqual(assets.map(url => url.split('.').at(-1)).sort(), ['css', 'js']);
    for (const url of assets) {
      const asset = await fetch(app + url);
      assert.equal(asset.status, 200);
      assert.match(asset.headers.get('content-type'), url.endsWith('.css') ? /^text\/css/ : /javascript/);
      assert.match(asset.headers.get('cache-control'), /max-age=31536000, immutable/);
    }
    const redirect = await fetch(app + '/ui', { redirect: 'manual' });
    assert.equal(redirect.status, 301);
    assert.equal(redirect.headers.get('location'), '/ui/');
  } else {
    assert.equal(index.status, 404);
    assert.equal((await fetch(app + '/ui')).status, 404);
  }
  assert.equal((await fetch(app + '/ui/assets/absent-unique.js')).status, 404);
  assert.equal((await fetch(app + '/api/absent-unique')).status, 404);
  assert.deepEqual(await (await fetch(app)).json(), {
    message: 'Health-aware deployment sample app', version: '1.0.0'
  });
  const body = await scrape(metrics);
  assert.ok(requests(body, 'other', '4xx') >= 2);
  if (built) assert.ok(requests(body, 'other', '2xx') >= 3);
  assert.doesNotMatch(body, /route="\/ui|absent-unique/);
  await run.stop();
});
