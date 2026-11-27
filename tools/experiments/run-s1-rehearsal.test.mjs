import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { launchS1Rehearsal, observeRehearsalEnvironment } from './run-s1-rehearsal.mjs';
import { launchS2Rehearsal } from './run-s2-rehearsal.mjs';
import { launchS2HRehearsal } from './run-s2-h-rehearsal.mjs';
import { launchS1CRehearsal } from './run-s1-c-rehearsal.mjs';
import { launchS3HRehearsal } from './run-s3-h-rehearsal.mjs';
import { launchS3CRehearsal } from './run-s3-c-rehearsal.mjs';
import { initializeCollection } from './formal-collection.mjs';

const project = 'health-aware-workflow-comparison';
const network = project + '_default';
const volume = project + '_db-data';
const volumePath = '/var/lib/docker/volumes/' + volume + '/_data';
const gitRevision = 'a'.repeat(40);
const secret = 'test-only-secret-that-must-not-appear';
const ids = ['app', 'candidate', 'db', 'nginx'];

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 's1-launcher-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const folder of ['experiments/results', 'runtime/nginx/conf.d', 'infra/nginx/conf.d', 'deployments']) {
    await mkdir(join(root, folder), { recursive: true });
  }
  for (const folder of ['runtime', 'infra']) await writeFile(join(root, folder, 'nginx/conf.d/default.conf'), 'fixture stable config');
  await writeFile(join(root, 'deployments/active-deployment.json'), '{"deployment_id":null,"pending_deployment_id":null}');
  const env = { COMPOSE_PROJECT_NAME: project, DEPLOYMENT_PROXY_URL: 'http://127.0.0.1:18080/api/work',
    COMPOSE_FILE: join(root, 'compose.yaml') + ':' + join(root, 'compose.comparison.yaml') };
  const app = { build: { context: join(root, 'apps/sample-app') }, depends_on: { db: { condition: 'service_healthy', required: true } },
    environment: { APP_VERSION: '1.0.0', PGHOST: 'db', PGPORT: '5432', PGUSER: secret, PGPASSWORD: secret,
      PGDATABASE: secret, ERROR_EVERY_N_REQUESTS: '0', RESPONSE_DELAY_MS: '0' }, networks: { default: null } };
  const binding = (published, target) => ({ host_ip: '127.0.0.1', published, target, protocol: 'tcp' });
  const model = { name: project, networks: { default: { name: network } }, volumes: { 'db-data': { name: volume } },
    services: {
      app: { ...app, ports: [binding('13000', 3000)] },
      candidate: { ...app, profiles: ['routing'], environment: { ...app.environment, APP_VERSION: '2.0.0',
        WORKLOAD_FAULT_FILE: '/tmp/health-aware-workload-fault' } },
      db: { image: 'postgres:17', networks: { default: null },
        healthcheck: { test: ['CMD-SHELL', 'pg_isready -U $${POSTGRES_USER} -d $${POSTGRES_DB}'],
          interval: '5s', timeout: '3s', retries: 5, start_period: '10s' },
        environment: { POSTGRES_USER: secret, POSTGRES_PASSWORD: secret, POSTGRES_DB: secret },
        volumes: [{ type: 'volume', source: 'db-data', target: '/var/lib/postgresql/data' }] },
      nginx: { image: 'nginx:stable-alpine', profiles: ['routing'], networks: { default: null },
        depends_on: { app: { condition: 'service_healthy', required: true } },
        ports: [binding('18080', 80)], volumes: [{ type: 'bind', source: join(root, 'runtime/nginx/conf.d'),
          target: '/etc/nginx/conf.d', read_only: true, bind: { create_host_path: false } }] }
    }
  };
  const containers = ids.map((service, index) => {
    const spec = model.services[service];
    return { Id: String(index + 1).repeat(64), Image: 'sha256:' + String(index + 1).repeat(64),
      State: { Running: true, Health: { Status: 'healthy' } },
      Config: { Labels: { 'com.docker.compose.project': project, 'com.docker.compose.service': service },
        Env: Object.entries(spec.environment ?? {}).map(([key, value]) => key + '=' + value) },
      NetworkSettings: { Networks: { [network]: { NetworkID: 'f'.repeat(64) } },
        Ports: Object.fromEntries((spec.ports ?? []).map(port =>
          [port.target + '/tcp', [{ HostIp: port.host_ip, HostPort: port.published }]])) },
      Mounts: (spec.volumes ?? []).map(mount => ({ Type: mount.type, Name: volume,
        Source: mount.type === 'volume' ? volumePath : mount.source, Destination: mount.target, RW: !mount.read_only }))
    };
  });
  const meta = { gitRevision, dirty: false, model, containers };
  const calls = [];
  const command = async (file, args) => {
    calls.push([file, ...args]);
    if (file === 'flock') return 'flock from util-linux 2.39.3';
    if (args[0] === 'version' || args[1] === 'version') return '29.9.3';
    if (file === 'git') return { 'rev-parse': meta.gitRevision, branch: 'workflow-comparison', status: meta.dirty ? '?? dirty' : '' }[args[0]];
    if (args[0] === 'compose' && args.includes('config')) return JSON.stringify(meta.model);
    if (args[0] === 'compose' && args.includes('port')) return '127.0.0.1:18080';
    if (args[0] === 'ps') return meta.containers.map(container => container.Id).join('\n');
    if (args[0] === 'container') return JSON.stringify(meta.containers);
    if (args[0] === 'network') return JSON.stringify([{ Id: 'f'.repeat(64), Name: network, Driver: 'bridge',
      Labels: { 'com.docker.compose.project': project } }]);
    if (args[0] === 'volume') return JSON.stringify([{ Name: volume, Driver: 'local', Mountpoint: volumePath, CreatedAt: '2026-11-25T00:00:00Z',
      Labels: { 'com.docker.compose.project': project, 'com.docker.compose.volume': 'db-data' } }]);
    if (args[0] === 'image') {
      const index = [project + '-app', project + '-candidate', 'postgres:17', 'nginx:stable-alpine'].indexOf(args[2]);
      return JSON.stringify([{ Id: meta.containers[index].Image }]);
    }
    throw new Error('Unexpected fixture operation');
  };
  const observe = () => observeRehearsalEnvironment({ root, env, host: 'fixture', kernel: '6.18-microsoft-WSL2', command });
  const request = { action: 'check', sessionId: 'fixture-s1', gitRevision };
  return { root, observe, meta, calls, request };
}

test('check is read-only and generates only the isolated S1 H assignment and reproducible provenance', async t => {
  const f = await fixture(t);
  const prohibited = () => assert.fail('Experiment operation during check');
  const options = { ...f, initialize: prohibited, open: prohibited };
  const first = await launchS1Rehearsal(f.request, options);
  f.meta.model.services = Object.fromEntries(Object.entries(f.meta.model.services).reverse());
  assert.deepEqual(await launchS1Rehearsal(f.request, options), first);
  assert.match(first.directory, /experiments\/results\/rehearsal-fixture-s1$/);
  assert.equal(first.manifest.purpose, 'rehearsal');
  assert.deepEqual(first.manifest.arms.map(({ scenario, arm }) => [scenario, arm]), [['S1', 'H']]);
  assert.equal(first.manifest.arms[0].trialId, 'rehearsal-fixture-s1-1-S1-H');
  assert.ok(!JSON.stringify(first).includes(secret));
  assert.deepEqual(await readdir(join(f.root, 'experiments/results')), []);
  assert.ok(!f.calls.some(args => args.includes('exec') || args.includes('up')));
});

test('execute requires explicit authorization and rejects changed images, Compose or source before initialization', async t => {
  const f = await fixture(t);
  const preflight = await launchS1Rehearsal(f.request, f);
  const execute = { ...f.request, action: 'execute', fingerprint: preflight.manifest.frozen.environmentFingerprint };
  const never = { ...f, initialize: () => assert.fail('Invalid preflight initialized a session') };
  await assert.rejects(launchS1Rehearsal(execute, never), /authorization|authorize/);
  execute.authorizeS1H = true;
  f.meta.containers[0].Image = 'sha256:' + 'e'.repeat(64);
  await assert.rejects(launchS1Rehearsal(execute, never), /reviewed check fingerprint/);
  f.meta.containers[0].Image = 'sha256:' + '1'.repeat(64);
  f.meta.model.services.app.ports[0].published = '9999';
  await assert.rejects(launchS1Rehearsal(execute, never), /Unexpected published ports/);
  f.meta.model.services.app.ports[0].published = '13000';
  f.meta.dirty = true;
  await assert.rejects(launchS1Rehearsal(execute, never), /clean/);
  f.meta.dirty = false;
  f.meta.gitRevision = 'b'.repeat(40);
  await assert.rejects(launchS1Rehearsal(execute, never), /expected revision/);
  f.meta.gitRevision = gitRevision;
  delete f.meta.model.services.app.environment.PGPASSWORD;
  await assert.rejects(launchS1Rehearsal(execute, never), /Missing database environment/);
  assert.deepEqual(await readdir(join(f.root, 'experiments/results')), []);
});

test('execution uses a fresh verifier, preserves provenance and calls the coordinator exactly once', async t => {
  const f = await fixture(t);
  const preflight = await launchS1Rehearsal(f.request, f);
  let calls = 0;
  const result = await launchS1Rehearsal({ ...f.request, action: 'execute', authorizeS1H: true,
    fingerprint: preflight.manifest.frozen.environmentFingerprint }, {
    ...f,
    open(directory, { expectedMode, verifyEnvironment }) {
      assert.equal(expectedMode, 'rehearsal');
      return {
        async runNext() {
          calls++;
          const { manifest, mode } = JSON.parse(await readFile(join(directory, 'manifest.json'), 'utf8'));
          assert.equal(mode, 'rehearsal');
          const expected = { gitRevision, frozen: manifest.frozen };
          assert.deepEqual(await verifyEnvironment(expected), expected);
          f.meta.containers[0].Image = 'sha256:' + 'e'.repeat(64);
          await assert.rejects(verifyEnvironment(expected), /Environment changed/);
          return { type: 'outcome' };
        },
        inspect: () => ({ status: 'reset_blocked' })
      };
    }
  });
  assert.equal(calls, 1);
  assert.equal(result.status, 'reset_blocked');
  for (const file of ['comparison-compose.redacted.json', 'rehearsal-preflight.json', 'manifest.json']) {
    assert.ok(!(await readFile(join(result.directory, file), 'utf8')).includes(secret));
  }
  await assert.rejects(launchS1Rehearsal(f.request, f), /already exists/);
});

test('launcher preserves the coordinator interruption result without retrying', async t => {
  const f = await fixture(t);
  const preflight = await launchS1Rehearsal(f.request, f);
  let attempts = 0;
  const outcome = await launchS1Rehearsal({ ...f.request, action: 'execute', authorizeS1H: true,
    fingerprint: preflight.manifest.frozen.environmentFingerprint }, {
    ...f, open: () => ({
      runNext: async () => { attempts++; return { type: 'interrupted' }; },
      inspect: () => ({ status: 'interrupted_or_unresolved' })
    })
  });
  assert.equal(attempts, 1);
  assert.equal(outcome.status, 'interrupted_or_unresolved');
});

test('S2 check uses the same independently observed provenance as S1 and plans only S2 C', async t => {
  const f = await fixture(t);
  const never = () => assert.fail('Check attempted a collection operation');
  const options = { ...f, initialize: never, open: never };
  const s1 = await launchS1Rehearsal(f.request, options);
  const request = { ...f.request, sessionId: 'fixture-s2' };
  const s2 = await launchS2Rehearsal(request, options);
  assert.equal(s2.action, 'check');
  assert.deepEqual(s2.facts, s1.facts);
  assert.deepEqual(s2.manifest, { ...s1.manifest, sessionId: request.sessionId, arms: [{
    scenario: 'S2', arm: 'C', position: 1, trialId: 'rehearsal-fixture-s2-1-S2-C',
    driverRunId: 'rehearsal-fixture-s2-1-S2-C-driver'
  }] });
  assert.deepEqual(await readdir(join(f.root, 'experiments/results')), []);
  assert.ok(!f.calls.some(args => args.includes('exec') || args.includes('up')));
});

test('S2 rejects missing authorization, unrelated CLI flags and invalid session or revision', async t => {
  const never = () => assert.fail('Invalid request reached observation');
  const options = { observe: never, initialize: never, open: never };
  const request = { action: 'execute', sessionId: 'fixture-s2', gitRevision, fingerprint: 'f'.repeat(64) };
  await assert.rejects(launchS2Rehearsal(request, options), /authorize-s2-c/);
  const authorized = { ...request, authorizeS2C: true };
  await assert.rejects(launchS2Rehearsal({ ...authorized, fingerprint: undefined }, options), /reviewed --fingerprint/);
  await assert.rejects(launchS2Rehearsal({ ...authorized, sessionId: 'd2-first' }, options), /new S2 rehearsal session/);
  await assert.rejects(launchS2Rehearsal({ ...authorized, sessionId: undefined }, options), /session ID/);
  await assert.rejects(launchS2Rehearsal({ ...authorized, gitRevision: 'abcdef0' }, options), /full expected Git revision/);
  await assert.rejects(launchS2Rehearsal({ ...authorized, action: 'check' }, options), /authorize-s2-c/);
  const cli = fileURLToPath(new URL('./run-s2-rehearsal.mjs', import.meta.url));
  await assert.rejects(promisify(execFile)(process.execPath, [cli, 'check', '--authorize-s1-h']), error => {
    assert.equal(error.code, 1);
    assert.match(error.stderr, /Unknown option.*authorize-s1-h/);
    return true;
  });
});

test('S2 execute rejects drift before initialization and independently checks admission drift', async t => {
  const f = await fixture(t);
  const request = { ...f.request, sessionId: 'fixture-s2' };
  const checked = await launchS2Rehearsal(request, f);
  const execute = { ...request, action: 'execute', authorizeS2C: true,
    fingerprint: checked.manifest.frozen.environmentFingerprint };
  const changeImage = digit => { f.meta.containers[0].Image = 'sha256:' + digit.repeat(64); };
  changeImage('e');
  await assert.rejects(launchS2Rehearsal(execute, {
    ...f, initialize: () => assert.fail('Drifted environment initialized a session')
  }), /reviewed check fingerprint/);
  assert.deepEqual(await readdir(join(f.root, 'experiments/results')), []);
  changeImage('1');
  let observations = 0;
  let calls = 0;
  const result = await launchS2Rehearsal(execute, {
    ...f,
    observe: async () => { observations++; return f.observe(); },
    open(directory, { expectedMode, verifyEnvironment }) {
      assert.equal(expectedMode, 'rehearsal');
      return {
        async runNext() {
          calls++;
          const { mode, manifest } = JSON.parse(await readFile(join(directory, 'manifest.json'), 'utf8'));
          assert.equal(mode, 'rehearsal');
          assert.deepEqual(manifest, checked.manifest);
          const expected = { gitRevision, frozen: manifest.frozen };
          assert.deepEqual(await verifyEnvironment(expected), expected);
          changeImage('e');
          await assert.rejects(verifyEnvironment(expected), /Environment changed before trial admission/);
          return { type: 'preflight_blocked' };
        },
        inspect: () => ({ status: 'preflight_blocked' })
      };
    }
  });
  assert.equal(calls, 1);
  assert.equal(observations, 3);
  assert.equal(result.status, 'preflight_blocked');
  await assert.rejects(launchS2Rehearsal(request, f), /already exists/);
  await assert.rejects(launchS2Rehearsal(execute, f), /already exists/);
});

for (const [event, status] of [['interrupted', 'interrupted_or_unresolved'], ['outcome', 'reset_blocked']]) {
  test('S2 preserves ' + status + ' without retrying', async t => {
    const f = await fixture(t);
    const request = { ...f.request, sessionId: 'fixture-s2' };
    const checked = await launchS2Rehearsal(request, f);
    let calls = 0;
    const result = await launchS2Rehearsal({ ...request, action: 'execute', authorizeS2C: true,
      fingerprint: checked.manifest.frozen.environmentFingerprint }, {
      ...f, open: () => ({
        runNext: async () => { calls++; return { type: event }; },
        inspect: () => ({ status })
      })
    });
    assert.equal(calls, 1);
    assert.equal(result.event, event);
    assert.equal(result.status, status);
  });
}

const s2hCheck = { action: 'check', sessionId: 'fixture-s2-h', gitRevision };
const s2hExecute = { ...s2hCheck, action: 'execute', authorizeS2H: true, fingerprint: 'f'.repeat(64) };

test('S2 H check plans one isolated arm and shares the canonical environment provenance', async t => {
  const f = await fixture(t);
  const never = () => assert.fail('Check attempted a collection operation');
  const options = { ...f, initialize: never, open: never };
  const s1 = await launchS1Rehearsal(f.request, options);
  const s2c = await launchS2Rehearsal({ ...s2hCheck, sessionId: 'fixture-s2-c' }, options);
  const s2h = await launchS2HRehearsal(s2hCheck, options);
  assert.equal(s2h.action, 'check');
  assert.equal(s2h.directory, join(f.root, 'experiments/results/rehearsal-fixture-s2-h'));
  for (const other of [s1, s2c]) {
    assert.deepEqual(s2h.facts, other.facts);
    assert.deepEqual(s2h.manifest.frozen, other.manifest.frozen);
  }
  assert.deepEqual(s2h.manifest, { ...s1.manifest, sessionId: s2hCheck.sessionId, arms: [{
    scenario: 'S2', arm: 'H', position: 1, trialId: 'rehearsal-fixture-s2-h-1-S2-H',
    driverRunId: 'rehearsal-fixture-s2-h-1-S2-H-driver'
  }] });
  assert.ok(!JSON.stringify(s2h).includes(secret));
  assert.deepEqual(await readdir(join(f.root, 'experiments/results')), []);
  assert.ok(!f.calls.some(args => args.includes('exec') || args.includes('up')));
});

test('S2 H rejects invalid requests before observing the environment', async () => {
  const never = () => assert.fail('Invalid request reached observation or collection');
  const options = { observe: never, initialize: never, open: never };
  for (const [overrides, reason] of [
    [{ authorizeS2H: undefined }, /authorize-s2-h/],
    [{ fingerprint: undefined }, /reviewed --fingerprint/],
    [{ fingerprint: 'abc' }, /reviewed --fingerprint/],
    [{ action: 'other' }, /Require an action/],
    [{ sessionId: '../invalid' }, /session ID/],
    [{ sessionId: 'd2-first' }, /new S2 rehearsal session/],
    [{ gitRevision: undefined }, /full expected Git revision/],
    [{ gitRevision: 'a'.repeat(39) }, /full expected Git revision/],
    [{ gitRevision: 'z'.repeat(40) }, /full expected Git revision/]
  ]) {
    await assert.rejects(launchS2HRehearsal({ ...s2hExecute, ...overrides }, options), reason);
  }
  for (const overrides of [{ authorizeS2H: true }, { fingerprint: s2hExecute.fingerprint }, { fingerprint: '' }]) {
    await assert.rejects(launchS2HRehearsal({ ...s2hCheck, ...overrides }, options), /Check does not accept/);
  }
  await assert.rejects(launchS2HRehearsal({ ...s2hCheck, sessionId: 'd2-first' }, options), /new S2 rehearsal session/);
});

test('launcher CLIs reject authorization flags for other arms and unrelated options', async () => {
  for (const [launcher, flag] of [
    ['run-s2-h-rehearsal', '--authorize-s1-h'],
    ['run-s2-h-rehearsal', '--authorize-s2-c'],
    ['run-s2-h-rehearsal', '--arm'],
    ['run-s1-rehearsal', '--authorize-s2-h'],
    ['run-s2-rehearsal', '--authorize-s2-h']
  ]) {
    const cli = fileURLToPath(new URL('./' + launcher + '.mjs', import.meta.url));
    await assert.rejects(promisify(execFile)(process.execPath, [cli, 'execute', flag]), error => {
      assert.equal(error.code, 1);
      assert.match(error.stderr, /Unknown option/);
      assert.ok(error.stderr.includes(flag));
      return true;
    });
  }
});

test('S2 H rejects stale environment or revision before opening a session', async t => {
  const f = await fixture(t);
  const checked = await launchS2HRehearsal(s2hCheck, f);
  const request = { ...s2hExecute, fingerprint: checked.manifest.frozen.environmentFingerprint };
  const never = () => assert.fail('Drifted environment reached the collection');
  const options = { ...f, initialize: never, open: never };
  f.meta.containers[0].Image = 'sha256:' + 'e'.repeat(64);
  await assert.rejects(launchS2HRehearsal(request, options), /reviewed check fingerprint/);
  f.meta.containers[0].Image = 'sha256:' + '1'.repeat(64);
  f.meta.gitRevision = 'b'.repeat(40);
  await assert.rejects(launchS2HRehearsal(request, options), /expected revision/);
  assert.deepEqual(await readdir(join(f.root, 'experiments/results')), []);
});

for (const [event, status] of [
  ['outcome', 'collection_complete'],
  ['preflight_blocked', 'preflight_blocked'],
  ['interrupted', 'interrupted_or_unresolved'],
  ['outcome', 'reset_blocked']
]) {
  test('S2 H preserves ' + status + ' after one rehearsal dispatch attempt', async t => {
    const f = await fixture(t);
    const checked = await launchS2HRehearsal(s2hCheck, f);
    const request = { ...s2hExecute, fingerprint: checked.manifest.frozen.environmentFingerprint };
    const calls = [];
    let armRuns = 0;
    const result = await launchS2HRehearsal(request, {
      ...f,
      observe() {
        calls.push('observe');
        return f.observe();
      },
      initialize(directory, manifest, options) {
        calls.push('initialize');
        assert.deepEqual(manifest, checked.manifest);
        assert.deepEqual(options, { mode: 'rehearsal' });
        return initializeCollection(directory, manifest, options);
      },
      open(directory, { expectedMode, verifyEnvironment }) {
        assert.equal(directory, checked.directory);
        assert.equal(expectedMode, 'rehearsal');
        return {
          async runNext() {
            calls.push('runNext');
            const { mode, manifest } = JSON.parse(await readFile(join(directory, 'manifest.json'), 'utf8'));
            assert.equal(mode, 'rehearsal');
            const expected = { gitRevision, frozen: manifest.frozen };
            if (event === 'preflight_blocked') {
              f.meta.containers[0].Image = 'sha256:' + 'e'.repeat(64);
              await assert.rejects(verifyEnvironment(expected), /Environment changed before trial admission/);
              return { type: event };
            }
            assert.deepEqual(await verifyEnvironment(expected), expected);
            armRuns++;
            return { type: event };
          },
          inspect: () => ({ status })
        };
      }
    });
    assert.deepEqual(calls, ['observe', 'initialize', 'runNext', 'observe']);
    assert.equal(armRuns, event === 'preflight_blocked' ? 0 : 1);
    assert.deepEqual(result, { action: 'execute', directory: checked.directory,
      trialId: checked.manifest.arms[0].trialId, event, status });
    for (const file of ['comparison-compose.redacted.json', 'rehearsal-preflight.json', 'manifest.json']) {
      assert.ok(!(await readFile(join(result.directory, file), 'utf8')).includes(secret));
    }
    const never = () => assert.fail('Existing session reached observation or collection');
    const options = { ...f, observe: never, initialize: never, open: never };
    await assert.rejects(launchS2HRehearsal(s2hCheck, options), /already exists/);
    await assert.rejects(launchS2HRehearsal(request, options), /already exists/);
  });
}

const remainingLaunchers = [
  ['S1', 'C', launchS1CRehearsal],
  ['S3', 'H', launchS3HRehearsal],
  ['S3', 'C', launchS3CRehearsal]
];

for (const [scenario, arm, launch] of remainingLaunchers) {
  const assignment = scenario + arm;
  const authorization = 'authorize' + assignment;
  const sessionId = 'fixture-' + assignment.toLowerCase();
  const check = { action: 'check', sessionId, gitRevision };
  const trialId = `rehearsal-${sessionId}-1-${scenario}-${arm}`;
  const execute = { ...check, action: 'execute', [authorization]: true, fingerprint: 'f'.repeat(64) };

  test(assignment + ' check plans one fixed arm with shared provenance and no collection operations', async t => {
    const f = await fixture(t);
    const never = () => assert.fail('Check reached collection operations');
    const options = { ...f, initialize: never, open: never };
    const reference = await launchS2HRehearsal(s2hCheck, options);
    const result = await launch(check, options);
    assert.equal(result.action, 'check');
    assert.equal(result.directory, join(f.root, 'experiments/results', 'rehearsal-' + sessionId));
    assert.deepEqual(result.facts, reference.facts);
    assert.deepEqual(result.manifest, { ...reference.manifest, sessionId,
      arms: [{ scenario, arm, position: 1, trialId, driverRunId: trialId + '-driver' }]
    });
    assert.ok(!JSON.stringify(result).includes(secret));
    assert.deepEqual(await readdir(join(f.root, 'experiments/results')), []);
    assert.ok(!f.calls.some(args => args.includes('exec') || args.includes('up')));
  });

  test(assignment + ' rejects invalid requests before observation', async () => {
    const never = () => assert.fail('Invalid request reached observation or collection');
    const options = { observe: never, initialize: never, open: never };
    for (const [overrides, reason] of [
      [{ [authorization]: undefined }, /authorize-/],
      [{ fingerprint: undefined }, /reviewed --fingerprint/],
      [{ fingerprint: 'invalid' }, /reviewed --fingerprint/],
      [{ gitRevision: 'a'.repeat(39) }, /full expected Git revision/],
      [{ gitRevision: 'z'.repeat(40) }, /full expected Git revision/],
      [{ sessionId: '../invalid' }, /session ID/],
      [{ sessionId: 'd2-first' }, /new S[13] rehearsal session/],
      [{ action: 'retry' }, /Require an action/]
    ]) {
      await assert.rejects(launch({ ...execute, ...overrides }, options), reason);
    }
    for (const overrides of [{ [authorization]: true }, { fingerprint: execute.fingerprint }, { fingerprint: '' }]) {
      await assert.rejects(launch({ ...check, ...overrides }, options), /Check does not accept/);
    }
    await assert.rejects(launch({ ...check, sessionId: 'd2-first' }, options), /new S[13] rehearsal session/);
  });

  test(assignment + ' rejects fingerprint and revision drift before initialization', async t => {
    const f = await fixture(t);
    const plan = await launch(check, f);
    const request = { ...execute, fingerprint: plan.manifest.frozen.environmentFingerprint };
    const never = () => assert.fail('Drifted environment reached collection operations');
    const options = { ...f, initialize: never, open: never };
    f.meta.containers[0].Image = 'sha256:' + 'e'.repeat(64);
    await assert.rejects(launch(request, options), /reviewed check fingerprint/);
    f.meta.containers[0].Image = 'sha256:' + '1'.repeat(64);
    f.meta.gitRevision = 'b'.repeat(40);
    await assert.rejects(launch(request, options), /expected revision/);
    assert.deepEqual(await readdir(join(f.root, 'experiments/results')), []);
  });

  for (const [event, status] of [
    ['outcome', 'collection_complete'],
    ['preflight_blocked', 'preflight_blocked'],
    ['interrupted', 'interrupted_or_unresolved'],
    ['outcome', 'reset_blocked']
  ]) {
    test(assignment + ' preserves ' + status + ' after exactly one dispatch attempt', async t => {
      const f = await fixture(t);
      const plan = await launch(check, f);
      const request = { ...execute, fingerprint: plan.manifest.frozen.environmentFingerprint };
      const calls = [];
      let armRuns = 0;
      const result = await launch(request, {
        ...f,
        observe() {
          calls.push('observe');
          return f.observe();
        },
        initialize(directory, manifest, options) {
          calls.push('initialize');
          assert.equal(directory, plan.directory);
          assert.deepEqual(manifest, plan.manifest);
          assert.deepEqual(options, { mode: 'rehearsal' });
          return initializeCollection(directory, manifest, options);
        },
        open(directory, { expectedMode, verifyEnvironment }) {
          assert.equal(directory, plan.directory);
          assert.equal(expectedMode, 'rehearsal');
          return {
            async runNext() {
              calls.push('runNext');
              const { mode, manifest } = JSON.parse(await readFile(join(directory, 'manifest.json'), 'utf8'));
              assert.equal(mode, 'rehearsal');
              assert.deepEqual(manifest, plan.manifest);
              const expected = { gitRevision, frozen: manifest.frozen };
              if (event === 'preflight_blocked') {
                f.meta.containers[0].Image = 'sha256:' + 'e'.repeat(64);
                await assert.rejects(verifyEnvironment(expected), /Environment changed before trial admission/);
                return { type: event };
              }
              assert.deepEqual(await verifyEnvironment(expected), expected);
              armRuns++;
              return { type: event };
            },
            inspect: () => ({ status })
          };
        }
      });
      assert.deepEqual(calls, ['observe', 'initialize', 'runNext', 'observe']);
      assert.equal(armRuns, event === 'preflight_blocked' ? 0 : 1);
      assert.deepEqual(result, { action: 'execute', directory: plan.directory, trialId, event, status });
      for (const file of ['comparison-compose.redacted.json', 'rehearsal-preflight.json', 'manifest.json']) {
        assert.ok(!(await readFile(join(result.directory, file), 'utf8')).includes(secret));
      }
      const never = () => assert.fail('Existing session reached observation or collection');
      const options = { ...f, observe: never, initialize: never, open: never };
      await assert.rejects(launch(check, options), /already exists/);
      await assert.rejects(launch(request, options), /already exists/);
    });
  }
}

test('all six rehearsal CLIs reject authorization for every other arm', async () => {
  const entries = [
    ['run-s1-rehearsal', 's1-h'], ['run-s2-rehearsal', 's2-c'], ['run-s2-h-rehearsal', 's2-h'],
    ['run-s1-c-rehearsal', 's1-c'], ['run-s3-h-rehearsal', 's3-h'], ['run-s3-c-rehearsal', 's3-c']
  ];
  const exec = promisify(execFile);
  for (const [launcher, own] of entries) {
    const cli = fileURLToPath(new URL('./' + launcher + '.mjs', import.meta.url));
    const flags = entries.filter(([, assignment]) => assignment !== own)
      .map(([, assignment]) => '--authorize-' + assignment);
    if (['s1-c', 's3-h', 's3-c'].includes(own)) flags.push('--scenario', '--arm', '--unrelated');
    for (const flag of flags) {
      await assert.rejects(exec(process.execPath, [cli, 'execute', flag]), error => {
        assert.equal(error.code, 1);
        assert.match(error.stderr, /Unknown option/);
        assert.ok(error.stderr.includes(flag));
        return true;
      });
    }
  }
});
