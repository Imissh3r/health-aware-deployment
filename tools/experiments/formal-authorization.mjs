import { readFileSync } from 'node:fs';
import { canonical, digest, insist, isDigest, isId, isNs } from './provenance-records.mjs';

// This is the single approved Gate F succession, with no transferable outcomes.
export const formalSuccessor = Object.freeze({
  originalCollection: 'formal-workflow-comparison-01',
  collection: 'formal-workflow-comparison-02',
  originalRevision: '990ed8097b1c86d905cabc6e30757486ed5c7680',
  originalManifestSha256: '8858edd13d4b87e1305f276093d7c7ae1451fc2bd086a74a6c3924462e166670',
  originalScheduleId: 'wc-6d00c23b84055c2ba473e19b50d2ec25c9c39e08453afe798b399e78df15b2a6',
  originalHead: '500d80006d1bdd9a9d394b2b46ada6c53853d992c41f113ff880bc60beb196dc',
  originalHeadSha256: '69917d01436fccad0f6635cad1161ebc624035dd4dca6b06f320bde8f2b9b7a0',
  seed: 'd50e22a32d734fe08966eaa4222c3f63d9fac9805d7e7bc2f45d21b88b2873c8',
  dispositionPath: '/home/sree_odin/health-aware-deployment-evidence/gate-f-formal-01-permanent-disposition.json',
  settlementEvidencePath: '/home/sree_odin/health-aware-deployment-evidence/gate-f-formal-01-disposition-support.json'
});

// Exact second succession only. The first succession remains readable.
export const formalSuccessor03 = Object.freeze({
  collection: 'formal-workflow-comparison-03',
  originalCollection: formalSuccessor.collection,
  originalRevision: '05789d2d9000b1626c22299dd69f35790d96fe4b',
  originalManifestSha256: '16907aba51d124261b682121433a66190a81458054a6ad38f64ed79f8300eb8d',
  originalHead: 'abfd95dad6fc8b90692d4ec7a58ee7ac2db32ec3178f8d437f78368e5f218b0c',
  originalHeadSha256: '11e5c137dea75f14658bcf766495aa65eaf481634bfe57d930a7cba37b7bd5a5',
  originalDispositionSha256: 'aac9ac6a0f9e6b636c15d5874c2d83673cf842e0b301a75c0ed90f69f20a0816',
  originalSupportSha256: '6421adb73f4a308fc5e4df56f66d88387a8cf66f27e9161f7bed5b100d55fc39',
  disposition: 'gate-f-formal-02-permanent-disposition.json',
  support: 'gate-f-formal-02-disposition-support.json',
  epoch: '4274ef13c76b1b898e7ed244484c4e9f444504637caee356507f35044ff65de3',
  claimSha256: 'a66f1404ce1fc12069143b0a98098bf96e525eeafc46e012bacc610e399ebbeb',
  bindingSha256: '7e2da4660d2ecce0eb19b56b9dc240bf8917e1e4cca04ca530684f7357f97659',
  attemptId: 'aa7dca05-a647-4527-8503-a5591eff03ad',
  transcriptSha256: '3706a9325191bc5351a48a10b71f98a42098c56257845d3233b8f46cd1096649',
  terminalSha256: '06854b812c94fb09041ca0c81fe90472422949b18d36b75bb1a1d7456336177d',
  partialIndexId: 'c8c5ec18620e92ea3d54274a532c1d8f1092310b0ee4379a5904d49a01bb340c'
});

// Exact recovery after the unused collection 03 lost its admitted runtime.
export const formalSuccessor04 = Object.freeze({
  collection: 'formal-workflow-comparison-04',
  originalCollection: formalSuccessor03.collection,
  originalRevision: '3c10d22792e20b04511a53856af6a9a016e9897f',
  freezeSha256: '25042308c3b7d572938c1b1a6c0035783da2e42459212b2179013bc25d2456bd',
  manifestSha256: 'e7c87fcd1469cdc70b857e96117e4730183f28b552f872f029a90df6cbd772be',
  approvalSha256: '45b27bbe1ac589a00f7d2ec33ee743bdc318b0fb0ce34d9e19dad1c1a4a8d41c',
  genesis: '04bbd884ccea85c33ec35214cf2b19a8d9c514cd2f4646804ddbe35643d27e23',
  genesisSha256: 'd5837587d41e4d57e2e36d2472c163ed2df475f3f02988bc396878452a948d41',
  disposition02Sha256: '174b12dfce498463ac97320992461e725179f854c3eb340530b7cd379f829c20',
  custodySha256: 'b28bb1d4870726411c85e491426eaeffcaad2e172e739f05a73357fae2430961',
  disposition: 'gate-f-formal-03-unused-genesis-disposition.json',
  restoration: 'gate-f-formal-03-postrestart-runtime.json'
});
export const suffixSuccessor = scope =>
  [formalSuccessor03.collection, formalSuccessor04.collection].includes(scope?.collection);

export const successorCollection = scope => scope?.collection ?? formalSuccessor.collection;

const maxBatchNs = 90n * 60n * 1_000_000_000n;
const maxSettlementAgeNs = 60_000_000_000n;

export function exactFields(value, fields) {
  return value && Object.keys(value).sort().join(' ') === fields.split(' ').sort().join(' ');
}

export function hostBoot() {
  return readFileSync('/proc/sys/kernel/random/boot_id', 'ascii').trim();
}

export function checkBatchWindow(batch, at, boot) {
  insist(boot === batch.boot && isNs(batch.issued) && isNs(batch.expires) && typeof at === 'bigint',
    'Formal batch has a mismatched boot or invalid clock');
  const issued = BigInt(batch.issued), expires = BigInt(batch.expires);
  insist(expires > issued && expires - issued <= maxBatchNs && at >= issued && at < expires,
    'Formal batch is expired, premature or exceeds the approved limit');
}

export function checkFormalScope(authorization, approval) {
  insist(approval.mode === 'formal' && ['collection', 'candidate', 'commitmentRoot', 'approvalId',
    'manifestSha256', 'environmentSha256', 'expectedHead'].every(key => authorization[key] === approval[key]) &&
    authorization.revision === approval.execution.revision &&
    authorization.sourceSha256 === digest(canonical(approval.execution.source)) &&
    isId(authorization.operator) && approval.reviewers.includes(authorization.operator),
  'Formal authority differs from the verified collection scope');
}

export function validateFormalBatch(batch, approval, manifest, at, boot) {
  const replacement = batch?.schema === 'formal-replacement/v1';
  insist(exactFields(batch, 'schema collection candidate commitmentRoot approvalId manifestSha256 environmentSha256 expectedHead revision sourceSha256 operator scheduleId scenario assignments maxStarts boot issued expires observer settlement' + (replacement ? ' decisionSha256' : '')) &&
    (replacement || batch.schema === 'formal-batch/v1'), 'Invalid formal batch record');
  checkFormalScope(batch, approval);
  checkBatchWindow(batch, at, boot);
  if (suffixSuccessor(manifest.successor)) {
    insist(approval.collection === successorCollection(manifest.successor) && !replacement && ['S2', 'S3'].includes(batch.scenario),
      'The second successor may execute only original S2/S3 assignments');
  }
  if (replacement) {
    insist(batch.scheduleId === manifest.scheduleId && ['S1','S2','S3'].includes(batch.scenario) &&
      isDigest(batch.decisionSha256) && Array.isArray(batch.assignments) && batch.assignments.length === 2 &&
      batch.assignments.every(isId) && new Set(batch.assignments).size === 2 && batch.maxStarts === 2,
    'Invalid separately scoped replacement pair');
    return;
  }
  const pairs = manifest.pairs?.filter(pair => pair.scenario === batch.scenario) ?? [];
  const assignments = pairs.flatMap(pair => pair.original.arms.map(arm => arm.trialId));
  const pairCount = manifest.successor && batch.scenario === 'S1' ? 7 : 8;
  insist(batch.scheduleId === manifest.scheduleId && pairs.length === pairCount && assignments.length === 2 * pairCount &&
    canonical(assignments).equals(canonical(batch.assignments)) &&
    Number.isSafeInteger(batch.maxStarts) && batch.maxStarts > 0 && batch.maxStarts <= assignments.length,
  'Formal batch differs from the exact original scenario block');
}

export function checkNextFormalArm(batch, starts, trial, at, boot) {
  checkBatchWindow(batch, at, boot);
  const consumed = starts.filter(id => batch.assignments.includes(id));
  insist(consumed.length < batch.maxStarts, 'Formal batch start cap exhausted');
  insist(consumed.every((id, i) => id === batch.assignments[i]) &&
    trial?.trialId === batch.assignments[consumed.length] && (batch.schema === 'formal-replacement/v1' ? [2, 3].includes(trial.round) : trial.round === 1) &&
    trial.scenario === batch.scenario,
  'Next formal assignment is outside the authorized unconsumed prefix');
  return consumed.length;
}

export function checkSettlementRecord(record, { authorization, trialId, expectedHead, started, completed, boot }) {
  insist(exactFields(record, 'schema status collection candidate commitmentRoot approvalId environmentSha256 expectedHead subject boot historicalVerified rootsVerified ownershipClear observerClear workSettled') &&
    record.schema === 'formal-settlement/v1' && record.status === 'clear' &&
    ['collection', 'candidate', 'commitmentRoot', 'approvalId', 'environmentSha256'].every(key =>
      record[key] === authorization[key]) &&
    record.expectedHead === expectedHead && record.subject === trialId && record.boot === boot &&
    ['historicalVerified', 'rootsVerified', 'ownershipClear', 'observerClear', 'workSettled'].every(key => record[key] === true),
  'Formal settlement has an unresolved condition or differs from approved scope');
  insist(typeof started === 'bigint' && typeof completed === 'bigint' &&
    completed >= started && completed - started <= maxSettlementAgeNs, 'Formal settlement is stale or unordered');
}

export function checkSettlementFreshness(settlement, now) {
  insist(now >= BigInt(settlement.completed) && now - BigInt(settlement.started) <= maxSettlementAgeNs,
    'Formal settlement is stale or unordered');
}

export function validateFormalDecision(decision, approval) {
  const fields = 'schema collection candidate commitmentRoot approvalId manifestSha256 environmentSha256 expectedHead revision sourceSha256 operator subject action reviewSha256 settlement';
  insist(exactFields(decision, fields + (decision?.action === 'reconcile' ? ' aborted' : '')) &&
    (decision.action !== 'reconcile' || typeof decision.aborted === 'boolean') &&
    decision.schema === 'formal-decision/v1' && isId(decision.subject) && isDigest(decision.reviewSha256) &&
    ['retain', 'replace', 'reconcile'].includes(decision.action), 'Invalid formal decision authority');
  checkFormalScope(decision, approval);
}
