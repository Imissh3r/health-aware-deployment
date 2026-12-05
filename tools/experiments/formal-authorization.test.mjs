import assert from 'node:assert/strict';
import test from 'node:test';
import { canonical, digest } from './provenance-records.mjs';
import { generateCollectionManifest } from './formal-collection.mjs';
import { checkBatchWindow, checkFormalScope, checkNextFormalArm, checkSettlementFreshness,
  checkSettlementRecord, validateFormalBatch, validateFormalDecision } from './formal-authorization.mjs';

const boot = '288e625b-502f-4964-acc9-c40a9f925b25';
const manifest = generateCollectionManifest({ seed: '2b7477' });
const execution = { source: {}, revision: 'a'.repeat(40) };
const approval = { mode: 'formal', collection: 'sample', candidate: '/repo/experiments/results/sample',
  commitmentRoot: '/commitments', approvalId: 'a'.repeat(64), manifestSha256: 'b'.repeat(64),
  environmentSha256: 'c'.repeat(64), expectedHead: 'd'.repeat(64), reviewers: ['operator'], execution };
const scope = { collection: approval.collection, candidate: approval.candidate, commitmentRoot: approval.commitmentRoot,
  approvalId: approval.approvalId, manifestSha256: approval.manifestSha256, environmentSha256: approval.environmentSha256,
  expectedHead: approval.expectedHead, revision: execution.revision, sourceSha256: digest(canonical(execution.source)), operator: 'operator' };
const batch = scenario => ({ ...scope, schema: 'formal-batch/v1', scheduleId: manifest.scheduleId, scenario,
  assignments: manifest.pairs.filter(p => p.scenario === scenario).flatMap(p => p.original.arms.map(t => t.trialId)),
  maxStarts: 16, boot, issued: '100', expires: '500', observer: null, settlement: null });

test('exact original block progression covers all three scenarios and both pair orders', () => {
  for (const scenario of ['S1', 'S2', 'S3']) {
    const b = batch(scenario);
    const pairs = manifest.pairs.filter(p => p.scenario === scenario);
    assert.deepEqual(pairs.map(x => x.plannedOrder).sort(), ['CH', 'CH', 'CH', 'CH', 'HC', 'HC', 'HC', 'HC']);
    const trials = pairs.flatMap(p => p.original.arms);
    validateFormalBatch(b, approval, manifest, 100n, boot);
    const consumed = [];
    for (const trial of trials) {
      assert.equal(checkNextFormalArm(b, consumed, trial, 100n, boot), consumed.length);
      consumed.push(trial.trialId);
    }
    assert.throws(() => checkNextFormalArm(b, consumed, trials[0], 100n, boot), /cap exhausted/);
    assert.throws(() => checkNextFormalArm(b, [trials[1].trialId], trials[0], 100n, boot), /unconsumed prefix/);
    assert.throws(() => checkNextFormalArm(b, [], trials[1], 100n, boot), /unconsumed prefix/);
  }
});

test('formal batch rejects wrong mode, predecessor, reordered assignments, expiry and boot', () => {
  const b = batch('S1');
  for (const unapproved of [{mode: 'qualification'}, {expectedHead: 'f'.repeat(64)}, {candidate: '/other'}])
    assert.throws(() => checkFormalScope(b, { ...approval, ...unapproved }), /verified collection scope/);
  assert.throws(() => validateFormalBatch({ ...b, assignments: [...b.assignments].reverse() }, approval, manifest, 100n, boot), /scenario block/);
  assert.throws(() => checkBatchWindow(b, 500n, boot), /expired/);
  assert.throws(() => checkBatchWindow(b, 101n, 'different-boot'), /boot/);
  assert.throws(() => checkBatchWindow({ ...b, expires: '5400000000101' }, 100n, boot), /approved limit/);
});

test('settlement records bind the exact eligible subject and head and fail on unresolved work', () => {
  const subject = batch('S1').assignments[0];
  const { collection, candidate, commitmentRoot, approvalId, environmentSha256, expectedHead } = scope;
  const record = { schema: 'formal-settlement/v1', status: 'clear', collection, candidate, commitmentRoot, approvalId,
    environmentSha256, expectedHead, subject, boot, historicalVerified: true, rootsVerified: true, ownershipClear: true,
    observerClear: true, workSettled: true };
  const options = { authorization: scope, trialId: subject, expectedHead, started: 10n, completed: 20n, boot };
  checkSettlementRecord(record, options);
  for (const mismatch of [{workSettled:false}, {historicalVerified:false}, {observerClear:false}, {rootsVerified:false}, {subject:'different'}])
    assert.throws(() => checkSettlementRecord({ ...record, ...mismatch }, options), /settlement/);
  assert.throws(() => checkSettlementRecord(record, { ...options, completed: 60_000_000_011n }), /stale/);
  checkSettlementFreshness({ started: '10', completed: '20' }, 60_000_000_010n);
  assert.throws(() => checkSettlementFreshness({ started: '10', completed: '20' }, 60_000_000_011n), /stale/);
});

test('decision authority is exact and does not describe a dispatch', () => {
  const decision = { ...scope, schema: 'formal-decision/v1', subject: 'pair-1', action: 'retain',
    reviewSha256: 'e'.repeat(64), settlement: null };
  for (const action of ['retain', 'replace', 'reconcile']) validateFormalDecision({ ...decision, action, ...(action === 'reconcile' ? { aborted: false } : {}) }, approval);
  assert.throws(() => validateFormalDecision({ ...decision, action: 'dispatch' }, approval), /decision authority/);
  assert.throws(() => validateFormalDecision({ ...decision, reviewSha256: 'wrong' }, approval), /decision authority/);
  assert.throws(() => validateFormalDecision({ ...decision, expectedHead: 'f'.repeat(64) }, approval), /scope/);
});

test('formal root settlement checks historical bytes separately from live revision', async t => {
  const { mkdirSync, mkdtempSync, rmSync, writeFileSync, statSync, symlinkSync, linkSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { verifyFormalRoots } = await import('./formal-settlement.mjs');
  const repository = mkdtempSync(join(tmpdir(), 'formal-roots-'));
  t.after(() => rmSync(repository, { recursive: true, force: true }));
  const parent = join(repository,'experiments','results');
  const candidate = join(parent,'formal'), historical = join(parent,'qualification');
  const commitmentRoot = join(repository,'commitments'), observerRoot = join(commitmentRoot,'formal');
  const backup = join(repository,'backup'), reports = join(repository,'reports');
  for (const p of [candidate,historical,observerRoot,backup,reports]) mkdirSync(p,{recursive:true});
  const anchor = join(repository,'accepted-epoch.json');
  writeFileSync(anchor, 'original historical revision');
  writeFileSync(join(historical,'manifest.json'),'historical qualification');
  const registration = path => {
    const s = statSync(path);
    return {path,device:s.dev,inode:s.ino,uid:s.uid,gid:s.gid,mode:(s.mode&511).toString(8).padStart(4,'0')};
  };
  const active = { candidate, commitmentRoot, backup, reports };
  const profile = {schema:'formal-settlement-profile/v1',active,roots:[...Object.values(active),historical].map(registration),
    historical:{[historical]:{'manifest.json':digest(Buffer.from('historical qualification'))}},
    records:{[anchor]:digest(Buffer.from('original historical revision'))},absent:[],observerRoots:[observerRoot]};
  const live = { repository, candidate, commitmentRoot, collection:'formal', revision:'new live revision' };
  verifyFormalRoots(profile,live);
  assert.throws(()=>verifyFormalRoots(profile,{...live,candidate:historical}),/Unregistered formal/);
  symlinkSync('manifest.json',join(historical,'unexpected-link'));
  assert.throws(()=>verifyFormalRoots(profile,live),/Historical evidence/);
  rmSync(join(historical,'unexpected-link'));
  symlinkSync('missing',join(candidate,'active-link'));
  assert.throws(()=>verifyFormalRoots(profile,live),/Symbolic link in active/);
  rmSync(join(candidate,'active-link'));
  const activeFile = join(candidate,'artifact');
  writeFileSync(activeFile,'fixture');
  const alias = join(candidate,'alias');
  linkSync(activeFile,alias);
  assert.throws(()=>verifyFormalRoots(profile,live),/Aliased file in active/);
  rmSync(alias);
  mkdirSync(join(parent,'unknown'));
  assert.throws(()=>verifyFormalRoots(profile,live),/Unknown comparison/);
  rmSync(join(parent,'unknown'),{recursive:true});
  writeFileSync(join(observerRoot,'observer-pending.json'),'pending');
  assert.throws(()=>verifyFormalRoots(profile,live),/Unresolved observer/);
  rmSync(join(observerRoot,'observer-pending.json'));
  writeFileSync(anchor,'formal live revision');
  assert.throws(()=>verifyFormalRoots(profile,live),/archival anchor differs/);
});

test('historic fixture link exception requires exact scope, type, text and inventory marker', async () => {
  const { matchesHistoricalFixtureLink } = await import('./formal-settlement.mjs');
  const root = '/home/sree_odin/projects/health-aware-workflow-comparison/experiments/results/.d4-disposable-01';
  const entry = 'unsafe/symlink';
  const inventory = { symlink: 'original' };
  assert(matchesHistoricalFixtureLink(root, entry, true, 'original', inventory));
  assert(!matchesHistoricalFixtureLink(root, entry, false, null, inventory));
  assert(!matchesHistoricalFixtureLink(root, entry, true, './original', inventory));
  assert(!matchesHistoricalFixtureLink(root, entry, true, 'original', null));
  assert(!matchesHistoricalFixtureLink(root, 'unsafe/extra', true, 'original', inventory));
  assert(!matchesHistoricalFixtureLink(root+'-different', entry, true, 'original', inventory));
});

test('historical hard-link exception binds both exact names, physical identity, type and accepted content digest', async () => {
  const { matchesHistoricalFixtureFile } = await import('./formal-settlement.mjs');
  const root = '/home/sree_odin/projects/health-aware-workflow-comparison/experiments/results/.d4-disposable-01';
  const hash = 'f76710213dd93587e5817101c85142ce16c20273586e1661397b134bf292327d';
  const expected = { isFile: () => true, dev: 2096n, ino: 426589n, nlink: 2n };
  assert(matchesHistoricalFixtureFile(root, 'unsafe/original', expected, hash));
  assert(matchesHistoricalFixtureFile(root, 'unsafe/hard-alias', expected, hash));
  for (const change of [{dev:1n},{ino:1n},{nlink:1n},{nlink:3n},{isFile:()=>false}]) {
    assert(!matchesHistoricalFixtureFile(root, 'unsafe/original', {...expected,...change}, hash));
  }
  assert(!matchesHistoricalFixtureFile(root, 'unsafe/original', expected, '0'.repeat(64)));
  assert(!matchesHistoricalFixtureFile(root, 'unsafe/extra', expected, hash));
  assert(!matchesHistoricalFixtureFile(root+'-other', 'unsafe/original', expected, hash));
});
