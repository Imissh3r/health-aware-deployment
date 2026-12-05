import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { canonical, digest, identity, parseRecord, publishOnce, readVerified } from './provenance-records.mjs';
import { ledgerPrefix, openCommitments, retainTransition } from './provenance-receipts.mjs';
import { createDispatchPermit, deriveEnvironmentEpoch, dispatchGate, ObservationUnresolved, observeDatabase, verifyDispatchGate, verifyEnvironmentEpoch } from './provenance-admission.mjs';
import { buildIndex, captureArtifact, enumerateEvidence, registerProducers, verifyIndexedBytes } from './provenance-seal.mjs';
import { executablePaths } from './verified-collection-bootstrap.mjs';
import { generateCollectionManifest, generateRehearsalManifest, initializeCollection, openCollection } from './formal-collection.mjs';
import { observeRehearsalEnvironment } from './rehearsal-environment.mjs';
import { inspectApprovedTrialContract, inspectModernObligations } from './provenance-contract.mjs';

function temporary(t) {
  const root = mkdtempSync(join(tmpdir(), 'c3-local-fixture-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

test('canonical records reject nested duplicate keys, unsafe numbers and invalid UTF-8', () => {
  const value = { z: '10', a: [true, null, 10] };
  const bytes = canonical(value);
  assert.equal(bytes.toString(), '{"a":[true,null,10],"z":"10"}');
  assert.equal(identity('a', value), identity('a', parseRecord(bytes)));
  assert.notEqual(identity('a', value), identity('b', value));
  assert.notEqual(digest(bytes), identity('a', value));
  for (const input of ['{"outer":{"x":1,"\\u0078":2}}', '{"x":9007199254740993}',
    '{"x":1e1}', '{"x":-0}', '{"x":1.1}', '{"x":"\\ud800"}']) {
    assert.throws(() => parseRecord(Buffer.from(input), { exact: false }));
  }
  assert.throws(() => parseRecord(Buffer.from([0x22, 0xc0, 0x80, 0x22])));
});

test('separate commitment head, exact ledger prefixes, terminal and final closure', t => {
  const dir = temporary(t);
  const root = join(dir, 'store');
  mkdirSync(join(root, 'collection', 'commitments'), { recursive: true });
  const approval = { collection: 'collection', mode: 'formal' };
  publishOnce(root, 'collection/approval.json', canonical(approval));
  const store = openCommitments({ root, repository: join(dir, 'repo'), candidate: join(dir, 'candidate'),
    collection: 'collection', approvalId: identity('approval', approval) });
  const ledger = [];
  let head = null;
  const retain = kind => {
    const count = ledger.length;
    const record = { kind, producer: 'fixture', retainedAt: '2026-11-28T00:00:00.000Z', count,
      approval: identity('approval', approval), collection: 'collection', prefix: ledgerPrefix(ledger, count),
      predecessor: head?.id ?? null, sequence: (head?.record.sequence ?? 0) + 1,
      associated: count ? digest(ledger.at(-1)) : null };
    head = store.retain(record, ledger, record.predecessor);
    return head;
  };
  const add = type => ledger.push(canonical({ type }));
  const genesis = retain('genesis');
  add('preflight_blocked');
  retain('blocked');
  add('reconcile');
  retain('decision');
  add('start');
  retain('admission');
  add('dispatch_intent');
  add('outcome');
  retain('terminal');
  add('final_closure');
  const closure = retain('closure');
  assert.equal(store.resolveHead(ledger, closure.id, { final: true, expectedClosure: closure.id }).unacknowledged, 0);
  assert.throws(() => store.resolveHead(ledger, closure.id, { final: true }), /final closure/);
  assert.throws(() => store.resolveHead(ledger, genesis.id), /head differs/);
  assert.throws(() => store.resolveHead(ledger, null), /expected head/);
  assert.throws(() => store.recoverExact(ledger, closure.id, Buffer.from('{}')), /Recovery bytes/);
  assert.equal(store.recoverExact(ledger, closure.id, closure.bytes).id, closure.id);
  rmSync(join(root, 'collection/commitments/000000000006.json'));
  assert.throws(() => store.resolveHead(ledger, closure.id), /head differs/);
});

test('verified artifact buffers, exclusive publication, unsafe paths and pending producers', t => {
  const root = temporary(t);
  mkdirSync(join(root, 'trial'));
  publishOnce(root, 'trial/evidence.json', canonical({ reached: true }));
  assert.throws(() => publishOnce(root, 'trial/evidence.json', canonical({ changed: true })), /EEXIST/);
  assert.throws(() => readVerified(root, '../escape'), /Unsafe evidence path/);
  const registry = registerProducers(['driver']);
  const close = registry.start('driver');
  const roots = { own: root };
  const key = 'own:trial/evidence.json';
  const { ref } = captureArtifact(roots, 'own', 'trial/evidence.json');
  const seal = () => buildIndex({ trialId: 'trial', artifacts: [ref], absent: [], missing: [],
    producers: registry.snapshot(), expectedProducers: ['driver'] });
  assert.equal(seal().disposition, 'partial');
  close();
  const bytes = verifyIndexedBytes(seal(), roots, [key], enumerateEvidence(root, 'trial').map(path => 'own:' + path));
  assert.equal(parseRecord(bytes.get(key)).reached, true);
  writeFileSync(join(root, 'trial', 'evidence.json'), '{}');
  assert.throws(() => verifyIndexedBytes(seal(), roots, [key], [key]), /bytes differ/);
  symlinkSync('evidence.json', join(root, 'trial', 'alias'));
  assert.throws(() => enumerateEvidence(root, 'trial'), /Unsafe path/);
});

test('dispatch samples after intent and never reuses its original permit', async () => {
  const observation = { session: 'process', boot: 'boot', clock: 'clock', epoch: 'epoch', earliest: '0', completed: '1' };
  const order = [];
  let clock = '1';
  const make = (intentPublicationFinishesAt, associated = 'start') => createDispatchPermit({
    observation, start: { rawSha256: 'start' },
    verifyAdmission: async () => ({ record: { kind: 'admission', associated }, id: 'receipt' }),
    appendIntent: async () => {
      order.push('intent');
      clock = intentPublicationFinishesAt;
    },
    finalSample: async () => {
      order.push('sample');
      return { ...observation, at: clock, launchSafe: true };
    },
    recordGate: sample => order.push('gate:' + sample.at),
    invoke: () => order.push('invoke')
  });
  await assert.rejects(make('1', 'wrong')(), /Exact admission/);
  await assert.rejects(make('60000000001')(), /stale/);
  assert.deepEqual(order.splice(0), ['intent', 'sample']);
  const permitted = make('60000000000');
  await permitted();
  await assert.rejects(permitted(), /already used/);
  assert.deepEqual(order, ['intent', 'sample', 'gate:60000000000', 'invoke']);
});

test('injected database observations are bounded and reject incomplete activity visibility', async () => {
  const expected = { database: 'fixture', oid: 42, serverVersion: '160000', postmasterStart: 'fixture-start',
    systemIdentity: '7', serverEncoding: 'UTF8', maxConnections: 100, defaultIsolation: 'read committed' };
  const fixture = { ...expected, reachable: 1, visibilityComplete: true, rolledBack: true,
    transactionReadOnly: true, inRecovery: false, clients: [] };
  const options = { expected, now: () => 0n, allowedClient: () => false };
  assert.equal((await observeDatabase(async limits => {
    assert.equal(limits.connectionMs, 1500);
    assert.equal(limits.statementMs, 1500);
    assert.equal(limits.observationMs, 5000);
    assert.equal(limits.requestedActivityRows, 257);
    return fixture;
  }, options)).database, 'fixture');
  await assert.rejects(observeDatabase(async () => ({ ...fixture, clients: Array(257).fill({}) }), options), /overflow/);
  await assert.rejects(observeDatabase(async () => ({ ...fixture, visibilityComplete: false }), options), /Incomplete/);
});

test('authenticated draft profile requires modern schedule owner and records after alert', () => {
  const catalogueBytes = readFileSync(new URL('./formal-evidence-contract.json', import.meta.url));
  const trial = { trialId: 'trial', scenario: 'S3', arm: 'C' };
  const events = [{ event: 'trial_started', ...trial }, { event: 'operations_settlement' }, { event: 'deployment_returned',
    outcome: { status: 'SWITCHED', deployment_id: 'owner' } },
  { event: 'external_alert', id: 'alert', host_monotonic_ns: '1' }];
  const check = () => inspectModernObligations({ catalogueBytes, expectedDigest: digest(catalogueBytes),
    events, summary: {}, trial, partial: false });
  assert.deepEqual(check(), ['operator_schedule_required']);
  events.push({ event: 'operator_delay_scheduled', alert_id: 'alert', due_monotonic_ns: '10000000001' });
  assert.deepEqual(check(), ['operator_schedule_linkage', 'operator_wait_disposition']);
});


test('bootstrap binds the positive fixture closure and rejects substitutions before import', t => {
  const parent = temporary(t);
  const root = join(parent, 'source');
  const candidate = join(parent, 'candidate');
  const storeRoot = join(parent, 'store');
  const bootstrap = join(root, 'tools/experiments/verified-collection-bootstrap.mjs');
  const source = {};
  for (const path of executablePaths) {
    const bytes = readFileSync(path);
    const target = join(root, path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, bytes);
    source[path] = digest(bytes);
  }
  const revision = 'a'.repeat(40);
  const manifest = generateCollectionManifest({ seed: '01', gitRevision: revision, frozen: null });
  initializeCollection(candidate, manifest, { mode: 'fixture' });
  const manifestSha256 = digest(readFileSync(join(candidate, 'manifest.json')));
  const environmentSha256 = identity('approved-environment', {});
  const retained = { collection: 'fixture', mode: 'fixture', manifestSha256, environmentSha256 };
  const approvalId = identity('approval', retained);
  mkdirSync(join(storeRoot, 'fixture', 'commitments'), { recursive: true });
  publishOnce(storeRoot, 'fixture/approval.json', canonical(retained));
  const store = openCommitments({ root: storeRoot, repository: root, candidate,
    collection: 'fixture', approvalId });
  const genesis = store.retain({ approval: approvalId, collection: 'fixture', kind: 'genesis', sequence: 1,
    predecessor: null, prefix: ledgerPrefix([], 0), count: 0, associated: null, producer: 'test',
    retainedAt: '2026-11-28T00:00:00.000Z' }, [], null);
  const approval = { schema: 'execution-approval/v1', candidate, mode: 'fixture',
    manifestSha256, environmentSha256, expectedHead: genesis.id, approvalId, collection: 'fixture',
    commitmentRoot: storeRoot, assignments: manifest.pairs.flatMap(pair => pair.original.arms.map(arm => arm.trialId)),
    execution: { source, revision, git: '/usr/bin/git', runtime: { node: process.version, execPath: process.execPath, sha256: digest(readFileSync(process.execPath)) },
      launch: { cwd: root } } };
  const approvalPath = join(parent, 'approval.json');
  const launch = ({ override = approval, bootstrapSha256 = digest(readFileSync(bootstrap)) } = {}) => {
    const bytes = canonical(override);
    writeFileSync(approvalPath, bytes);
    return spawnSync(process.execPath, [bootstrap, approvalPath, digest(bytes), candidate, bootstrapSha256],
      { cwd: root, encoding: 'utf8', env: { PATH: '/usr/bin:/bin' } });
  };
  const positive = launch();
  assert.equal(positive.status, 0, positive.stderr);
  assert.equal(JSON.parse(positive.stdout).trial.trialId, approval.assignments[0]);
  assert.match(launch({ bootstrapSha256: '0'.repeat(64) }).stderr, /expected bootstrap bytes/);
  assert.throws(() => openCollection(candidate, { executionContext: {} }), /Invalid verified execution context/);
  const { 'tools/driver/driver.js': omitted, ...incomplete } = source;
  const missing = launch({ override: { ...approval, execution: { ...approval.execution, source: incomplete } } });
  assert.match(missing.stderr, /Invalid executable closure scope/);
  const substituted = launch({ override: { ...approval, manifestSha256: '0'.repeat(64) } });
  assert.match(substituted.stderr, /Unapproved manifest bytes/);
  writeFileSync(join(root, 'tools/experiments/formal-collection.mjs'),
    'throw new Error("EXECUTION_IMPORT_SENTINEL");');
  const rejected = launch();
  assert.equal(rejected.status, 1);
  assert.match(rejected.stderr, /Executable bytes differ from approved closure/);
  assert.doesNotMatch(rejected.stderr, /EXECUTION_IMPORT_SENTINEL/);
});

test('cancellation of a noncooperative database observer leaves termination unresolved', async () => {
  let expire;
  let cancelled = false;
  let signal;
  const operation = observeDatabase(({ signal: suppliedSignal }) => {
    signal = suppliedSignal;
    return new Promise(() => {});
  }, { expected: {}, now: () => 0n, allowedClient: () => false,
    deadline: (milliseconds, requestExpiry) => {
      assert.equal(milliseconds, 5000);
      expire = requestExpiry;
      return () => { cancelled = true; };
    } });
  await Promise.resolve();
  expire();
  await assert.rejects(operation, ObservationUnresolved);
  assert.equal(signal.aborted, true);
  assert.equal(cancelled, true);
});

test('stripped Driver intent and operator events do not switch corroborated modern execution to historical', () => {
  const catalogueBytes = readFileSync(new URL('./formal-evidence-contract.json', import.meta.url));
  const trial = { trialId: 'trial', scenario: 'S3', arm: 'C' };
  const issues = inspectModernObligations({ catalogueBytes, expectedDigest: digest(catalogueBytes),
    artifactNames: ['driver/requests.csv'],
    events: [{ event: 'trial_started', ...trial }, { event: 'operations_settlement' }],
    summary: { workflow: { restore: { id: 'erased' } } }, trial, partial: false });
  assert.ok(issues.includes('driver_invocation_identity'));
  assert.ok(issues.includes('driver_lifecycle_required'));
  assert.ok(issues.includes('operator_schedule_required'));
});

function admissionFixture(t, { observationError, staleAfterIntent = false, invalidateFirst = false } = {}) {
  const parent = temporary(t);
  const candidate = join(parent, 'candidate');
  const storeRoot = join(parent, 'store');
  const facts = { role: 'deterministic-fixture' };
  const revision = 'a'.repeat(40);
  const frozen = {
    project: 'fixture', proxyUrl: 'http://127.0.0.1:18080/api/work', host: 'fixture',
    stableConfigSha256: '1'.repeat(64), environmentFingerprint: '2'.repeat(64),
    composeConfigSha256: '3'.repeat(64), composeConfigRef: 'fixture:compose',
    preflightRef: 'fixture:preflight', imageDigests: { candidate: 'sha256:' + '4'.repeat(64) }
  };
  const manifest = generateCollectionManifest({ seed: '01', gitRevision: revision, frozen });
  initializeCollection(candidate, manifest, { mode: 'fixture' });
  const approval = { collection: 'fixture', mode: 'fixture',
    manifestSha256: digest(readFileSync(join(candidate, 'manifest.json'))),
    environmentSha256: identity('approved-environment', facts) };
  const approvalId = identity('approval', approval);
  mkdirSync(join(storeRoot, 'fixture', 'commitments'), { recursive: true });
  publishOnce(storeRoot, 'fixture/approval.json', canonical(approval));
  const store = openCommitments({ root: storeRoot, repository: process.cwd(), candidate,
    collection: 'fixture', approvalId });
  let head = store.retain({ approval: approvalId, collection: 'fixture', kind: 'genesis', sequence: 1,
    predecessor: null, prefix: ledgerPrefix([], 0), count: 0, associated: null, producer: 'test',
    retainedAt: '2026-11-28T00:00:00.000Z' }, [], null).id;
  let calls = 0;
  let samples = 0;
  const options = {
    verifyEnvironment: () => ({ gitRevision: revision, frozen }),
    fixtureProvenance: {
      store, expectedHead: () => head, acceptHead: next => { head = next; },
      observe: async (trial, challenge) => {
        const failure = typeof observationError === 'function' ? await observationError() : observationError;
        if (failure) throw failure;
        return { ...challenge, facts, trialId: trial.trialId, driverRunId: trial.driverRunId,
          boot: 'fixture', session: 'fixture', clock: 'fixture', epoch: deriveEnvironmentEpoch({ boot: 'fixture', facts }, { fixture: true }), earliest: '0', completed: '1' };
      },
      finalSample: observation => ({ ...observation, launchSafe: true,
        at: staleAfterIntent && ++samples > 1 ? '60000000001' : '2' })
    },
    fixtureRunners: { S1: ({ arm, trialId, evidenceRoot }) => {
      calls++;
      const directory = join(evidenceRoot, trialId);
      const runId = trialId + '-driver';
      mkdirSync(join(directory, runId), { recursive: true });
      const outcome = { arm, trialId, runId, directory, scenario: 'S1', nextArmAllowed: true,
        validity: { status: invalidateFirst && calls === 1 ? 'invalid' : 'valid', issues: [] },
        reset: { status: 'verified', event: { event: 'reset_verified', evidence: { synthetic: true } } },
        cleanup: { status: 'completed' } };
      for (const path of ['classifier.json', 'events.jsonl', runId + '/run.json', runId + '/requests.csv']) {
        writeFileSync(join(directory, path), '{}');
      }
      writeFileSync(join(directory, 'summary.json'), JSON.stringify(outcome));
      return outcome;
    } }
  };
  return { open: () => openCollection(candidate, options), calls: () => calls };
}

test('committed admission blocks stale consumed starts and reopened redispatch', async t => {
  const fixture = admissionFixture(t, { staleAfterIntent: true });
  const collection = fixture.open();
  const entry = await collection.runNext();
  assert.equal(entry.type, 'interrupted');
  assert.equal(entry.dispatchGate, undefined);
  assert.deepEqual(collection.inspect().events.map(event => event.type), ['start', 'dispatch_intent', 'interrupted']);
  await assert.rejects(fixture.open().runNext(), /interrupted_or_unresolved/);
  assert.equal(fixture.calls(), 0);
});

test('unresolved committed observation blocks before start and cannot be reconciled by flags', async t => {
  const fixture = admissionFixture(t, { observationError: new ObservationUnresolved('test') });
  const collection = fixture.open();
  const entry = await collection.runNext();
  assert.equal(entry.type, 'preflight_blocked');
  assert.equal(entry.observerUnresolved, true);
  assert.ok(entry.observationAttempt.challenge);
  assert.equal(collection.inspect().events.length, 1);
  assert.throws(() => collection.reconcile({ authorizedBy: 'fixture', reason: 'fixture', evidenceRef: 'fixture',
    resetVerified: true, operationsSettled: true }), /Observer termination is unresolved/);
  assert.equal(fixture.calls(), 0);
});

test('committed decision preserves order and consumes distinct replacement assignments', async t => {
  const fixture = admissionFixture(t, { invalidateFirst: true });
  const collection = fixture.open();
  const first = await collection.runNext();
  const second = await collection.runNext();
  assert.equal(collection.inspect().status, 'pair_review_required');
  collection.decidePair({ decision: 'replace', authorizedBy: 'fixture', reason: 'technical failure',
    evidenceRef: 'fixture', invalidTrialId: first.trialId, technicalReason: 'fixture data loss', matchingInvalid: true });
  const replacement = await fixture.open().runNext();
  assert.equal(replacement.type, 'outcome');
  assert.notEqual(replacement.trialId, first.trialId);
  assert.equal(replacement.outcome.arm, first.outcome.arm);
  const secondReplacement = await fixture.open().runNext();
  assert.equal(secondReplacement.outcome.arm, second.outcome.arm);
});

test('concurrent committed starts invoke one runner', async t => {
  const fixture = admissionFixture(t);
  const results = await Promise.allSettled([fixture.open().runNext(), fixture.open().runNext()]);
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal(fixture.calls(), 1);
  assert.equal(fixture.open().inspect().events.filter(event => event.type === 'start').length, 1);
});


test('committed reconciliation does not consume the failed pre-start assignment', async t => {
  let fail = true;
  const fixture = admissionFixture(t, { observationError: () => fail ? new Error('fixture preflight') : null });
  const collection = fixture.open();
  const blocked = await collection.runNext();
  assert.equal(blocked.type, 'preflight_blocked');
  assert.equal(collection.reconcile({ authorizedBy: 'fixture', reason: 'fixture', evidenceRef: 'fixture',
    resetVerified: true, operationsSettled: true }).type, 'reconcile');
  fail = false;
  const next = await fixture.open().runNext();
  assert.equal(next.type, 'outcome');
  assert.equal(next.trialId, blocked.trial.trialId);
  assert.equal(fixture.calls(), 1);
});

test('qualification has a distinct scope and cannot acquire dispatch authority from fixture options', async t => {
  const root = join(temporary(t), 'qualification');
  const frozen = {
    project: 'health-aware-workflow-comparison', proxyUrl: 'http://127.0.0.1:18080/api/work', host: 'fixture',
    stableConfigSha256: '1'.repeat(64), environmentFingerprint: '2'.repeat(64),
    composeConfigSha256: '3'.repeat(64), composeConfigRef: 'fixture:compose',
    preflightRef: 'fixture:preflight', imageDigests: { candidate: 'sha256:' + '4'.repeat(64) }
  };
  const manifest = generateRehearsalManifest({ sessionId: 'offline', gitRevision: 'a'.repeat(40),
    frozen, arms: [{ scenario: 'S1', arm: 'H' }] });
  initializeCollection(root, manifest, { mode: 'qualification' });
  const collection = openCollection(root);
  assert.equal(collection.inspect().mode, 'qualification');
  assert.equal(collection.inspect().trial.trialId, manifest.arms[0].trialId);
  await assert.rejects(collection.runNext(), /verified provenance admission/);
  assert.throws(() => openCollection(root, { fixtureProvenance: {} }), /cannot authorize production/);
});

test('authenticated formal and qualification scopes share synthetic admission and acknowledgement recovery', t => {
  const parent = temporary(t);
  const root = join(parent, 'source');
  const source = {};
  for (const path of executablePaths) {
    const bytes = readFileSync(path);
    const target = join(root, path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, bytes);
    source[path] = digest(bytes);
  }
  const runner = join(root, 'synthetic-admission.mjs');
  writeFileSync(runner, `
    import fs, { readFileSync, mkdirSync, writeFileSync } from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    import { createHash } from 'node:crypto';
    import { join } from 'node:path';
    import { openApprovedCollection } from './tools/experiments/verified-collection-bootstrap.mjs';
    let AdmissionAcknowledgementLost, deriveEnvironmentEpoch;
    let actualRunners;
    const [approvalPath, approvalSha256, candidate, bootstrapSha256, outcome] = process.argv.slice(2);
    const {manifest} = JSON.parse(readFileSync(join(candidate, 'manifest.json')));
    const approval = JSON.parse(readFileSync(approvalPath));
    const commitments = join(approval.commitmentRoot, approval.collection, 'commitments');
    let fsyncFailure;
    let acknowledgements = 0;
    if (outcome.startsWith('fsync-')) {
      const original = fs.fsyncSync;
      fs.fsyncSync = fd => {
        const path = fs.readlinkSync('/proc/self/fd/' + fd);
        if ((outcome === 'fsync-file' && path.startsWith(commitments + '/.pending-')) ||
            (outcome === 'fsync-directory' && path === commitments && fs.existsSync(join(commitments, '000000000002.json')))) {
          fsyncFailure = path;
          throw Object.assign(new Error('Injected fsync failure'), { code: 'EIO' });
        }
        return original(fd);
      };
      syncBuiltinESMExports();
    }
    let invoked = 0;
    let samples = 0;
    let blockOnce = ['reconcile', 'blocked-replay'].includes(outcome);
    const collection = await openApprovedCollection({ approvalPath, approvalSha256, candidate, bootstrapSha256,
      root: process.cwd(), substitute: {
        verifyEnvironment: () => ({ gitRevision: manifest.gitRevision, frozen: manifest.frozen }),
        observe: (trial, challenge) => {
          if (blockOnce) { blockOnce = false; throw new Error('private fixture detail'); }
          return { ...challenge, facts: { kind: 'offline' },
            trialId: trial.trialId, driverRunId: trial.driverRunId, earliest: '0', completed: '1',
            boot: 'fixture', session: 'fixture', clock: 'fixture', epoch: deriveEnvironmentEpoch({ boot: 'fixture', facts: { kind: 'offline' } }, { fixture: true }) };
        },
        postObserve: before => ({ ...before, earliest: '3', completed: '4' }),
        finalSample: observation => ({ ...observation, launchSafe: true,
          at: outcome === 'stale' && ++samples > 1 ? '60000000001' : '2' }),
        acknowledge: () => {
          acknowledgements++;
          if (outcome === 'substituted') {
            const approval = JSON.parse(readFileSync(approvalPath));
            const file = join(approval.commitmentRoot, approval.collection, 'commitments/000000000002.json');
            writeFileSync(file, readFileSync(file, 'utf8').replace('"producer":"fixture"', '"producer":"tampered"'));
          }
          if (outcome === 'uncertain') {
            const approval = JSON.parse(readFileSync(approvalPath));
            writeFileSync(join(approval.commitmentRoot, approval.collection, 'commitments/.pending-uncertain'), '');
            throw new Error('Uncertain publication');
          }
          throw new AdmissionAcknowledgementLost('fixture lost acknowledgement');
        },
        runners: Object.fromEntries(['S1', 'S2', 'S3'].map(scenario => [scenario, ({ arm, trialId, evidenceRoot }) => {
          invoked++;
          if (outcome === 'actual-preflight-stop') {
            return actualRunners[scenario]({ arm, trialId, evidenceRoot, frozen: manifest.frozen, accountEvidence: true }, {
              now: () => 0n,
              waitUntil: (_deadline, signal) => new Promise(resolve =>
                signal.addEventListener('abort', resolve, { once: true })),
              preflight() { throw new Error('Fixture preflight rejected'); }
            });
          }
          const directory = join(evidenceRoot, trialId);
          const runId = trialId + '-driver';
          mkdirSync(join(directory, runId), { recursive: true });
          const invalid = ['replace', 'shortfall'].includes(outcome) && invoked === 1;
          const result = { arm, trialId, runId, directory, scenario, nextArmAllowed: true,
            validity: { status: invalid ? 'invalid' : 'valid', issues: invalid ? ['fixture data loss'] : [] }, cleanup: { status: 'completed' },
            reset: { status: 'verified', event: { event: 'reset_verified', evidence: { fixture: true } } } };
          for (const file of ['classifier.json', 'events.jsonl', runId + '/run.json', runId + '/requests.csv']) {
            writeFileSync(join(directory, file), '{}');
          }
          writeFileSync(join(directory, 'summary.json'), JSON.stringify(result));
          return result;
        }]))
      } });
    ({ AdmissionAcknowledgementLost, deriveEnvironmentEpoch } = await import('./tools/experiments/provenance-admission.mjs'));
    const { canonical } = await import('./tools/experiments/provenance-records.mjs');
    if (outcome === 'actual-preflight-stop') actualRunners = {
      S1: (await import('./tools/experiments/run-formal-healthy-release.mjs')).runFormalHealthyRelease,
      S2: (await import('./tools/experiments/run-formal-faulty-candidate.mjs')).runFormalFaultyCandidate
    };
    const hash = bytes => createHash('sha256').update(bytes).digest('hex');
    const ledgerHash = sequence => hash(readFileSync(join(candidate, 'ledger', String(sequence).padStart(6, '0') + '.json')));
    const review = fields => {
      const proof = canonical({ schema: 'operational-review/v1', authorizedBy: 'fixture',
        reason: 'synthetic review', ...fields });
      const name = 'review-' + createHash('sha256').update(proof).digest('hex') + '.json';
      writeFileSync(join(candidate, name), proof);
      return { authorizedBy: 'fixture', reason: 'synthetic review', evidenceRef: name };
    };
    const assertMissingReview = (collection, decision) => {
      try { collection.reconcile(decision); }
      catch (error) { if (error.code === 'ENOENT') return; throw error; }
      throw new Error('Missing evidence was accepted');
    };
    let entry;
    let error;
    try { entry = await collection.runNext(); } catch (cause) { error = cause.message; }
    let view;
    let blocked;
    let replacement;
    let closure;
    let replayDenial;
    try {
      if (outcome === 'reconcile' && entry?.type === 'preflight_blocked') {
        blocked = entry;
        const sourceSha256 = ledgerHash(blocked.sequence);
        const observation = canonical({ schema: 'reset-observation/v1', trialId: entry.trial.trialId,
          sourceSha256, observer: approval.execution.source['tools/experiments/rehearsal-environment.mjs'],
          environmentSha256: approval.environmentSha256, routing: 'stable', ownership: 'clear',
          operations: 'quiescent', observerState: 'terminated' });
        const observationSha256 = hash(observation);
        const observationPath = join(candidate, 'reset-observation-' + observationSha256 + '.json');
        const decision = { ...review({ type: 'reconcile', subject: entry.trial.trialId,
          sourceSha256, observationSha256 }), resetVerified: true, operationsSettled: true };
        assertMissingReview(collection, decision);
        writeFileSync(observationPath, observation);
        collection.reconcile(decision);
        entry = await collection.runNext();
      }
      if (outcome === 'replace' && entry?.type === 'outcome') {
        const second = await collection.runNext();
        const decision = { decision: 'replace', invalidTrialId: entry.trialId, technicalReason: 'fixture data loss' };
        const proof = { ...decision, type: 'pair_decision', subject: second.outcome.trialId.replace(/-[HC]$/, ''),
          observedValidity: 'invalid', sourceSha256s: [ledgerHash(entry.sequence), ledgerHash(second.sequence)] };
        try {
          collection.decidePair({ ...review({ ...proof, observedIssues: ['invented issue'] }), ...decision, matchingInvalid: true });
          throw new Error('Conflicting technical evidence was accepted');
        } catch (cause) {
          if (!cause.message.includes('does not corroborate')) throw cause;
        }
        collection.decidePair({ ...review({ ...proof, observedIssues: ['fixture data loss'] }),
          ...decision, matchingInvalid: true });
        replacement = await collection.runNext();
      }
      if (outcome === 'shortfall' && entry?.type === 'outcome') {
        const second = await collection.runNext();
        collection.decidePair({ ...review({ type: 'pair_decision', subject: second.outcome.trialId.replace(/-[HC]$/, ''),
          decision: 'retain', sourceSha256s: [ledgerHash(entry.sequence), ledgerHash(second.sequence)] }), decision: 'retain' });
        for (let index = 2; index < 48; index++) await collection.runNext();
        closure = collection.closeVerifiedFixture();
      }
      if (entry?.type === 'outcome' && manifest.arms && outcome !== 'actual-preflight-stop') collection.closeVerifiedFixture();
      view = collection.inspect();
      if (outcome === 'reconcile') {
        const reconciled = view.events.find(event => event.type === 'reconcile');
        const path = join(candidate, reconciled.evidenceRef);
        const original = readFileSync(path);
        writeFileSync(path, '{}');
        try { collection.inspect(); }
        catch (error) { replayDenial = error.message; }
        finally { writeFileSync(path, original); }
      }
    } catch (cause) { error ??= cause.message; }
    console.log(JSON.stringify({ entry, invoked, view, error, blocked, replacement, closure, replayDenial, fsyncFailure, acknowledgements }));
  `);
  const revision = 'a'.repeat(40);
  const frozen = { project: 'health-aware-workflow-comparison', proxyUrl: 'http://127.0.0.1:18080/api/work', host: 'fixture',
    stableConfigSha256: '1'.repeat(64), environmentFingerprint: '2'.repeat(64),
    composeConfigSha256: '3'.repeat(64), composeConfigRef: 'fixture:compose', preflightRef: 'fixture:preflight',
    imageDigests: { candidate: 'sha256:' + '4'.repeat(64) } };
  const bootstrapPath = 'tools/experiments/verified-collection-bootstrap.mjs';
  const configuration = Object.fromEntries(['composeConfigSha256', 'project', 'proxyUrl', 'stableConfigSha256']
    .map(key => [key, frozen[key]]));
  const environmentSha256 = identity('approved-environment', { kind: 'offline' });
  const contractSha256 = source['tools/experiments/formal-evidence-contract.json'];
  for (const [exerciseMode, result] of [
    ['formal', 'recovered'], ['qualification', 'recovered'], ['formal', 'stale'],
    ['formal', 'substituted'], ['formal', 'uncertain'], ['formal', 'fsync-file'], ['formal', 'fsync-directory'], ['formal', 'replace'], ['qualification', 'reconcile'], ['qualification', 'blocked-replay'], ['formal', 'shortfall'],
    ['formal', 'actual-preflight-stop'], ['qualification', 'actual-preflight-stop']
  ]) {
    const base = join(parent, exerciseMode + '-' + result);
    const candidate = join(base, 'candidate');
    const commitmentRoot = join(base, 'commitments');
    const collection = 'exercise';
    const manifest = exerciseMode === 'formal' ? generateCollectionManifest({ seed: '01', gitRevision: revision, frozen })
      : generateRehearsalManifest({ sessionId: 'r02a', gitRevision: revision, frozen, arms: [{ scenario: result === 'actual-preflight-stop' ? 'S2' : 'S1', arm: 'H' }] });
    mkdirSync(base);
    initializeCollection(candidate, manifest, { mode: 'fixture' });
    const manifestSha256 = digest(readFileSync(join(candidate, 'manifest.json')));
    const retained = { collection, mode: 'fixture', exerciseMode, manifestSha256, environmentSha256,
      contractSha256, configuration, reviewers: ['fixture'] };
    const approvalId = identity('approval', retained);
    mkdirSync(join(commitmentRoot, collection, 'commitments'), { recursive: true });
    publishOnce(commitmentRoot, collection + '/approval.json', canonical(retained));
    const store = openCommitments({ root: commitmentRoot, repository: root, candidate, collection, approvalId });
    const expectedHead = store.retain({ approval: approvalId, collection, kind: 'genesis', sequence: 1,
      predecessor: null, prefix: ledgerPrefix([], 0), count: 0, associated: null, producer: 'test',
      retainedAt: '2026-11-28T00:00:00.000Z' }, [], null).id;
    const approval = { ...retained, schema: 'execution-approval/v1', candidate, commitmentRoot, expectedHead, approvalId,
      assignments: (manifest.arms ?? manifest.pairs.flatMap(pair => pair.original.arms)).map(arm => arm.trialId),
      execution: { source, revision, git: '/usr/bin/git', gitSha256: digest(readFileSync('/usr/bin/git')),
        runtime: { node: process.version, execPath: process.execPath, sha256: digest(readFileSync(process.execPath)) },
        launch: { cwd: root } } };
    const bytes = canonical(approval);
    const approvalPath = join(base, 'approval.json');
    writeFileSync(approvalPath, bytes);
    const child = spawnSync(process.execPath, [runner, approvalPath, digest(bytes), candidate, source[bootstrapPath], result],
      { cwd: root, encoding: 'utf8', env: { PATH: '/usr/bin:/bin' } });
    assert.ifError(child.error);
    assert.equal(child.status, 0, child.stderr);
    const output = JSON.parse(child.stdout);
    assert.equal(output.invoked, result === 'shortfall' ? 48 : result === 'replace' ? 3 : ['recovered', 'reconcile', 'actual-preflight-stop'].includes(result) ? 1 : 0,
      output.error);
    if (result === 'actual-preflight-stop') {
      assert.equal(output.entry.type, 'outcome', output.error);
      assert.equal(output.entry.sealDisposition, 'complete');
      assert.equal(output.view.exerciseMode, exerciseMode);
      assert.equal(output.view.status, 'reset_blocked');
      const index = JSON.parse(readFileSync(join(candidate, 'artifact-index-' + output.entry.artifactIndexId + '.json')));
      assert.equal(index.producers.driver_child, 'not_started');
      assert.ok(index.absent.some(path => path.endsWith('/requests.csv')));
    }
    if (result.startsWith('fsync-')) {
      const directory = join(commitmentRoot, collection, 'commitments');
      assert.ok(output.fsyncFailure);
      assert.equal(output.acknowledgements, 0);
      assert.equal(output.entry.type, 'interrupted');
      assert.equal(readFileSync(join(candidate, 'ledger/000001.json'), 'utf8').includes('"type": "start"'), true);
      assert.equal(JSON.parse(readFileSync(join(candidate, 'ledger/000002.json'))).type, 'interrupted');
      assert.equal(readdirSync(directory).some(name => name.startsWith('.pending-')), true);
      assert.equal(readdirSync(directory).includes('000000000002.json'), result === 'fsync-directory');
    }
    if (result === 'shortfall') {
      assert.equal(output.closure.coverage, 'shortfall');
      assert.equal(output.closure.completedAssignments, 46);
      assert.deepEqual(output.closure.shortfalls, [manifest.pairs[0].pairId]);
      assert.equal(output.view.status, 'collection_closed');
    }
    if (result === 'reconcile') {
      assert.match(output.replayDenial, /Review evidence does not substantiate/);
      assert.equal(output.blocked.blockedObservation.stage, 'observation');
      assert.equal(output.blocked.blockedObservation.termination, 'returned');
      assert.equal(output.blocked.trial.trialId, output.entry.trialId);
      assert.ok(!JSON.stringify(output.blocked).includes('private fixture detail'));
      assert.equal(output.view.status, 'collection_closed');
    }
    if (result === 'replace') {
      assert.equal(output.replacement.type, 'outcome', output.error);
      assert.equal(output.replacement.outcome.arm, output.entry.outcome.arm);
      assert.notEqual(output.replacement.trialId, output.entry.trialId);
    }
    if (result === 'recovered') {
      assert.equal(output.entry.type, 'outcome');
      assert.equal(output.view.mode, 'fixture');
      assert.equal(output.view.exerciseMode, exerciseMode);
      if (exerciseMode === 'qualification') assert.equal(output.view.status, 'collection_closed');
    }
    if (result === 'blocked-replay') {
      assert.equal(output.view.status, 'preflight_blocked');
      const ledger = join(candidate, 'ledger/000001.json');
      const original = JSON.parse(readFileSync(ledger));
      for (const [key, value] of [
        ['termination', 'unknown'], ['observer', '0'.repeat(64)], ['stage', 'freshness'],
        ['challenge', 'substituted'], ['unavailableFacts', []], ['safePartialFacts', { environment: 'conflicting' }]
      ]) {
        const changed = { ...original, blockedObservation: { ...original.blockedObservation, [key]: value } };
        const record = canonical(changed);
        writeFileSync(ledger, record);
        const alternate = join(base, 'conflicting-' + key);
        mkdirSync(join(alternate, collection, 'commitments'), { recursive: true });
        publishOnce(alternate, collection + '/approval.json', canonical(retained));
        const conflicting = openCommitments({ root: alternate, repository: root, candidate, collection, approvalId });
        const first = conflicting.retain({ approval: approvalId, collection, kind: 'genesis', sequence: 1,
          predecessor: null, prefix: ledgerPrefix([], 0), count: 0, associated: null, producer: 'test',
          retainedAt: '2026-11-28T00:00:00.000Z' }, [], null);
        const next = conflicting.retain({ approval: approvalId, collection, kind: 'blocked', sequence: 2,
          predecessor: first.id, prefix: ledgerPrefix([record], 1), count: 1, associated: digest(record),
          producer: 'test', retainedAt: '2026-11-28T00:00:01.000Z' }, [record], first.id);
        const approvalBytes = canonical({ ...approval, commitmentRoot: alternate, expectedHead: next.id });
        const alternateApproval = join(base, 'conflicting-' + key + '.json');
        writeFileSync(alternateApproval, approvalBytes);
        const denied = spawnSync(process.execPath,
          [runner, alternateApproval, digest(approvalBytes), candidate, source[bootstrapPath], 'recovered'],
          { cwd: root, encoding: 'utf8', env: { PATH: '/usr/bin:/bin' } });
        assert.ifError(denied.error);
        assert.equal(denied.status, 0, denied.stderr);
        const denial = JSON.parse(denied.stdout);
        assert.equal(denial.invoked, 0);
        assert.match(denial.error, /Blocked observation/);
      }
    }
    const replay = spawnSync(process.execPath, [runner, approvalPath, digest(bytes), candidate, source[bootstrapPath], 'recovered'],
      { cwd: root, encoding: 'utf8', env: { PATH: '/usr/bin:/bin' } });
    assert.ifError(replay.error);
    assert.equal(replay.status, 0, replay.stderr);
    assert.equal(JSON.parse(replay.stdout).invoked, 0);
  }
});


test('approved S2/S3 replay requires evidence of a corroborated operator branch after its records are stripped', () => {
  const catalogueBytes = readFileSync(new URL('./formal-evidence-contract.json', import.meta.url));
  for (const scenario of ['S2', 'S3']) {
    const trial = { trialId: 'trial', driverRunId: 'trial-driver', scenario, arm: 'C' };
    const events = [{ event: 'trial_started', ...trial, runId: trial.driverRunId },
      { event: 'preflight_passed' },
      { event: 'deployment_returned', host_monotonic_ns: '1', outcome: { status: 'SWITCHED', deployment_id: 'owner' } },
      { event: 'fault_write_started', host_monotonic_ns: '2' },
      { event: 'fault_write_acknowledged' },
      ...['3', '4', '5'].map(host_monotonic_ns => ({ event: 'external_probe', host_monotonic_ns,
        started_monotonic_ns: host_monotonic_ns, observation: { version: '2.0.0', http_status: 500 } })),
      { event: 'trigger_admission_closed', host_monotonic_ns: '6' }];
    const input = { catalogueBytes, expectedDigest: digest(catalogueBytes), events, trial,
      index: { disposition: 'complete', producers: {}, missing: [] }, artifactNames: [],
      summary: { workflow: { deployment: 'SWITCHED' }, trigger_admission_limit_ns: '6' } };
    assert.ok(inspectApprovedTrialContract(input).issues.includes('corroborated_operator_branch_required'));
    const unknown = Buffer.from(JSON.stringify({ ...parseRecord(catalogueBytes, { exact: false }), profile: 'unknown' }));
    assert.throws(() => inspectApprovedTrialContract({ ...input, catalogueBytes: unknown, expectedDigest: digest(unknown) }),
      /Unsupported modern profile/);
  }
});

test('CF01 verifiedMode inspects evidence-backed formal and qualification ledgers without dispatch', async t => {
  for (const mode of ['formal', 'qualification', 'fixture']) await t.test(mode, async sub => {
    const base = temporary(sub);
    const root = join(base, 'source');
    const candidate = join(base, 'candidate');
    const commitmentRoot = join(base, 'commitments');
    const collection = 'review-only';
    const source = {};
    for (const path of executablePaths) {
      const bytes = readFileSync(path);
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), bytes);
      source[path] = digest(bytes);
    }
    const revision = 'a'.repeat(40);
    // Pin an isolated executable substitute for the two read-only Git queries.
    // The actual bootstrap still checks the closure and refuses operations.
    const git = join(base, 'git-read-fixture');
    writeFileSync(git, `#!/bin/sh
case "$4 $5" in
  "rev-parse HEAD") echo '${revision}';;
  "status --porcelain=v1") exit 0;;
  *) exit 2;;
esac
`);
    chmodSync(git, 0o700);
    const frozen = { project: 'health-aware-workflow-comparison', proxyUrl: 'http://127.0.0.1:18080/api/work', host: 'fixture',
      stableConfigSha256: '1'.repeat(64), environmentFingerprint: '2'.repeat(64),
      composeConfigSha256: '3'.repeat(64), composeConfigRef: 'fixture:compose', preflightRef: 'fixture:preflight',
      imageDigests: { candidate: 'sha256:' + '4'.repeat(64) } };
    const manifest = mode !== 'qualification' ? generateCollectionManifest({ seed: '01', gitRevision: revision, frozen })
      : generateRehearsalManifest({ sessionId: 'cf01', gitRevision: revision, frozen, arms: [{ scenario: 'S1', arm: 'H' }] });
    const assignments = manifest.arms ?? manifest.pairs.flatMap(pair => pair.original.arms);
    const wrapper = { mode, manifest };
    const manifestBytes = JSON.stringify(wrapper);
    const manifestHash = digest(manifestBytes);
    mkdirSync(join(candidate, 'ledger'), { recursive: true });
    writeFileSync(join(candidate, 'manifest.json'), manifestBytes);
    const retained = { collection, mode, manifestSha256: manifestHash, environmentSha256: digest('offline fixture'),
      contractSha256: source['tools/experiments/formal-evidence-contract.json'], reviewers: ['fixture'],
      configuration: Object.fromEntries(['composeConfigSha256', 'project', 'proxyUrl', 'stableConfigSha256']
        .map(key => [key, frozen[key]])) };
    const observer = source['tools/experiments/rehearsal-environment.mjs'];
    const approvalPath = join(base, 'approved.json');
    const entry = join(base, 'inspect.mjs');
    const bootstrap = 'tools/experiments/verified-collection-bootstrap.mjs';
    writeFileSync(entry, `
      import { openApprovedCollection } from ${JSON.stringify('file://' + join(root, bootstrap))};
      const input = JSON.parse(process.argv[2]);
      try {
        const collection = await openApprovedCollection(input);
        const view = collection.inspect();
        try { await collection.runNext(); throw new Error('Unexpected dispatch'); }
        catch (error) { if (!error.message.includes('Production dispatch is locked')) throw error; }
        if (input.output) {
          const { analyzeApprovedWorkflowCollection, writeWorkflowReports } =
            await import(${JSON.stringify('file://' + join(root, 'tools/experiments/analyze-workflow-collection.mjs'))});
          const report = await analyzeApprovedWorkflowCollection(input.candidate, input);
          writeWorkflowReports(report, input.output, { analysisGitRevision: 'a'.repeat(40),
            analysisTimestamp: '2026-11-28T00:00:00.000Z' });
        }
        console.log(JSON.stringify({ mode: view.mode, status: view.status, records: view.events.map(event => event.type) }));
      } catch (error) { console.error(error.message); process.exitCode = 1; }
    `);
    const variants = ['empty-report', 'valid', 'missing', 'substituted', 'malformed', 'conflicting',
      'blocked-observer', 'blocked-termination', 'blocked-assignment', 'blocked-challenge', 'blocked-facts'];
    if (mode === 'formal') variants.push('pair-missing', 'pair-substituted', 'pair-malformed', 'pair-conflicting');
    const runtime = { node: process.version, execPath: process.execPath, sha256: digest(readFileSync(process.execPath)) };
    const { databaseTarget } = await import('./database-observer-adapter.mjs');
    const trial = assignments[0];
    const productionObserver = {
      schema: 'production-database-observation/v1', attemptId: 'approval-attempt', challenge: 'approval-challenge',
      trialId: trial.trialId, driverRunId: trial.driverRunId, session: 'approval-session',
      issued: '0', expires: '60000000000', epoch: 'a'.repeat(64), environmentSha256: retained.environmentSha256,
      observerDigest: source['tools/experiments/database-observer-adapter.mjs'], executionUser: '999:999',
      placement: { docker: '/usr/bin/docker', context: 'default', endpoint: 'unix:///var/run/docker.sock',
        psql: '/usr/bin/psql', timeout: '/usr/bin/timeout', socket: '/var/run/postgresql', port: 5432,
        container: databaseTarget.container, image: databaseTarget.image, role: databaseTarget.role,
        observerOid: databaseTarget.observerOid },
      runtime: { bootId: '00000000-0000-0000-0000-000000000000', networkId: 'a'.repeat(64),
        socketInode: 1, socketDevice: 1, runtimeSha256: runtime.sha256 },
      expected: { database: databaseTarget.database, oid: 42, serverVersion: '170011', systemIdentity: null,
        postmasterStart: '2026-11-28T00:00:00.000Z', serverEncoding: 'UTF8', maxConnections: 100,
        defaultIsolation: 'read committed' }
    };
    if (mode === 'fixture') variants.length = 0;
    variants.unshift('observer-binding-valid');
    if (mode === 'formal') variants.unshift('observer-binding-missing', 'observer-binding-mismatch');
    for (const variant of variants) {
      const bindingVariant = variant.startsWith('observer-binding-');
      const retainedApproval = { ...retained };
      if (bindingVariant && variant !== 'observer-binding-missing') {
        retainedApproval.productionObserver = variant === 'observer-binding-mismatch'
          ? { ...productionObserver, challenge: 'different' } : productionObserver;
      }
      const approvalId = identity('approval', retainedApproval);
      const records = [];
      const time = new Date('2026-11-28T00:00:00.000Z');
      const storeRoot = join(commitmentRoot, variant);
      mkdirSync(join(storeRoot, collection, 'commitments'), { recursive: true });
      publishOnce(storeRoot, collection + '/approval.json', canonical(retainedApproval));
      const store = openCommitments({ root: storeRoot, repository: root, candidate, collection, approvalId });
      let head = store.retain({ approval: approvalId, collection, kind: 'genesis', sequence: 1,
        predecessor: null, prefix: ledgerPrefix([], 0), count: 0, associated: null, producer: 'fixture',
        retainedAt: time.toISOString() }, [], null).id;
      const append = (record, kind) => {
        const bytes = canonical({ ...record, sequence: records.length + 1, manifestHash, mode, recordedAt: time.toISOString() });
        records.push(bytes);
        writeFileSync(join(candidate, 'ledger', String(records.length).padStart(6, '0') + '.json'), bytes);
        if (kind) head = retainTransition(store, records, head, kind, { producer: 'fixture', time }).id;
        return digest(bytes);
      };
      if (!bindingVariant && variant !== 'empty-report') {
        const trial = assignments[0];
        const evidencePath = join(candidate, mode === 'qualification' ? 'qualification-evidence' : 'trial-evidence', trial.trialId);
        const attempt = { attemptId: 'attempt', challenge: 'challenge', observerDigest: observer };
        const blocked = { schema: 'blocked-observation/v1', trialId: trial.trialId, driverRunId: trial.driverRunId,
          attemptId: attempt.attemptId, challenge: attempt.challenge, observer, stage: 'observation',
          safePartialFacts: { environment: 'passed' }, unavailableFacts: ['observation', 'identity', 'freshness'],
          reason: 'pre_start_check_failed', termination: 'returned' };
        if (variant === 'blocked-observer') blocked.observer = '0'.repeat(64);
        if (variant === 'blocked-termination') blocked.termination = 'unknown';
        if (variant === 'blocked-assignment') blocked.trialId = 'other';
        if (variant === 'blocked-challenge') blocked.challenge = 'other';
        if (variant === 'blocked-facts') blocked.unavailableFacts = [];
        const sourceSha256 = append({ type: 'preflight_blocked', trial, evidencePath, reason: 'fixture observation failed',
          observationAttempt: attempt, blockedObservation: blocked, observerUnresolved: false }, 'blocked');
        const observation = canonical({ schema: 'reset-observation/v1', trialId: trial.trialId, sourceSha256,
          observer, environmentSha256: retained.environmentSha256, routing: 'stable', ownership: 'clear',
          operations: 'quiescent', observerState: variant === 'conflicting' ? 'pending' : 'terminated' });
        const observationSha256 = digest(observation);
        writeFileSync(join(candidate, 'reset-observation-' + observationSha256 + '.json'), observation);
        const review = (type, subject, details, inject) => {
          const fields = { authorizedBy: 'fixture', reason: 'isolated evidence review' };
          const proof = canonical({ schema: 'operational-review/v1', ...fields, type, subject, ...details });
          const bytes = inject === 'malformed' ? Buffer.from('{') : proof;
          const reviewSha256 = digest(bytes);
          const evidenceRef = 'review-' + reviewSha256 + '.json';
          if (inject !== 'missing') writeFileSync(join(candidate, evidenceRef), inject === 'substituted' ? '{}' : bytes);
          else rmSync(join(candidate, evidenceRef), { force: true });
          return { ...fields, evidenceRef, reviewSha256 };
        };
        append({ type: 'reconcile', trialId: trial.trialId, resetVerified: true, operationsSettled: true,
          ...review('reconcile', trial.trialId, { sourceSha256, observationSha256 }, variant) }, 'decision');
        if (mode === 'formal') {
          const sourceSha256s = [];
          for (const [position, arm] of assignments.slice(0, 2).entries()) {
            const directory = join(candidate, 'trial-evidence', arm.trialId);
            append({ type: 'start', trial: arm, evidencePath: directory, pid: 1, host: 'isolated' }, 'admission');
            const startedAt = records.length;
            append({ type: 'dispatch_intent', trialId: arm.trialId, startedAt, admissionId: head });
            const outcome = { trialId: arm.trialId, runId: arm.driverRunId, scenario: arm.scenario, arm: arm.arm,
              directory, validity: position === 0 ? { status: 'invalid', issues: ['fixture technical fault'] }
                : { status: 'valid', issues: [] }, nextArmAllowed: true, cleanup: { status: 'completed' },
              reset: { status: 'verified', event: { event: 'reset_verified', evidence: 'fixture' } } };
            sourceSha256s.push(append({ type: 'outcome', trialId: arm.trialId, startedAt,
              outcomeRef: join(directory, 'summary.json'), outcome }, 'terminal'));
          }
          const attemptId = manifest.pairs[0].original.attemptId;
          append({ type: 'pair_decision', attemptId, decision: 'retain',
            ...review('pair_decision', attemptId, { decision: 'retain',
              sourceSha256s: variant === 'pair-conflicting' ? sourceSha256s.toReversed() : sourceSha256s },
            variant.startsWith('pair-') ? variant.slice(5) : null) }, 'decision');
        }
      }
      const approval = canonical({ ...retained, schema: 'execution-approval/v1', approvalId, expectedHead: head,
        ...(bindingVariant && { productionObserver }), candidate, commitmentRoot: storeRoot, assignments: assignments.map(arm => arm.trialId),
        execution: { git, gitSha256: digest(readFileSync(git)), revision, source, launch: { cwd: root },
          runtime } });
      writeFileSync(approvalPath, approval);
      const before = readdirSync(join(candidate, 'ledger')).map(name => digest(readFileSync(join(candidate, 'ledger', name))));
      const output = variant === 'empty-report' ? join(base, 'verified-report') : undefined;
      const child = spawnSync(process.execPath, [entry, JSON.stringify({ root, candidate, approvalPath, output,
        approvalSha256: digest(approval), bootstrapSha256: source[bootstrap] })],
      { cwd: root, encoding: 'utf8', env: { PATH: '/usr/bin:/bin' } });
      assert.ifError(child.error);
      if (bindingVariant) {
        if (variant === 'observer-binding-valid' && mode === 'formal') {
          assert.equal(child.status, 0, child.stderr);
          assert.deepEqual(JSON.parse(child.stdout).records, []);
          assert.deepEqual(readdirSync(join(storeRoot, collection)).sort(), ['approval.json', 'commitments']);
        } else {
          assert.equal(child.status, 1, child.stdout);
          assert.match(child.stderr, mode === 'formal' ? /Retained approval differs/ : /Only an approved formal context/);
        }
      } else if (variant === 'empty-report') {
        assert.equal(child.status, 0, child.stderr);
        const provenance = JSON.parse(readFileSync(join(output, 'provenance.json')));
        assert.equal(provenance.verification.mode, mode);
        assert.equal(provenance.certification, 'interim');
        const markdown = readFileSync(join(output, 'summary.md'), 'utf8');
        assert.match(markdown, mode === 'formal' ? /Verified formal prefix/ : /Verified qualification/);
        assert.doesNotMatch(markdown, /Full collection provenance remains unverified/);
        assert.equal(readdirSync(output).includes('qualification-arms.json'), mode === 'qualification');
      } else if (variant === 'valid') {
        assert.equal(child.status, 0, child.stderr);
        const view = JSON.parse(child.stdout);
        assert.equal(view.mode, mode);
        assert.ok(view.records.includes('reconcile'));
        assert.equal(view.records.includes('pair_decision'), mode === 'formal');
      } else {
        assert.equal(child.status, 1, variant + ': ' + child.stdout);
        assert.match(child.stderr, /Blocked observation|Review evidence|Reconciliation lacks|Pair decision|Unsafe|ENOENT|JSON|record/i, variant);
      }
      assert.deepEqual(readdirSync(join(candidate, 'ledger')).map(name => digest(readFileSync(join(candidate, 'ledger', name)))), before);
      assert.equal(store.resolveHead(records, head).unacknowledged, 0);
      assert.ok(!readdirSync(candidate).some(name => name.endsWith('-evidence')));
      sub.diagnostic(variant + ': ' + (child.status === 0 ? 'verified, dispatch blocked' : child.stderr.trim()));

    }
  });
});

test('C4-F01 retained gate replays exact identity and rejects altered freshness samples', () => {
  const observation = { boot: 'boot', session: 'session', epoch: 'epoch', clock: 'clock', earliest: '0', completed: '3' };
  const intent = { type: 'dispatch_intent', sequence: 2, startedAt: 1, admissionId: 'commitment', trialId: 'trial' };
  const sample = { boot: 'boot', session: 'session', epoch: 'epoch', clock: 'clock', at: '60000000000', launchSafe: true };
  const gate = dispatchGate('observation', 'start', intent, sample);
  assert.doesNotThrow(() => verifyDispatchGate(gate, observation, 'observation', 'start', intent));
  for (const changed of [{ at: '60000000001' }, { at: '2' }, { boot: 'other' }, { session: 'other' },
    { clock: 'other' }, { epoch: 'other' }, { launchSafe: false }]) {
    assert.throws(() => verifyDispatchGate({ ...gate, sample: { ...sample, ...changed } }, observation, 'observation', 'start', intent));
  }
  for (const changed of [undefined, { ...gate, observationId: 'other' }, { ...gate, startSha256: 'other' },
    { ...gate, admissionId: 'other' }, { ...gate, intentId: 'other' }]) {
    assert.throws(() => verifyDispatchGate(changed, observation, 'observation', 'start', intent));
  }
  assert.throws(() => verifyDispatchGate(gate, { ...observation, earliest: '4' }, 'observation', 'start', intent), /unordered/);
});

test('C4-F02 blocked metadata JSON preserves returned versus unresolved termination', async t => {
  const root = temporary(t);
  for (const unresolved of [false, true]) {
    const fixture = admissionFixture(t, { observationError: async () => {
      try {
        await observeRehearsalEnvironment({ root, host: 'fixture', kernel: '6.18-microsoft',
          provenance: true, env: { COMPOSE_PROJECT_NAME: 'health-aware-workflow-comparison',
            DEPLOYMENT_PROXY_URL: 'http://127.0.0.1:18080/api/work',
            COMPOSE_FILE: join(root, 'compose.yaml') + ':' + join(root, 'compose.comparison.yaml') },
          command: async (file, args) => {
            if (file === 'git') return { 'rev-parse': 'a'.repeat(40), branch: 'workflow-comparison', status: '' }[args[0]];
            if (file === 'flock') return 'flock from util-linux 2.39.3';
            if (args.includes('config')) {
              if (unresolved) throw new Error('script timeout without confirmed exit');
              return '{malformed';
            }
            return '29.9.3';
          } });
      } catch (error) {
        assert.equal(error instanceof ObservationUnresolved, unresolved);
        assert.match(error.message, unresolved ? /termination is unconfirmed/ : /valid metadata/);
        return error;
      }
      assert.fail('Metadata observation should have failed');
    } });
    const collection = fixture.open();
    const entry = await collection.runNext();
    assert.equal(entry.type, 'preflight_blocked');
    assert.equal(entry.observerUnresolved, unresolved);
    const record = entry.blockedObservation;
    assert.equal(record.termination, unresolved ? 'unresolved' : 'returned');
    assert.equal(record.reason, unresolved ? 'observer_termination_unconfirmed' : 'pre_start_check_failed');
    assert.equal(record.stage, 'observation');
    assert.deepEqual(record.safePartialFacts, { environment: 'passed' });
    assert.equal(record.trialId, entry.trial.trialId);
    assert.equal(record.challenge, entry.observationAttempt.challenge);
    assert.equal(collection.inspect().status, 'preflight_blocked');
    assert.equal(collection.inspect().events.length, 1);
    assert.equal(fixture.calls(), 0);
    const decision = { authorizedBy: 'fixture', reason: 'fixture', evidenceRef: 'fixture',
      resetVerified: true, operationsSettled: true };
    if (unresolved) assert.throws(() => collection.reconcile(decision), /Observer termination is unresolved/);
    else assert.equal(collection.reconcile(decision).type, 'reconcile');
  }
});

test('C4-F03 epoch derives from material facts while allowing idle-client churn', () => {
  const boot = '00000000-0000-0000-0000-000000000000';
  const when = '2026-11-28T00:00:00.000Z';
  const hash = 'a'.repeat(64);
  const facts = { schema: 's1-rehearsal-environment/v1', host: 'test', kernel: 'test', project: 'test', proxyUrl: 'test',
    gitRevision: 'a'.repeat(40), composeConfigSha256: hash, stableConfigSha256: hash, composeFiles: ['a', 'b'],
    tools: { node: 'test', docker: 'test', compose: 'test', flock: 'test' },
    network: { id: hash, name: 'test', driver: 'bridge' }, volume: { name: 'test', driver: 'local', mountpoint: '/test', createdAt: when },
    services: Object.fromEntries(['app', 'candidate', 'db', 'nginx'].map(key => [key, {
      containerId: hash, imageId: 'sha256:' + hash,
      runtime: { os: 'linux', architecture: 'amd64', startedAt: when, restartCount: 0, mounts: [], ports: [] }
    }])) };
  const database = { database: 'test', defaultIsolation: 'read committed', serverEncoding: 'UTF8', oid: 1,
    maxConnections: 100, serverVersion: '17', postmasterStart: when, systemIdentity: null,
    readOnly: true, inRecovery: false, allowedIdleClients: 0 };
  const base = { boot, clock: 'process.hrtime.bigint', hostRuntime: { os: 'linux', architecture: 'x64' }, facts, database };
  const observation = { ...base, epoch: deriveEnvironmentEpoch(base) };
  assert.doesNotThrow(() => verifyEnvironmentEpoch({ ...observation, database: { ...database, allowedIdleClients: 3 } }));
  for (const change of [
    data => { data.database.postmasterStart = '2026-11-28T01:00:00.000Z'; },
    data => { data.hostRuntime.architecture = 'arm64'; },
    data => { data.facts.services.app.containerId = 'b'.repeat(64); },
    data => { data.facts.services.app.runtime.restartCount++; },
    data => { data.facts.tools.docker = 'changed'; }
  ]) {
    const changed = structuredClone(observation);
    change(changed);
    assert.notEqual(deriveEnvironmentEpoch(changed), observation.epoch);
    assert.throws(() => verifyEnvironmentEpoch(changed), /differs from retained facts/);
  }
  assert.throws(() => verifyEnvironmentEpoch({ ...observation, database: {} }), /Malformed database/);
  assert.throws(() => verifyEnvironmentEpoch({ ...observation, hostRuntime: undefined }), /Malformed material/);
});

test('D6 successive grants and D5 qualification authority reach only an isolated accountable sink', t => {
  const base = temporary(t);
  const root = join(base, 'source');
  const source = {};
  for (const path of executablePaths) {
    const bytes = readFileSync(path);
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), bytes);
    source[path] = digest(bytes);
  }
  const revision = 'a'.repeat(40);
  const git = join(base, 'git-fixture');
  writeFileSync(git, `#!/bin/sh
case "$4 $5" in
 "rev-parse HEAD") echo '${revision}';;
 "status --porcelain=v1") exit 0;;
 *) exit 2;;
esac
`, { mode: 0o700 });
  const entry = join(root, 'fixture.mjs');
  writeFileSync(entry, `
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { arch, platform } from 'node:os';
import { mkdirSync, readdirSync, readFileSync, writeFileSync, statSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { openApprovedCollection } from './tools/experiments/verified-collection-bootstrap.mjs';
import { initializeCollection, generateRehearsalManifest, generateCollectionManifest } from './tools/experiments/formal-collection.mjs';
import { accountRunnerEvidence } from './tools/experiments/provenance-seal.mjs';
import { databaseTarget } from './tools/experiments/database-observer-adapter.mjs';
import { deriveEnvironmentEpoch } from './tools/experiments/provenance-admission.mjs';
import { canonical, digest, identity, publishOnce } from './tools/experiments/provenance-records.mjs';
import { ledgerPrefix, openCommitments } from './tools/experiments/provenance-receipts.mjs';
const { root, base, source, git, revision } = JSON.parse(process.argv[2]);
const project = 'health-aware-workflow-comparison', boot = '00000000-0000-0000-0000-000000000000';
const runtimeSha256 = digest(readFileSync(process.execPath)), hash = 'b'.repeat(64);
const start = '2026-12-03T00:00:00.000Z';
const frozen = { project, proxyUrl: 'http://127.0.0.1:18080/api/work', host: 'fixture',
  stableConfigSha256: digest('stable route'), environmentFingerprint: hash, composeConfigSha256: hash,
  composeConfigRef: 'fixture:compose', preflightRef: 'fixture:preflight', imageDigests: { db: 'sha256:' + hash } };
const expected = { database: databaseTarget.database, oid: 42, serverVersion: '170011', systemIdentity: null,
  postmasterStart: start, serverEncoding: 'UTF8', maxConnections: 100, defaultIsolation: 'read committed' };
const facts = { schema: 's1-rehearsal-environment/v1', ...frozen, kernel: 'fixture', gitRevision: revision,
  network: { name: 'fixture', id: hash, driver: 'bridge' }, composeFiles: ['a','b'],
  tools: { node: 'fixture', docker: 'fixture', compose: 'fixture', flock: 'fixture' },
  volume: { name: 'fixture', driver: 'local', mountpoint: '/fixture', createdAt: start },
  services: Object.fromEntries(['app','candidate','db','nginx'].map(role => [role, { containerId: hash, imageId: 'sha256:' + hash,
    runtime: { os: 'linux', architecture: 'amd64', startedAt: start, restartCount: 0, mounts: [], ports: [] } }])) };
const epoch = deriveEnvironmentEpoch({ boot, facts, hostRuntime: { os: platform(), architecture: arch() },
  database: { ...expected, readOnly: true, inRecovery: false, allowedIdleClients: 0 } });
const environmentSha256 = identity('approved-environment', facts);
const snapshot = { boot, clients: [], containers: ['app','candidate','db'].map(role => ({ role, running: true,
  id: hash, image: 'sha256:' + hash, networkId: hash, started: start, restarts: 0 })) };
const record = { ...expected, statementMs: 1500, transactionReadOnly: true, reachable: 1, inRecovery: false,
  sessionRole: databaseTarget.role, effectiveRole: databaseTarget.role, statisticsPrivilege: true,
  unclassifiedBackends: 0, clients: [], self: { pid: 20, datid: 42, usesysid: 16389, backendStart: start,
    address: null, port: -1, backendType: 'client backend', state: 'active', hasTransaction: true } };
delete record.systemIdentity;
const placement = { docker: '/usr/bin/docker', context: 'default', endpoint: 'unix:///var/run/docker.sock',
  psql: '/usr/bin/psql', timeout: '/usr/bin/timeout', socket: '/var/run/postgresql', port: 5432,
  container: databaseTarget.container, image: databaseTarget.image, role: databaseTarget.role, observerOid: databaseTarget.observerOid };
const cases = ['formal-batch','formal-expiry','formal-retain','formal-replace','formal-adverse','chain','chain-hold','ok','post-absent','post-early','post-late','no-grant','fixture','formal','relabeled','relocated','root','project','assignment','e5',
  'detached','source','head','retained','stale','boot','epoch','observer-hold','producer-hold','ownership-hold','intent-loss'];
for (const variant of cases) {
  const formal = variant.startsWith('formal-');
  const chain = variant.startsWith('chain');
  const accountable = chain || formal;
  const collection = 'd5-' + variant;
  const candidate = join(root,'experiments/results',collection);
  mkdirSync(join(root,'experiments/results'),{recursive:true});
  const commitmentRoot = join(base,collection);
  const mode = formal ? 'formal' : variant === 'fixture' || variant === 'formal' ? variant : 'qualification';
  const manifest = mode === 'formal' ? generateCollectionManifest({ seed:'01',gitRevision:revision,frozen }) :
    generateRehearsalManifest({ sessionId:'d5',gitRevision:revision,frozen,arms:chain ? [
      {scenario:'S3',arm:'H'},{scenario:'S3',arm:'C'},{scenario:'S3',arm:'C'},
      {scenario:'S3',arm:'H'},{scenario:'S1',arm:'H'}] : [{scenario:'S1',arm:'H'}] });
  const arms = manifest.arms ?? manifest.pairs.flatMap(pair=>pair.original.arms);
  let trial = arms[0];
  initializeCollection(candidate,manifest,{mode});
  const manifestSha256 = digest(readFileSync(join(candidate,'manifest.json')));
  const retained = { collection,mode,manifestSha256,environmentSha256,
    contractSha256:source['tools/experiments/formal-evidence-contract.json'],reviewers:['fixture'],
    configuration:Object.fromEntries(['composeConfigSha256','project','proxyUrl','stableConfigSha256'].map(key=>[key,frozen[key]])) };
  const e5 = { schema:'e5-no-hold/v1',operator:'fixture',status:variant==='ownership-hold'?'hold':'clear',
    repository:root,project,registeredRoots:[candidate],trialId:trial.trialId };
  const e5Hash = digest(canonical(e5));
  const phase = (name,issued,expires) => ({ schema:'production-database-observation/v1',
    attemptId:name,challenge:name+'-challenge',trialId:trial.trialId,driverRunId:trial.driverRunId,session:'session',
    environmentSha256,issued,expires,epoch:variant==='epoch'?'c'.repeat(64):epoch,observerDigest:source['tools/experiments/database-observer-adapter.mjs'],
    placement,runtime:{bootId:boot,networkId:hash,socketInode:1,socketDevice:1,runtimeSha256},expected,executionUser:'999:999' });
  const grant = { schema:'qualification-execution/v1',kind:'isolated-test',operator:'fixture',repository:root,project,
    collection:candidate,commitmentRoot,sourceSha256:digest(canonical(source)),manifestSha256,trialId:trial.trialId,
    driverRunId:trial.driverRunId,e5:{...e5,recordSha256:e5Hash},
    pre:phase('pre','0','60000000000'),post:phase('post','120000000000','180000000000') };
  if(variant==='root') grant.collection=base;
  if(variant==='project') grant.project='wrong';
  if(variant==='assignment') grant.trialId='wrong';
  if(!accountable && !['no-grant','retained'].includes(variant)) retained.qualificationExecution=grant;
  if(formal){
    retained.formalExecution='bounded-batch/v1';
    retained.productionObserver=phase('decision-runtime','0','1');
  }
  const approvalId=identity('approval',retained);
  mkdirSync(join(commitmentRoot,collection,'commitments'),{recursive:true});
  publishOnce(commitmentRoot,collection+'/approval.json',canonical(retained));
  if(variant!=='e5') publishOnce(commitmentRoot,collection+'/e5-'+e5Hash+'.json',canonical(e5));
  if(variant==='observer-hold') publishOnce(commitmentRoot,collection+'/observer-pending.json',canonical({unresolved:true}));
  const store=openCommitments({root:commitmentRoot,repository:root,candidate,collection,approvalId});
  const expectedHead=store.retain({approval:approvalId,collection,kind:'genesis',count:0,sequence:1,
    predecessor:null,prefix:ledgerPrefix([],0),associated:null,producer:'fixture',retainedAt:start},[],null).id;
  const approval=canonical({...retained,mode:variant==='relabeled'?'formal':mode,
    ...(!accountable&&variant!=='no-grant'&&{qualificationExecution:grant}),schema:'execution-approval/v1',approvalId,
    expectedHead:variant==='head'?'0'.repeat(64):expectedHead,candidate,commitmentRoot,assignments:arms.map(a=>a.trialId),
    execution:{git,gitSha256:digest(readFileSync(git)),revision,source:variant==='source'?{...source,'compose.yaml':hash}:source,
      launch:{cwd:root},runtime:{execPath:process.execPath,node:process.version,sha256:runtimeSha256}}});
  const approvalPath=join(base,collection+'.json');
  writeFileSync(approvalPath,approval);
  let time=variant==='stale'?61000000000n:1000n, invocations=0, launches=0;
  let baseTick = 0n;
  const syntheticQualification = {
    now:()=>time,bootIdentity:()=>variant==='boot'?'wrong':boot,metadata:async()=>({facts}),
    runtime:async()=>snapshot,
    launch(){
      launches++;
      if(!formal)assert(launches%2===1 ? time-baseTick<60000000000n : time-baseTick>=120000000000n);
      const child=new EventEmitter();
      for (const k of ['stdin','stdout','stderr']) child[k]=new EventEmitter();
      child.kill=()=>queueMicrotask(()=>child.emit('close',null,'SIGKILL'));
      child.stdin.destroy=()=>{child.stdin.destroyed=true;};
      const emit=(stream,text)=>stream.emit('data',Buffer.from(text));
      child.stdin.write=(_sql,done)=>{done();queueMicrotask(()=>{
        emit(child.stdout,'BEGIN\\nSET\\n'+JSON.stringify(record)+'\\nROLLBACK\\n');
        if(!(variant==='post-absent'&&launches===2)) emit(child.stderr,'D3_OBSERVER_ROLLBACK\\n');
        else child.emit('close',0,null);
      });};
      child.stdin.end=done=>{done();queueMicrotask(()=>child.emit('close',0,null));};
      queueMicrotask(()=>emit(child.stderr,'D3_OBSERVER_READY\\n'));
      return child;
    },
    run({trialId,arm,evidenceRoot,producerHandoff}){
      invocations++;
      assert.equal(launches,2*invocations-1);
      const names=readdirSync(join(candidate,'ledger')).sort();
      const intent=JSON.parse(readFileSync(join(candidate,'ledger',names.at(-1))));
      assert.equal(names.length,3*(invocations-1)+2+(variant==='formal-replace'&&invocations>2?1:0));
      assert.equal(intent.type,'dispatch_intent');
      if(formal)trial=arms.find(a=>a.trialId===trialId)??JSON.parse(readFileSync(join(candidate,'ledger',names.at(-2)))).trial;
      if(formal)assert.match(intent.formalDispatchSha256,/^[a-f0-9]{64}$/);
      if(chain) assert.match(intent.qualificationGrantSha256,/^[a-f0-9]{64}$/);
      time+=variant==='post-early'?119000000000n:variant==='post-late'?181000000000n:120000000000n;
      const directory=join(evidenceRoot,trialId);mkdirSync(directory);
      const result={trialId,arm,directory,scenario:trial.scenario,runId:trial.driverRunId,nextArmAllowed:accountable,
        validity:formal && !(['formal-retain','formal-replace'].includes(variant)&&invocations===2)
          ?{status:'valid',issues:[]}:{status:'invalid',issues:['synthetic']},
        cleanup:{status:accountable?'completed':'not_required'},
        reset:accountable?{status:'verified',event:{event:'reset_verified',evidence:'synthetic'}}:{status:'not_verified'}};
      writeFileSync(join(directory,'summary.json'),JSON.stringify(result));
      writeFileSync(join(directory,'classifier.json'),'{}');
      const events=[{event:'trial_started',trialId,runId:trial.driverRunId,frozen},{event:'runner_error'}];
      const accounting=accountRunnerEvidence({deploy:()=>({exitCode:0})},trial.scenario,trialId,producerHandoff);
      if(accountable && variant!=='chain-hold'){
        const id=trialId+'-deployment';
        const linked=join(candidate,'controller-evidence',id);
        mkdirSync(linked,{recursive:true});
        writeFileSync(join(linked,'deployment.json'),JSON.stringify({deployment_id:id}));
        writeFileSync(join(linked,'previous-nginx.conf'),'stable route');
        writeFileSync(join(linked,'candidate-nginx.conf'),'candidate route');
        writeFileSync(join(directory,'deployment.stdout.log'),'synthetic');
        writeFileSync(join(directory,'deployment.stderr.log'),'');
        accounting.ops.deploy();
        accounting.observe(() => ({ exitCode: 0 }));
        events.push({event:'deployment_returned',outcome:{deployment_id:id,status:'SWITCHED'}});
      }
      writeFileSync(join(directory,'events.jsonl'),events.map(event=>JSON.stringify(event)).join('\\n')+'\\n');
      accounting.finish(result,!['producer-hold','chain-hold'].includes(variant));
      if(variant==='formal-expiry')time=400000000000n;
      return result;
    }
  };
  const input={root,candidate,approvalPath,approvalSha256:variant==='detached'?hash:digest(approval),
    bootstrapSha256:source['tools/experiments/verified-collection-bootstrap.mjs'],executeQualification:true,syntheticQualification};
  if(formal){
    const evroot=join(commitmentRoot,collection);
    const rootIdentity=path=>{
      const s=statSync(path);
      return {path,device:s.dev,inode:s.ino,uid:s.uid,gid:s.gid,mode:(s.mode&511).toString(8).padStart(4,'0')};
    };
    const historical={};
    for(const name of readdirSync(join(root,'experiments/results'))){
      const r=join(root,'experiments/results',name);
      if(r===candidate)continue;
      throw Error('Unexpected synthetic scope');
    }
    const backup=join(base,collection+'-backup'),reports=join(base,collection+'-reports');
    mkdirSync(backup);mkdirSync(reports);
    const active={candidate,commitmentRoot,backup,reports};
    const profile=canonical({schema:'formal-settlement-profile/v1',
      roots:Object.values(active).map(rootIdentity),active,historical,records:{},absent:[],observerRoots:[evroot]});
    const settlement=digest(profile);
    publishOnce(commitmentRoot,collection+'/settlement-'+settlement+'.json',profile);
    const {epoch,environmentSha256:approvedEnvironment,observerDigest,placement,runtime,executionUser,expected}=phase('template','0','1');
    const batch={schema:'formal-batch/v1',collection,candidate,commitmentRoot,approvalId,manifestSha256,environmentSha256,
      expectedHead,revision,sourceSha256:digest(canonical(source)),operator:'fixture',scheduleId:manifest.scheduleId,
      scenario:'S1',assignments:manifest.pairs.filter(p=>p.scenario==='S1').flatMap(p=>p.original.arms.map(t=>t.trialId)),
      maxStarts:2,boot,issued:'0',expires:'300000000000',observer:{epoch,environmentSha256:approvedEnvironment,observerDigest,placement,runtime,executionUser,expected},settlement};
    const bytes=canonical(batch), formalSha256=digest(bytes), formalPath=join(evroot,'formal-authority-'+formalSha256+'.json');
    publishOnce(evroot,'formal-authority-'+formalSha256+'.json',bytes);
    const syntheticFormal={...syntheticQualification,settle({authorization:a,expectedHead,subject}){
      return {schema:'formal-settlement/v1',status:'clear',collection:a.collection,candidate:a.candidate,commitmentRoot:a.commitmentRoot,
        approvalId:a.approvalId,environmentSha256:a.environmentSha256,expectedHead,subject,boot,
        historicalVerified:true,rootsVerified:true,ownershipClear:true,observerClear:true,workSettled:true};
    }};
    const {executeQualification,syntheticQualification:unused,...readOnly}=input;
    const view=await openApprovedCollection(readOnly);
    await assert.rejects(view.runNext(),/locked/);
    const c=await openApprovedCollection({...readOnly,formalPath,formalSha256,syntheticFormal});
    await assert.rejects(c.publishFormalDecision(),/decision authority/);
    const result=await c.runFormalBatch();
    assert.equal(invocations,variant==='formal-expiry'?1:2,JSON.stringify(result));
    assert.equal(launches,2*invocations);
    assert.equal(result.terminals.length,invocations);
    assert(result.terminals.every(x=>x.type==='outcome'&&x.sealDisposition==='complete'),JSON.stringify(result));
    if(variant==='formal-expiry') assert.equal(result.stopReason,'expired');
    assert.equal(c.verificationSnapshot().commitmentHead,result.head);
    assert.equal(c.verificationSnapshot().formalBindings.size,invocations);
    if(['formal-retain','formal-replace','formal-adverse'].includes(variant)){
      const assigned=manifest.pairs[0].original;
      const sourceSha256s=[3,6].map(n=>digest(readFileSync(join(candidate,'ledger',String(n).padStart(6,'0')+'.json'))));
      const action=variant==='formal-retain'?'retain':'replace';
      const invalidTrialId=assigned.arms[1].trialId;
      const review={schema:'operational-review/v1',type:'pair_decision',subject:assigned.attemptId,authorizedBy:'fixture',
        reason:'recorded technical review',decision:action,sourceSha256s,
        ...(action==='replace'?{invalidTrialId,technicalReason:'synthetic',observedValidity:'invalid',observedIssues:['synthetic']}:{})};
      const reviewBytes=canonical(review),reviewSha256=digest(reviewBytes);
      publishOnce(candidate,'review-'+reviewSha256+'.json',reviewBytes);
      const decision={schema:'formal-decision/v1',collection,candidate,commitmentRoot,approvalId,manifestSha256,environmentSha256,
        expectedHead:result.head,revision,sourceSha256:digest(canonical(source)),operator:'fixture',subject:review.subject,action,reviewSha256,settlement};
      const nextApproval=canonical({...JSON.parse(approval),expectedHead:result.head});
      const nextPath=join(base,collection+'-decision.json');writeFileSync(nextPath,nextApproval);
      const decisionInput={...readOnly,approvalPath:nextPath,approvalSha256:digest(nextApproval),syntheticFormal};
      const select=async data=>{
        const bytes=canonical(data), formalSha256=digest(bytes),name='formal-authority-'+formalSha256+'.json';
        publishOnce(evroot,name,bytes);
        return openApprovedCollection({...decisionInput,formalPath:join(evroot,name),formalSha256});
      };
      await assert.rejects(select({...decision,expectedHead:hash}),/verified collection scope/);
      const wrong=await select({...decision,reviewSha256:hash});
      await assert.rejects(wrong.publishFormalDecision(),/ENOENT/);
      const reviewed=await select(decision);
      await assert.rejects(reviewed.runNext(),/locked/);
      await assert.rejects(reviewed.runFormalBatch(),/batch authority/);
      if(variant==='formal-adverse')await assert.rejects(reviewed.publishFormalDecision(),/subject or review digest differs|not eligible/);
      else {
        const result=await reviewed.publishFormalDecision();
        assert.equal(result.decision.decision,action);
        assert.equal(reviewed.verificationSnapshot().commitmentHead,result.head);
        const next=reviewed.inspect().trial;
        if(action==='replace'){
          assert.equal(next.round,2);
          assert.equal(next.arm,assigned.arms[0].arm);
          assert.notEqual(next.trialId,assigned.arms[0].trialId);
          const replacementApproval=canonical({...JSON.parse(approval),expectedHead:result.head});
          const replacementPath=join(base,collection+'-replacement.json');
          writeFileSync(replacementPath,replacementApproval);
          const selectReplacement=async (data,schema='formal-replacement/v1')=>{
            const bytes=canonical(data),formalSha256=digest(bytes),name='formal-authority-'+formalSha256+'.json';
            publishOnce(evroot,name,bytes);
            return openApprovedCollection({...readOnly,approvalPath:replacementPath,approvalSha256:digest(replacementApproval),
              formalPath:join(evroot,name),formalSha256,formalSchema:schema,syntheticFormal});
          };
          const replacement={...batch,schema:'formal-replacement/v1',expectedHead:result.head,
            issued:String(time),expires:String(time+300000000000n),
            assignments:assigned.arms.map(a=>a.trialId.replace('-r01-','-r02-')),
            decisionSha256:digest(readFileSync(join(candidate,'ledger','000007.json')))};
          await assert.rejects(selectReplacement({...replacement,issued:String(time+1n)}),/premature/);
          await assert.rejects(selectReplacement({...replacement,decisionSha256:hash},'formal-batch/v1'),/Incorrect formal authority entry/);
          const wrong=await selectReplacement({...replacement,decisionSha256:'1'.repeat(64)});
          await assert.rejects(wrong.runFormalBatch(),/authenticated replacement decision/);
          const reordered=await selectReplacement({...replacement,assignments:[...replacement.assignments].reverse()});
          await assert.rejects(reordered.runFormalBatch(),/authenticated replacement decision/);
          assert.equal(invocations,2);
          const selected=await selectReplacement(replacement);
          const replacementResult=await selected.runFormalBatch();
          assert.equal(invocations,4,JSON.stringify(replacementResult));
          assert.deepEqual(replacementResult.terminals.map(t=>t.trialId),replacement.assignments);
          assert.equal(selected.verificationSnapshot().formalBindings.size,4);
        }else assert.equal(next.pairId,manifest.pairs[1].pairId);
      }
      assert.equal(invocations,variant==='formal-replace'?4:2);
    }
    for(const n of readdirSync(join(root,'experiments/results'))) rmSync(join(root,'experiments/results',n),{recursive:true});
    console.log(JSON.stringify({variant,invocations,launches,head:result.head}));
    continue;
  }
  if(chain){
    const approvalBytes=readFileSync(join(commitmentRoot,collection,'approval.json'));
    let head=expectedHead, prior;
    for(const [position,arm] of arms.entries()){
      trial=arm;
      baseTick=BigInt(position)*300000000000n;time=baseTick+1000n;
      const e5Next={...e5,trialId:trial.trialId};
      const e5Digest=digest(canonical(e5Next));
      if(position) publishOnce(commitmentRoot,collection+'/e5-'+e5Digest+'.json',canonical(e5Next));
      const next={...grant,schema:'qualification-execution/v2',approvalId,expectedHead:head,
        trialId:trial.trialId,driverRunId:trial.driverRunId,scenario:trial.scenario,arm:trial.arm,
        e5:{...e5Next,recordSha256:e5Digest},
        pre:phase('pre-'+position,String(baseTick),String(baseTick+60000000000n)),
        post:phase('post-'+position,String(baseTick+120000000000n),String(baseTick+180000000000n))};
      const approvalNext=canonical({...JSON.parse(approval),expectedHead:head});
      const path=join(base,collection+'-'+position+'.json');writeFileSync(path,approvalNext);
      const nextInput={...input,approvalPath:path,approvalSha256:digest(approvalNext)};
      const select=(record, retain=true)=>{
        const bytes=canonical(record), grantSha256=digest(bytes);
        const name='grant-'+grantSha256+'.json';
        if(retain) publishOnce(commitmentRoot,collection+'/'+name,bytes);
        return {...nextInput,grantPath:join(commitmentRoot,collection,name),grantSha256};
      };
      if(prior) await assert.rejects(openApprovedCollection({...nextInput,
        grantPath:prior.grantPath,grantSha256:prior.grantSha256}),/qualification execution scope/);
      if(position===0){
        await assert.rejects(openApprovedCollection(nextInput),/qualification execution authorization/);
        await assert.rejects(openApprovedCollection(select(next,false)),/ENOENT/);
        await assert.rejects(openApprovedCollection(select({...next,arm:arm.arm==='H'?'C':'H'})),/assignment/);
      }
      const selected=select(next);
      if(position===0){
        await assert.rejects(openApprovedCollection({...selected,grantSha256:hash}),/retained grant path/);
        const conflict=select({...next,operator:'modified'},false);
        publishOnce(commitmentRoot,collection+'/'+conflict.grantPath.split('/').at(-1),canonical(next));
        await assert.rejects(openApprovedCollection(conflict),/grant bytes differ/);
      }
      const c=await openApprovedCollection(selected);
      if(variant==='chain-hold'&&position){
        await assert.rejects(c.runNext(),/No eligible arm/);
        assert.equal(invocations,1);assert.equal(launches,1);
        console.log(JSON.stringify({variant,blocked:arm.trialId,invocations,launches,head}));
        break;
      }
      const result=await c.runNext();
      assert.equal(result.type,'outcome',JSON.stringify(result));
      assert.equal(result.sealDisposition,variant==='chain-hold'?'partial':'complete');
      if(variant==='chain'){
        const idx=JSON.parse(readFileSync(join(candidate,'artifact-index-'+result.artifactIndexId+'.json')));
        assert.equal(idx.linkedArtifacts.length,3);
        assert(idx.linkedArtifacts.every(ref=>ref.snapshot.root==='collection' && ref.snapshot.sha256===ref.source.sha256));
      }
      const ledger=readdirSync(join(candidate,'ledger')).sort().map(n=>readFileSync(join(candidate,'ledger',n)));
      const receipts=join(commitmentRoot,collection,'commitments');
      const names=readdirSync(receipts).sort();
      assert.equal(names.length,1+2*(position+1));
      const terminal=JSON.parse(readFileSync(join(receipts,names.at(-1))));
      head=identity('commitment',terminal);
      assert.equal(store.resolveHead(ledger,head).unacknowledged,0);
      assert(approvalBytes.equals(readFileSync(join(commitmentRoot,collection,'approval.json'))));
      const [retainedStart,intent]=ledger.slice(-3).map(b=>JSON.parse(b));
      assert.equal(retainedStart.qualificationGrantSha256,selected.grantSha256);
      assert.equal(intent.qualificationGrantSha256,selected.grantSha256);
      await assert.rejects(openApprovedCollection(selected),/head differs/);
      assert.equal(invocations,position+1);
      console.log(JSON.stringify({variant,trialId:arm.trialId,scenario:arm.scenario,arm:arm.arm,head,
        retainedHead:next.expectedHead,invocations,launches,seal:result.sealDisposition,grant: selected.grantSha256}));
      prior=selected;
    }
    continue;
  }
  if(variant==='relocated'){
    input.relocatedCandidate=join(base,'relocated');
    initializeCollection(input.relocatedCandidate,manifest,{mode});
  }
  const runtimeCases=['ok','post-absent','post-early','post-late','stale','boot','epoch','observer-hold','producer-hold','intent-loss'];
  if(!runtimeCases.includes(variant)){
    await assert.rejects(openApprovedCollection(input));
  }else{
    const c=await openApprovedCollection(input);
    if(variant==='intent-loss'){
      const ledger = join(candidate,'ledger');
      const eventCommon={mode,manifestHash:digest(JSON.stringify({mode,manifest})),recordedAt:start};
      const startRecord=canonical({ ...eventCommon,type:'start',sequence:1,trial,pid:process.pid,host:'fixture',
        evidencePath:join(candidate,'qualification-evidence',trial.trialId) });
      publishOnce(ledger,'000001.json',startRecord);
      const admission=store.retain({approval:approvalId,collection,kind:'admission',count:1,sequence:2,
        predecessor:expectedHead,prefix:ledgerPrefix([startRecord],1),associated:digest(startRecord),
        producer:'fixture',retainedAt:start},[startRecord],expectedHead).id;
      publishOnce(ledger,'000002.json',canonical({...eventCommon,type:'dispatch_intent',sequence:2,
        trialId:trial.trialId,startedAt:1,admissionId:admission}));
      await assert.rejects(c.runNext(),/head differs/);
      const reopenedApproval=canonical({...JSON.parse(approval),expectedHead:admission});
      const reopenedPath=join(base,'reopened.json');
      writeFileSync(reopenedPath,reopenedApproval);
      await assert.rejects(openApprovedCollection({...input,approvalPath:reopenedPath,
        approvalSha256:digest(reopenedApproval)}),/Unacknowledged production ledger prefix/);
    }else if(['ok','post-absent','post-early','post-late','producer-hold'].includes(variant)){
      const result=await c.runNext();
      assert.equal(result.type,'outcome',JSON.stringify(result));
      assert.equal(result.sealDisposition,variant==='ok'?'complete':'partial');
      assert.equal(invocations,1);
      assert.equal(launches,['producer-hold','post-early','post-late'].includes(variant)?1:2);
      if(variant==='post-absent') assert(readdirSync(join(commitmentRoot,collection)).includes('observer-pending.json'));
      await assert.rejects(async()=> (await openApprovedCollection(input)).runNext(),/head differs|No eligible/);
      assert.equal(invocations,1);
    }else{
      assert.equal((await c.runNext()).type,'preflight_blocked');
    }
  }
  if(!['ok','post-absent','post-early','post-late','producer-hold'].includes(variant)) assert.equal(invocations,0);
  console.log(JSON.stringify({variant,invocations,launches}));
}
`);
  const child = spawnSync(process.execPath, [entry, JSON.stringify({ root, base, source, git, revision })],
    { cwd: root, env: { PATH: '/usr/bin:/bin' }, encoding: 'utf8', timeout: 45000 });
  assert.ifError(child.error);
  assert.equal(child.status, 0, child.stdout + child.stderr);
  const rows = child.stdout.trim().split('\n').map(JSON.parse);
  assert.equal(rows.length, 36);
  for (const row of rows) t.diagnostic(JSON.stringify(row));
});

test('D5 final invocation gate rejects formal mode and an already used qualification permit independently', async () => {
  const { checkQualificationInvocation } = await import('./formal-collection.mjs');
  const trial = { trialId: 'trial', driverRunId: 'driver' };
  const qualification = { ...trial };
  const scope = { authority: { qualification }, qualification, trial, head: 'head', start: { sequence: 1 },
    intent: { type: 'dispatch_intent', trialId: trial.trialId, startedAt: 1, admissionId: 'head' }, invoked: false };
  assert.throws(() => checkQualificationInvocation({ ...scope, mode: 'formal' }), /unconditionally locked/);
  assert.throws(() => checkQualificationInvocation({ ...scope, mode: 'qualification', invoked: true }), /live permit/);
  assert.throws(() => checkQualificationInvocation({ ...scope, mode: 'qualification', intent: null }), /live permit/);
  assert.doesNotThrow(() => checkQualificationInvocation({ ...scope, mode: 'qualification' }));
});
