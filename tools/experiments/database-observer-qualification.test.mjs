import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import assert from 'node:assert/strict';
import test from 'node:test';
import { ObservationUnresolved, databaseLimits } from './provenance-admission.mjs';
import { createDatabaseObserver, databaseTarget, observerArguments, observerSql } from './database-observer-adapter.mjs';
import { qualifySynthetic, runLiveQualification } from './database-observer-qualification.mjs';

const at = '2026-12-02T16:00:00.000Z';
const expected = { database: databaseTarget.database, oid: 42, serverVersion: '170011',
  postmasterStart: at, systemIdentity: null, serverEncoding: 'UTF8', maxConnections: 100,
  defaultIsolation: 'read committed' };
const client = { pid: 33, datid: '42', usesysid: '10', address: '172.24.0.2', port: 42000,
  state: 'idle', waitEventType: 'Client', backendStart: at, hasTransaction: false };
const record = () => {
  const { systemIdentity, ...identity } = expected;
  return { ...identity, oid: '42', maxConnections: '100', transactionReadOnly: true, statementMs: 1500,
    inRecovery: false, reachable: 1, sessionRole: databaseTarget.role, effectiveRole: databaseTarget.role,
    statisticsPrivilege: true, unclassifiedBackends: 0, clients: [structuredClone(client)],
    self: { pid: 20, datid: '42', usesysid: '16389', backendStart: at, address: null,
      port: -1, backendType: 'client backend', state: 'active', hasTransaction: true } };
};
const snapshot = () => ({ boot: 'fixture', clients: [
  { role: 'app', address: client.address, containerId: 'a'.repeat(64), networkId: 'b'.repeat(64) },
  { role: 'candidate', address: '172.24.0.3', containerId: 'c'.repeat(64), networkId: 'b'.repeat(64) }
] });

function fixture(options = {}) {
  let time = 0;
  let launched = 0;
  let writes = 0;
  let eof = 0;
  let runtimeCalls = 0;
  let killed = 0;
  let inputCloses = 0;
  let launchedArguments;
  const events = [];
  const timers = new Map();
  const controller = new AbortController();
  const emit = (stream, value) => stream.emit('data', Buffer.from(value));
  const context = {
    expected, executionUser: '999:999', now: () => BigInt(time) * 1_000_000n,
    schedule(fn, delay) {
      const id = Symbol();
      timers.set(id, { fn, time: time + delay });
      return id;
    },
    unschedule: id => timers.delete(id),
    async runtime() {
      runtimeCalls++;
      if (runtimeCalls === 1 && options.preflightAt !== undefined) time = options.preflightAt;
      if (options.stallRuntime) return new Promise(() => {});
      return options.runtime ? options.runtime(runtimeCalls) : snapshot();
    },
    retain(value) {
      events.push(structuredClone(value));
      if (options.retainAt !== undefined) time = options.retainAt;
    },
    launch(argv) {
      launched++;
      assert.deepEqual(argv, observerArguments('999:999', 3000 - (options.preflightAt ?? 0)));
      launchedArguments = argv;
      const child = new EventEmitter();
      for (const key of ['stdout','stderr','stdin']) child[key] = new EventEmitter();
      child.kill = () => {
        killed++;
        if (!options.noCloseOnKill) queueMicrotask(() => child.emit('close', null, 'SIGKILL'));
      };
      let buffered;
      child.stdin.destroy = () => { inputCloses++; child.stdin.destroyed = true; };
      child.stdin.write = (sql, complete) => {
        writes++;
        assert.equal(sql, observerSql);
        assert.equal(time, options.readyAt ?? 25);
        if (options.forgetWrite) return;
        if (options.writeError) return complete(new Error('synthetic broken pipe'));
        complete(null);
        queueMicrotask(() => {
          if (options.clientDeadlineExit) {
            child.emit('close', options.clientDeadlineExit, null);
            return;
          }
          if (options.outputStall) return;
          if (options.stderr) emit(child.stderr, options.stderr);
          if (options.overflow) return emit(child.stdout, Buffer.alloc(256 * 1024 + 1, 'x'));
          const response = options.response ?? 'BEGIN\nSET\n' + JSON.stringify(options.record ?? record()) +
            '\nROLLBACK\n';
          if (options.bufferUntilEof) buffered = response;
          else if (options.fragmented) {
            for (let i=0; i<response.length; i+=17) emit(child.stdout, response.slice(i,i+17));
          } else emit(child.stdout, response);
          if (options.closeWithoutCleanup) child.emit('close', 0, null);
          else emit(child.stderr,'D3_OBSERVER_ROLLBACK\n');
        });
      };
      child.stdin.end = complete => {
        eof++;
        if (!options.noEndAck) complete();
        queueMicrotask(() => {
          if (buffered) emit(child.stdout,buffered);
          time = options.closeAt ?? Math.max(time, 60);
          child.emit('close', options.exitCode ?? 0, options.localSignal ?? null);
        });
      };
      queueMicrotask(() => {
        if (!options.stallReady) {
          time = options.readyAt ?? 25;
          emit(child.stderr, options.readyMarker ?? 'D3_OBSERVER_READY\n');
        }
      });
      return child;
    }
  };
  return {
    context, evidence: events, controller,
    inputCloses: () => inputCloses, argv: () => launchedArguments,
    stats: () => ({ launched,writes,eof,runtimeCalls,killed }),
    advance(target) {
      const due = [...timers].sort((a,b) => a[1].time-b[1].time);
      for (const [id,timer] of due) {
        if (timer.time <= target && timers.delete(id)) {
          time = timer.time;
          timer.fn();
        }
      }
      time = target;
    }
  };
}

const turn = () => new Promise(resolve => setImmediate(resolve));
function start(f) {
  return createDatabaseObserver(f.context)({ ...databaseLimits, signal: f.controller.signal });
}

test('D3.2 observes one qualified transcript, fragmented output, decimal strings, and adapter integration', async () => {
  const f = fixture({ fragmented: true });
  const summary = await qualifySynthetic(f.context);
  assert.deepEqual(summary, { ...expected, readOnly:true, inRecovery:false, allowedIdleClients:1 });
  assert.deepEqual(f.stats(), { launched:1,writes:1,eof:1,runtimeCalls:2,killed:0 });
  assert.equal(f.evidence[0].gracefulInputClosed,true);
  assert.equal(f.evidence[0].remoteClientCompletion,true);
  assert.equal(f.evidence[0].rollbackFrame,true);
  assert.equal(f.evidence[0].projectedStdout.length,4);
  assert.equal(f.evidence[0].runtime.clients[0].role,'app');
  const buffered=fixture({ bufferUntilEof:true });
  assert.equal((await start(buffered)).reachable,1);
  assert.equal(buffered.stats().eof,1);
});

test('D3.2 enforces exact connection boundary and refuses late or missing readiness', async () => {
  assert.equal((await start(fixture({ readyAt:1500 }))).reachable,1);
  const late=fixture({ readyAt:1501 });
  await assert.rejects(start(late), /late connection readiness/);
  assert.equal(late.stats().writes,0);
  const stalled=fixture({ stallReady:true });
  const result=assert.rejects(start(stalled), ObservationUnresolved);
  await turn();
  stalled.advance(1500);
  await result;
  assert.equal(stalled.stats().writes,0);
});

test('D3.2 handles stalled metadata and incomplete graceful cleanup within deadlines', async () => {
  const before=fixture({ stallRuntime:true });
  const noConnection=assert.rejects(start(before), /Runtime identity observation unresolved/);
  await turn();
  before.advance(4500);
  await noConnection;
  assert.equal(before.stats().launched,0);
  const slow=fixture({ outputStall:true,noCloseOnKill:true });
  const noCompletion=assert.rejects(start(slow), ObservationUnresolved);
  await turn();
  slow.advance(4500);
  await turn();
  slow.advance(5000);
  await noCompletion;
  assert.equal(slow.stats().killed,1);
  assert.equal(slow.evidence[0].remoteClientCompletion,false);
  const aborted=fixture({ outputStall:true });
  const rejected=assert.rejects(start(aborted),ObservationUnresolved);
  await turn();
  aborted.controller.abort();
  await rejected;
  assert.equal(aborted.stats().killed,1);
  assert.equal(aborted.inputCloses(),1);
  assert.equal(aborted.evidence[0].abnormalInputCloseRequested,true);
  assert.equal(aborted.evidence[0].localCompletion,true);
  assert.equal(aborted.evidence[0].remoteClientCompletion,false);
  await assert.rejects(start(fixture({ closeAt:4501 })), /Attributable client completion/);
});

test('D3.2 rejects completion after retention crosses the whole-observation deadline', async () => {
  assert.equal((await start(fixture({ retainAt:5000 }))).reachable,1);
  await assert.rejects(start(fixture({ retainAt:5001 })),/exceeded total deadline/);
});

test('D3.2 partial write, malformed record, output overflow, and missing rollback fail closed', async () => {
  for (const variant of [
    { response:'BEGIN\nSET\n{"x":\n',closeWithoutCleanup:true },
    { response:'BEGIN\nSET\n',closeWithoutCleanup:true },
    { response:'BEGIN\nSET\n{}\nD3_OBSERVER_ROLLBACK\n',closeWithoutCleanup:true },
    { writeError:true },{ overflow:true }
  ]) {
    const f=fixture(variant);
    await assert.rejects(start(f), ObservationUnresolved);
    assert.equal(f.evidence.length,1);
  }
  const partial=fixture({ forgetWrite:true });
  const pending=assert.rejects(start(partial), ObservationUnresolved);
  await turn();
  partial.advance(4500);
  await pending;
  assert.equal(partial.stats().writes,1);
});

test('D3.2 rejects role, registered database, and independent expected identity drift', async () => {
  for (const altered of [
    { ...record(),self:{ ...record().self,usesysid:'10' } },
    { ...record(),database:'secret-db-that-must-not-be-retained' },
    { ...record(),oid:'43',self:{ ...record().self,datid:'43' } }
  ]) {
    const f=fixture({ record:altered });
    await assert.rejects(start(f));
    assert.doesNotMatch(JSON.stringify(f.evidence), /secret-db-that-must-not-be-retained/);
  }
  const unapprovedIdentity=fixture();
  unapprovedIdentity.context.expected={ ...expected,systemIdentity:'900' };
  await assert.rejects(start(unapprovedIdentity), /systemIdentity/);
});

test('D3.2 rolls back otherwise valid metadata but holds on unsafe client classifications', async () => {
  for (const row of [
    { ...client,address:'172.24.0.6' }, { ...client,address:null }, { ...client,usesysid:'16389' },
    { ...client,hasTransaction:true }, { ...client,waitEventType:null }, { ...client,state:'active' },
    { ...client,datid:'43' }, { ...client,pid:'20' }, { ...client,port:null }
  ]) {
    const f=fixture({ record:{ ...record(), clients:[row] } });
    await assert.rejects(start(f), /client/i);
    assert.equal(f.evidence[0].rollbackFrame,true);
  }
  await assert.rejects(start(fixture({ record:{ ...record(), statisticsPrivilege:false } })),/visibility/);
  await assert.rejects(start(fixture({ record:{ ...record(), unclassifiedBackends:1 } })),/visibility/);
  await assert.rejects(start(fixture({ runtime:() => ({ ...snapshot(),clients:[snapshot().clients[0],snapshot().clients[0]] }) })),/unambiguous/);
});

test('D3.2 row 257 holds, exact 256 accepted, own backend never counts, candidate stays distinct', async () => {
  const rows=Array.from({ length:257 },(_,i) => ({ ...client,pid:1000+i }));
  await assert.rejects(start(fixture({ record:{ ...record(),clients:rows } })), /overflow/);
  assert.equal((await start(fixture({ record:{ ...record(),clients:rows.slice(0,256) } }))).clients.length,256);
  const f=fixture({ record:{ ...record(),clients:[client,{...client,pid:34,address:'172.24.0.3'}] } });
  const result=await start(f);
  assert.deepEqual(result.clients.map(row => row.role),['app','candidate']);
  assert.equal((await start(fixture({ record:{ ...record(), clients:[] } }))).clients.length,0);
});

test('D3.2 uncertain client result holds even on local zero exit; diagnostics are safe and retained', async () => {
  for (const options of [
    { noEndAck:true }, { exitCode:1 }, { localSignal:'SIGTERM' }, { response:'BEGIN\n',closeWithoutCleanup:true }
  ]) {
    const f=fixture(options);
    await assert.rejects(start(f), ObservationUnresolved);
    assert.equal(f.evidence[0].localCompletion,true);
    assert.equal(f.evidence[0].remoteClientCompletion,false);
  }
  const f=fixture({ stderr:'unclassified; password=fixture-secret\n' });
  await assert.rejects(start(f),/unclassified_stderr/);
  assert.equal(f.evidence[0].diagnostic,'unclassified_stderr');
  assert.doesNotMatch(JSON.stringify(f.evidence), /fixture-secret/);
  const statement=fixture({ stderr:'ERROR: canceling statement due to statement timeout\n' });
  await assert.rejects(start(statement),/statement_timeout/);
});

test('D3.2 compares fresh attribution epoch on both sides and stops after consumed attempt', async () => {
  const f=fixture({ runtime: count => ({ ...snapshot(), boot:'fixture-'+count }) });
  const adapter=createDatabaseObserver(f.context);
  const limits={ ...databaseLimits,signal:f.controller.signal };
  await assert.rejects(adapter(limits),/epoch changed/);
  await assert.rejects(adapter(limits),/consumed/);
  assert.equal(f.stats().launched,1);
});

test('D3.2 authority boundary, scoped argv, no credentials, SQL only after valid psql readiness', async () => {
  await assert.rejects(runLiveQualification(['/tmp/not-approved','0'.repeat(64)]),/disabled/);
  assert.throws(() => qualifySynthetic({}),/explicitly supplied/);
  assert.throws(() => observerArguments('root',3000),/numeric execution identity/);
  const args=observerArguments('999:999',3000);
  assert.deepEqual(args.slice(0,8), ['--context','default','container','exec','-i','--user','999:999',databaseTarget.container]);
  assert.ok(args.includes('PGPASSFILE=/dev/null/pgpass') && args.includes('-w') && args.includes('-X'));
  assert.doesNotMatch(args.join(' '),/PGPASSWORD|postgresql:\/\//);
  assert.doesNotMatch(observerSql,/\bquery\b|system_identifier/i);
  const f=fixture({ readyMarker:'secret before readiness\n' });
  await assert.rejects(start(f),ObservationUnresolved);
  assert.equal(f.stats().writes,0);
  assert.doesNotMatch(JSON.stringify(f.evidence),/secret before readiness/);
});

test('D3.2 container timeout uses exact bounded argv and secondary libpq connection cap', async () => {
  const f=fixture({ preflightAt:501,readyAt:525 });
  assert.equal((await start(f)).reachable,1);
  const argv=f.argv();
  assert.deepEqual(argv.slice(argv.indexOf('/usr/bin/env'),argv.indexOf('-X')),[
    '/usr/bin/env','-i','PATH=/usr/bin:/bin','LANG=C','HOME=/nonexistent','PGPASSFILE=/dev/null/pgpass',
    'PGCONNECT_TIMEOUT=2',
    'PGOPTIONS=-c default_transaction_read_only=on -c statement_timeout=1500 -c transaction_timeout=4000 -c idle_in_transaction_session_timeout=3000',
    '/usr/bin/timeout','--signal=TERM','--kill-after=0.500s','2.499s','/usr/bin/psql'
  ]);
  const evidence=f.evidence[0];
  assert.deepEqual(evidence.containerDeadline,{clientLifetimeMs:2499,killAfterMs:500,libpqConnectSeconds:2});
  assert.equal(501+1500+evidence.containerDeadline.clientLifetimeMs+evidence.containerDeadline.killAfterMs,5000);
  assert.equal(evidence.remoteClientCompletion,true);
  assert.equal(f.inputCloses(),0);
  for (const invalid of [0,3001,Infinity,1.25,undefined]) {
    assert.throws(() => observerArguments('999:999',invalid),/client lifetime/);
  }
  const low=fixture({ preflightAt:2999,readyAt:2999 });
  assert.equal((await start(low)).reachable,1);
  assert.ok(low.argv().includes('0.001s'));
  const tooLate=fixture({ preflightAt:3000 });
  await assert.rejects(start(tooLate),/Insufficient budget/);
  assert.equal(tooLate.stats().launched,0);
});

test('D3.2 expiry and ambiguous kill statuses never certify client or backend termination', async () => {
  for (const [status,classification] of [[124,'timeout_exit_reported'],[137,'kill_or_exit_137_unattributed']]) {
    const f=fixture({ clientDeadlineExit:status });
    await assert.rejects(start(f),ObservationUnresolved);
    const evidence=f.evidence[0];
    assert.equal(evidence.exitStatus,status);
    assert.equal(evidence.containerDeadlineResult,classification);
    assert.equal(evidence.localCompletion,true);
    assert.equal(evidence.remoteClientCompletion,false);
    assert.equal(evidence.gracefulInputClosed,false);
    assert.equal(evidence.rollbackFrame,false);
    assert.equal(evidence.independentBackendTermination,undefined);
    assert.equal(f.inputCloses(),1);
    assert.equal(f.stats().runtimeCalls,1);
  }
});

const { createProductionObservation, productionObservationClaim, validateProductionObserver, observerSource, qualifiedObserverDigest } =
  await import('./production-database-observation.mjs');
const { deriveEnvironmentEpoch } = await import('./provenance-admission.mjs');
const { identity } = await import('./provenance-records.mjs');
const { arch, platform } = await import('node:os');
const { verifiedObserverTransport } = await import('./database-observer-qualification.mjs');

function productionFixture(options = {}) {
  const boot = 'd6b391d4-544c-4596-a43c-93119bdcb212';
  const hash = 'a'.repeat(64);
  const facts = { schema: 's1-rehearsal-environment/v1', host: 'fixture', kernel: 'fixture', project: 'fixture', proxyUrl: 'fixture',
    gitRevision: 'a'.repeat(40), composeConfigSha256: hash, stableConfigSha256: hash, composeFiles: ['a','b'],
    tools: { node: 'fixture', docker: 'fixture', compose: 'fixture', flock: 'fixture' },
    network: { id: hash, name: 'fixture', driver: 'bridge' },
    volume: { name: 'fixture', driver: 'local', mountpoint: '/fixture', createdAt: at },
    services: Object.fromEntries(['app','candidate','db','nginx'].map(role => [role, {
      containerId: hash, imageId: 'sha256:' + hash,
      runtime: { os: 'linux', architecture: 'amd64', startedAt: at, restartCount: 0, mounts: [], ports: [] }
    }])) };
  const f = fixture({ ...options, runtime: () => ({ ...snapshot(), boot,
    containers: ['app','candidate','db'].map(role => ({ role, running: true,
      id: facts.services[role].containerId, image: facts.services[role].imageId,
      started: at, restarts: 0, networkId: hash })) }) });
  const trial = { trialId: 'trial', driverRunId: 'driver' };
  const challenge = { attemptId: 'attempt', challenge: 'challenge', observerDigest: qualifiedObserverDigest };
  const binding = { ...trial, ...challenge, schema: 'production-database-observation/v1',
    session: 'session', issued: '0', expires: '60000000000', expected, executionUser: '999:999',
    epoch: deriveEnvironmentEpoch({ boot, facts, hostRuntime: { os: platform(), architecture: arch() },
      database: { ...expected, allowedIdleClients: 1, readOnly: true, inRecovery: false } }),
    environmentSha256: identity('approved-environment', facts),
    runtime: { bootId: boot, networkId: hash, socketInode: 123, socketDevice: 63, runtimeSha256: hash },
    placement: { docker: '/usr/bin/docker', context: 'default', endpoint: 'unix:///var/run/docker.sock',
      psql: '/usr/bin/psql', timeout: '/usr/bin/timeout', socket: '/var/run/postgresql', port: 5432,
      container: databaseTarget.container, image: databaseTarget.image,
      role: databaseTarget.role, observerOid: databaseTarget.observerOid } };
  const authority = { mode: 'formal', assignments: [trial.trialId], source: { [observerSource]: qualifiedObserverDigest } };
  let pending = false;
  let used = false;
  const deps = { ...f.context, metadata: async () => ({ facts }), bootIdentity: async () => boot,
    finalContinuity: options.finalContinuity, onEnvironment: options.onEnvironment,
    claim() {
      if (pending) throw new ObservationUnresolved('Prior observer pending');
      assert.equal(used, false, 'Persistent one-use claim');
      pending = used = true;
    },
    release() { pending = false; } };
  const observation = () => createProductionObservation(binding, deps);
  return { f, trial, challenge, binding, authority, observation, pending: () => pending };
}

test('D3.4 qualified transcript creates the scoped admission observation once', async () => {
  const x = productionFixture();
  validateProductionObserver(x.binding, x.authority);
  const observe = x.observation();
  const admitted = await observe(x.trial, x.challenge);
  assert.equal(admitted.database.allowedIdleClients, 1);
  assert.equal(admitted.epoch, x.binding.epoch);
  assert.equal(admitted.observerDigest, qualifiedObserverDigest);
  assert.equal(x.pending(), false);
  await assert.rejects(observe(x.trial, x.challenge), /consumed/);
  await assert.rejects(x.observation()(x.trial, x.challenge), /Persistent one-use/);
  assert.equal(x.f.stats().launched, 1);
});

test('D3.4 fixture, qualification, forged context and changed source or placement are rejected', async () => {
  const x = productionFixture();
  for (const mode of ['fixture', 'qualification']) {
    assert.throws(() => validateProductionObserver(x.binding, { ...x.authority, mode }), /formal context/);
  }
  assert.throws(() => validateProductionObserver(x.binding, { ...x.authority, source: {} }), /binding/);
  assert.throws(() => validateProductionObserver({ ...x.binding, placement: {} }, x.authority), /binding/);
  await assert.rejects(verifiedObserverTransport({ mode: 'formal', productionObserver: x.binding }), /Verified production/);
  assert.equal(x.f.stats().launched, 0);
});

test('D3.4 wrong attempt, trial, fresh window and epoch never authorize admission', async () => {
  for (const change of [
    x => { x.challenge.attemptId = 'wrong'; },
    x => { x.trial.driverRunId = 'wrong'; },
    x => { x.binding.issued = '1'; },
    x => { x.binding.runtime.bootId = 'wrong'; },
    x => { x.binding.environmentSha256 = 'b'.repeat(64); }
  ]) {
    const x = productionFixture();
    change(x);
    await assert.rejects(x.observation()(x.trial, x.challenge));
    assert.equal(x.f.stats().launched, 0);
  }
  const x = productionFixture();
  x.binding.epoch = 'b'.repeat(64);
  await assert.rejects(x.observation()(x.trial, x.challenge), /epoch/);
  assert.equal(x.pending(), true);
});

test('D3.4 fabricated, incomplete, timed out and unresolved observer results leave a blocking claim', async () => {
  for (const options of [{ response: 'BEGIN\nSET\n{"reachable":1,"rolledBack":true}\nROLLBACK\n' },
    { response: '' }, { closeWithoutCleanup: true }, { record: { ...record(), oid: '43' } }, { clientDeadlineExit: 124 },
    { stallReady: true }]) {
    const x = productionFixture(options);
    const result = assert.rejects(x.observation()(x.trial, x.challenge), ObservationUnresolved);
    if (options.stallReady) {
      await turn();
      x.f.advance(1501);
    }
    await result;
    assert.equal(x.pending(), true);
    await assert.rejects(x.observation()(x.trial, x.challenge), /pending/);
    assert.equal(x.f.stats().launched, 1);
  }
});

test('D3.4 exclusive on-disk claim survives a new call and blocks a distinct attempt until release', t => {
  const dir = mkdtempSync('/tmp/d34-test-claim-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { binding } = productionFixture();
  const first = productionObservationClaim(dir, binding);
  const secondBinding = { ...binding, attemptId: 'second' };
  first.claim();
  assert.throws(() => productionObservationClaim(dir, secondBinding).claim(), ObservationUnresolved);
  assert.throws(() => productionObservationClaim(dir, binding).release(), /claim changed/);
  first.release();
  assert.equal(existsSync(join(dir, 'observer-pending.json')), false);
  assert.throws(() => productionObservationClaim(dir, binding).claim(), /already consumed/);
  productionObservationClaim(dir, secondBinding).claim();
});

test('D3.4 final continuity failure cannot release the claim or return admission evidence', async () => {
  const x = productionFixture({ finalContinuity: async () => { throw new Error('Runtime drift'); } });
  await assert.rejects(x.observation()(x.trial, x.challenge), /Runtime drift/);
  assert.equal(x.pending(), true);
  assert.equal(x.f.stats().launched, 1);
});

test('D3.4 database failure retains the verified environment stage', async () => {
  const { blockedObservation, validateBlockedObservation } = await import('./provenance-admission.mjs');
  let stage = 'environment';
  const completedChecks = [];
  const x = productionFixture({ clientDeadlineExit: 124, onEnvironment() {
    assert.equal(x.f.stats().launched, 0);
    completedChecks.push('environment');
    stage = 'observation';
  } });
  await assert.rejects(x.observation()(x.trial, x.challenge), error => {
    const event = { observationAttempt: x.challenge, observerUnresolved: true,
      blockedObservation: blockedObservation({ trial: x.trial, challenge: x.challenge,
        observer: qualifiedObserverDigest, stage, completedChecks, error }) };
    assert.equal(event.blockedObservation.stage, 'observation');
    assert.deepEqual(event.blockedObservation.safePartialFacts, { environment: 'passed' });
    assert.deepEqual(event.blockedObservation.unavailableFacts, ['observation', 'identity', 'freshness']);
    validateBlockedObservation(event, x.trial, qualifiedObserverDigest);
    return error instanceof ObservationUnresolved;
  });
});

test('D5 closing the phase before dispatch cannot launch a client or release its unresolved claim', async () => {
  const phase = new AbortController();
  const x = productionFixture({ onEnvironment: () => phase.abort() });
  await assert.rejects(x.observation()(x.trial, x.challenge, phase.signal), ObservationUnresolved);
  assert.equal(x.f.stats().launched, 0);
  assert.equal(x.pending(), true);
  await assert.rejects(x.observation()(x.trial, x.challenge), /pending/);
});
