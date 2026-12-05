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
