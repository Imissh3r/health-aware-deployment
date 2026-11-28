import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { generateCollectionManifest, generateRehearsalManifest, initializeCollection, openCollection } from './formal-collection.mjs';
import { preflightDiagnostic, readWorkload } from './run-formal-healthy-release.mjs';
import { runFormalPostRolloutDegradation } from './run-formal-post-rollout-degradation.mjs';
import { classifyWorkflowClient } from './workflow-client-classifier.mjs';
import { analyzeWorkflowCollection, writeWorkflowReports } from './analyze-workflow-collection.mjs';

const S = 1_000_000_000n;
const base = 1_000n * S;
const sha = value => createHash('sha256').update(value).digest('hex');
const gitRevision = 'a'.repeat(40);
const frozen = {
  project: 'wp5-fixture', proxyUrl: 'http://127.0.0.1:18080/api/work', host: 'fixture',
  stableConfigSha256: '1'.repeat(64), environmentFingerprint: '2'.repeat(64),
  composeConfigSha256: sha('sanitized fixture compose'), composeConfigRef: 'compose.txt', preflightRef: 'preflight.json',
  imageDigests: { candidate: 'sha256:' + '4'.repeat(64) }
};
const review = { authorizedBy: 'fixture reviewer', reason: 'fixture review', evidenceRef: 'fixture:review' };
const read = path => JSON.parse(readFileSync(path, 'utf8'));
const write = (path, value) => writeFileSync(path, JSON.stringify(value));
const columns = 'run_id,seq,scheduled_ms,dispatched_ms,completed_ms,dispatch_delay_ms,latency_ms,outcome,http_status,error_code,miss_reason,version,warmup';

function fixture(t, behavior = () => ({})) {
  const parent = mkdtempSync(join(tmpdir(), 'wp5-fixture-'));
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  const root = join(parent, 'collection');
  const manifest = generateCollectionManifest({ seed: '01', gitRevision, frozen });
  initializeCollection(root, manifest, { mode: 'fixture' });
  writeFileSync(join(root, 'compose.txt'), 'sanitized fixture compose');
  write(join(root, 'preflight.json'), { synthetic: true });
  const fixtureRunners = Object.fromEntries(['S1', 'S2', 'S3'].map(scenario => [scenario, input =>
    syntheticTrial(scenario, input, behavior(scenario, input))]));
  const collection = openCollection(root, { fixtureRunners, verifyEnvironment: () => ({ gitRevision, frozen }) });
  const run = async (n = 1) => {
    for (let index = 0; index < n; index++) {
      const next = await collection.runNext();
      if (next.type !== 'outcome') return next;
    }
  };
  return { root, parent, manifest, collection, run, report: () => analyzeWorkflowCollection(root) };
}

function syntheticTrial(scenario, { arm, trialId, evidenceRoot, frozen: trialEnvironment = frozen }, config) {
  const runId = trialId + '-driver';
  const directory = join(evidenceRoot, trialId);
  mkdirSync(directory);
  if (config.interrupt) throw new Error('synthetic interruption');
  const events = [];
  const at = (name, seconds, fields = {}) => {
    const event = { id: trialId + ':' + (events.length + 1), event: name,
      host_monotonic_ns: String(base + BigInt(Math.round(seconds * 1e9))), ...fields };
    events.push(event);
    return event;
  };
  const clockWidth = config.clockWidth ?? 0n;
  const clock = { version: 1, source: 'process.hrtime.bigint', start_before_ns: String(base - clockWidth),
    start_after_ns: String(base + clockWidth), end_before_ns: String(base + 120n * S - clockWidth),
    end_after_ns: String(base + 120n * S + clockWidth),
    elapsed_ns: String(120n * S) };
  at('trial_started', -1, { arm, scenario, runId, trialId, frozen: trialEnvironment });
  at('preflight_passed', -1);
  at('driver_start_notification_received', 0.01, { payload: { event: 'driver_start', run_id: runId, clock_alignment: clock } });
  const probes = scenario === 'S2' ? ['/api/work', '/health', '/ready'].map((path, i) =>
    at('direct_candidate_precondition_probe', 5.3 + 0.1 * i, { path, source_clock_correlated: true,
      observation: { http_status: i === 0 ? 500 : 200, version: '2.0.0' } })) : [];
  const confirmation = probes.length ? at('fault_independently_confirmed', 5.5, {
    source_sample_ids: probes.map(probe => probe.id)
  }) : undefined;
  const deployment = at('deployment_invoked', 6, { ...(scenario !== 'S3' && { cutoff_ns: String(base + 66n * S) }),
    ...(confirmation && { fault_confirmation_id: confirmation.id }) });
  const prevention = scenario === 'S2' && arm === 'H' && !config.unexpected;
  const deploymentStatus = config.failure ? arm === 'H' ? 'PROMOTION_FAILED' : 'FAILED'
    : prevention ? 'PROMOTION_BLOCKED' : arm === 'H' ? 'PROMOTED' : 'SWITCHED';
  const command = { status: deploymentStatus, ...(arm === 'H' ? { event: 'candidate_promotion' }
    : { event: 'conventional_release', action: 'switch' }),
  ...(['PROMOTED', 'SWITCHED'].includes(deploymentStatus) && !config.omitDeploymentOwner &&
    { deployment_id: 'synthetic-deployment' }) };
  const exit = ['PROMOTED', 'SWITCHED'].includes(deploymentStatus) ? 0 : 1;
  at('deployment_returned', 6.1, { outcome: config.omitDeploymentOwner ? null : command, ...(scenario === 'S1' ? { exitCode: exit, signal: null }
    : { execution: { exit_code: exit, signal: null } }) });
  if (arm === 'H' && config.monitor) at('monitor_invoked', 6.2, { deployment_id: command.deployment_id });
  write(join(directory, 'deployment.stdout.log'), command);
  writeFileSync(join(directory, 'deployment.stderr.log'), '');
  const writeStart = scenario === 'S3' && !config.failure ? at('fault_write_started', 18) : undefined;
  const origin = scenario === 'S3'
    ? writeStart && at('fault_write_acknowledged', 20, { cutoff_ns: String(base + 80n * S), write_start_id: writeStart.id })
    : deployment;
  if (!origin) at('fault_stage_not_reached', 7, { reason: 'deployment_failure' });
  const exposed = !prevention && !config.failure && scenario !== 'S1';
  const detectAt = config.uncertain ? 19 : scenario === 'S3' ? arm === 'H' && config.restoreAt ? config.restoreAt : 24 : 10;
  const restoreAt = config.restoreAt ?? (scenario === 'S3' ? arm === 'H' ? detectAt : 34 : arm === 'H' ? 10 : 20);
  const samples = exposed && arm === 'C' ? [detectAt - 2, detectAt - 1, detectAt].map(seconds =>
    at('external_probe', seconds, { observation: { http_status: 500, version: '2.0.0' } }).id) : [];
  const alert = samples.length ? at('external_alert', detectAt, { role: 'decision_alert', source_sample_ids: samples,
    source_sample_id: samples.at(-1), recorded_monotonic_ns: String(base + BigInt(detectAt) * S + 1n) }) : undefined;
  const receipt = exposed && arm === 'H' ? at('monitor_timing_received', detectAt + 0.001, {
    marker: { event: 'locked_degradation_confirmed', occurred_monotonic_ns: String(base + BigInt(detectAt) * S) }
  }) : undefined;
  const locked = receipt ? at('monitor_locked_confirmation', detectAt, { source_event_id: receipt.id }) : undefined;
  const restoreOwner = Object.hasOwn(config, 'restoreOwner') ? config.restoreOwner : command.deployment_id;
  const delayLinks = alert && (config.operatorLifecycle || config.legacySchedule) ? {
    alert_id: alert.id, due_monotonic_ns: String(base + BigInt(detectAt + 10) * S),
    ...(config.operatorLifecycle && { deployment_id: restoreOwner })
  } : null;
  const scheduleFields = { ...delayLinks, delay_ms: 10_000, after_primary_cutoff: false };
  const schedule = delayLinks ? at('operator_delay_scheduled', detectAt, scheduleFields) : null;
  if (schedule && config.duplicateSchedule) at('operator_delay_scheduled', detectAt + 0.001, scheduleFields);
  const cutoffFields = { post_cutoff_action: false, after_primary_cutoff: false };
  const waitLinks = schedule ? { ...delayLinks, schedule_id: schedule.id, ...cutoffFields } : null;
  const expiry = config.operatorLifecycle && schedule && !config.failedWait ? at('operator_delay_expired', detectAt + 10, {
    ...waitLinks, completion_minus_due_ns: '0'
  }) : null;
  if (schedule && (config.failedWait || config.conflictingWait)) {
    at('operator_delay_wait_failed', detectAt + 10, { ...waitLinks, reason: 'wait_failed' });
  }
  const refusal = schedule && config.refusal ? at('operator_restore_not_invoked', restoreAt, {
    ...waitLinks, expiry_id: expiry?.id ?? null, reason: 'fixture refusal'
  }) : null;
  const restore = exposed && !config.noRestore ? at(arm === 'H' ? 'automatic_restore_started' : 'operator_restore_invoked',
    restoreAt, { role: 'normal_workflow_restore', deployment_id: restoreOwner, ...(receipt && { source_event_id: receipt.id }),
      ...(alert && { alert_id: alert.id, due_monotonic_ns: String(base + BigInt(detectAt + 10) * S) }),
      ...(expiry && { schedule_id: config.omitScheduleLink ? undefined : schedule.id,
        expiry_id: config.omitExpiryLink ? undefined : expiry.id, ...cutoffFields }) }) : null;
  const monitorReports = arm === 'H' && config.monitor ? config.monitor.map((status, index) =>
    at('monitor_report', restoreAt + 1 + index, { outcome: { status, deployment_id: command.deployment_id } })) : [];
  const monitorStatus = arm === 'H' && config.monitor ? at('monitor_worker_status', 120, {
    outcome: { status: monitorReports.at(-1)?.outcome.status ?? 'ADMISSION_CLOSED' }
  }) : undefined;
  const restoreReturned = arm === 'C' && restore && config.conventionalReturn ? at('operator_restore_returned',
    restoreAt + 1, { action_id: config.omitReturnAction ? undefined : restore.id,
      ...(expiry && { expiry_id: config.omitReturnExpiry ? undefined : expiry.id,
        deployment_id: restoreOwner, ...cutoffFields }),
      outcome: {
      status: config.returnStatus ?? 'RESTORED', deployment_id: config.omitReturnOwner ? undefined : restoreOwner
    } }) : undefined;
  if (config.duplicateReturn && restoreReturned) {
    const { id, event, host_monotonic_ns, ...fields } = restoreReturned;
    at(event, restoreAt + 2, fields);
  }
  const rejected = prevention ? at('promotion_rejected', 6.1) : undefined;
  const stableContinuity = prevention ? at('stable_continuity_verified', 66) : undefined;
  at('driver_clock_reconciliation', 120.1, { passed: true });
  if (config.unsettled) at('operations_settlement', 150, { settled: false, deadline_ns: String(base + 150n * S) });
  if (config.cleanupAt !== undefined) at('cleanup_restore_invoked', config.cleanupAt, { role: 'cleanup_restore' });
  const reset = config.unsettled ? null : at('reset_verified', 121, { evidence: { synthetic: true } });
  writeFileSync(join(directory, 'events.jsonl'), events.map(event => JSON.stringify(event)).join('\n') + '\n');
  const raw = join(directory, runId);
  mkdirSync(raw);
  write(join(raw, 'run.json'), { run_id: runId, status: config.incompletePrimary ? 'incomplete' : 'complete', target_url: trialEnvironment.proxyUrl, clock_alignment: clock,
    git: { commit: gitRevision, working_tree: 'clean' },
    options: { rate: 5, duration_seconds: 120, warmup_seconds: 5, timeout_ms: 3000, max_concurrency: 50, max_lateness_ms: 200 } });
  const rows = Array.from({ length: 600 }, (_, index) => {
    const offset = 200 * index;
    if (config.incompletePrimary && index === 150) {
      return [runId, index + 1, offset, offset, '', 0, '', 'interrupted', '', '', '', '', false].join(',');
    }
    const seconds = offset / 1000;
    const candidate = !prevention && !config.failure && seconds >= (arm === 'H' ? 7 : 8) &&
      (!restore || seconds < restoreAt) && (config.cleanupAt === undefined || seconds < config.cleanupAt);
    const failed = exposed && candidate && seconds >= (scenario === 'S3' ? 20 : 8);
    const latency = config.exactCutoff && offset >= 79600 && offset < 80200 ? 80000 - offset : 10;
    return [runId, index + 1, offset, offset, offset + Math.max(0, latency), 0, Math.max(0, latency), failed ? 'http_error' : 'ok',
      failed ? 500 : 200, '', '', candidate ? '2.0.0' : '1.0.0', offset < 5000].join(',');
  });
  writeFileSync(join(raw, 'requests.csv'), [columns, ...rows].join('\n') + '\n');
  const workload = readWorkload(directory, runId);
  const inputs = { scenario, arm, origin: origin ?? null, ...(scenario === 'S3' && { deployment, faultWriteStarted: writeStart }),
    restore, intervention: null, exposureConfirmed: exposed, recoveryApplicable: exposed,
    prevention: { rejected, stableContinuity }, expectedTargetUrl: trialEnvironment.proxyUrl };
  const result = classifyWorkflowClient({ ...inputs, run: workload.run.value, requests: workload.requests.value });
  const files = Object.fromEntries(Object.entries(workload).map(([key, { value, ...fields }]) => [key, fields]));
  write(join(directory, 'classifier.json'), { inputs, result, files });
  const detection = alert ?? locked;
  const elapsed = (start, end) => ({ start_event_id: start.id, end_event_id: end.id,
    elapsed_ns: String(BigInt(end.host_monotonic_ns) - BigInt(start.host_monotonic_ns)) });
  const ns = origin && detection ? elapsed(origin, detection).elapsed_ns : null;
  const sinceWrite = writeStart && detection ? elapsed(writeStart, detection).elapsed_ns : null;
  const outcome = {
    arm, scenario, runId, trialId, directory, origin: origin ?? null, classifier: 'classifier.json',
    validity: config.invalid ? { status: 'invalid', issues: ['setup_or_clock_invalid'] }
      : config.review ? { status: 'needs_review', issues: ['observer_coverage_incomplete'] } : { status: 'valid', issues: [] },
    ...(config.unsettled && { execution: { operations_settled: false } }),
    workflow: { deployment: config.omitDeploymentOwner ? 'UNKNOWN' : deploymentStatus,
      alert, locked_confirmation: locked, restore, restore_outcome: restoreReturned ?? refusal ?? undefined,
      monitor_status: monitorStatus,
      ...(scenario === 'S1' ? { monitor_outcomes: monitorReports.map(event => ({ id: event.id, status: event.outcome.status })) }
        : { monitor_reports: monitorReports }),
      primary_deployment_to_alert: scenario === 'S2' && alert ? elapsed(origin, alert) : null,
      ...(scenario === 'S3' && { detection: detection ? {
        status: config.uncertain ? 'origin_uncertain' : detectAt >= 80 ? 'post_cutoff_action' : 'observed', event_id: detection.id, originating_event_id: origin.id,
        fault_write_start_id: writeStart.id, from_acknowledgment_ns: ns, from_write_start_ns: sinceWrite,
        ...(config.uncertain ? { onset_relative_bounds_ns: [ns, sinceWrite] } : { latency_ns: ns })
      } : { status: config.failure ? 'not_applicable' : 'not_observed' } }) },
    ...(scenario === 'S3' && { stage: origin ? 'FAULT_ACKNOWLEDGED' : 'STAGE_NOT_REACHED',
      fault_stage_reason: origin ? null : 'deployment_failure', fault_write_started: writeStart,
      deployment_invocation: deployment, preparation: { acknowledgment: origin ?? null } }),
    ...(confirmation && { preparation: { confirmation } }),
    metrics: { client_coverage: { primary_covered: true } }, cleanup: { status: config.unsettled ? 'blocked' : 'completed' },
    reset: reset ? { status: 'verified', event: reset } : { status: 'unverified' }, nextArmAllowed: !config.unsettled
  };
  const stored = JSON.parse(JSON.stringify(outcome));
  write(join(directory, 'summary.json'), stored);
  return stored;
}

const arm = (pair, label) => pair.attempts.at(-1).arms.find(item => item.arm === label);
const snap = root => Object.fromEntries(readdirSync(root, { recursive: true }).sort().flatMap(file =>
  lstatSync(join(root, file)).isFile() ? [[file, sha(readFileSync(join(root, file)))]] : []));

test('empty fixture has complete planned inventory and creates reproducible read-only reports', t => {
  const { root, parent, report } = fixture(t);
  const before = snap(root);
  const result = report();
  assert.equal(result.provenance.mode, 'synthetic_fixture');
  assert.equal(result.pairs.length, 24);
  assert.equal(result.pairs.flatMap(pair => pair.attempts[0].arms).length, 48);
  assert.equal(result.scenarios[0].measures.failed_requests.differencesCMinusH, null);
  const metadata = { analysisGitRevision: gitRevision, analysisTimestamp: '2026-11-01T00:00:00.000Z' };
  const first = join(parent, 'first');
  const second = join(parent, 'second');
  writeWorkflowReports(result, first, metadata);
  writeWorkflowReports(report(), second, metadata);
  assert.deepEqual(snap(first), snap(second));
  assert.deepEqual(snap(root), before);
  assert.throws(() => writeWorkflowReports(result, first, metadata), /EEXIST/);
  assert.throws(() => writeWorkflowReports(result, join(root, 'forbidden'), metadata), /outside/);
  assert.match(readFileSync(join(first, 'summary.md'), 'utf8'), /Synthetic fixture/);
});

test('selects only current replacement and preserves failed deployment and incomplete arm', async t => {
  const lab = fixture(t, (_, { trialId, arm: label }) => ({
    invalid: trialId.includes('p01-r01') && label === 'H',
    failure: trialId.includes('p01-r02') && label === 'H',
    interrupt: trialId.includes('p02-r01')
  }));
  await lab.run(2);
  const original = lab.manifest.pairs[0].original;
  lab.collection.decidePair({ ...review, decision: 'replace', matchingInvalid: true, technicalReason: 'fixture clock fault',
    invalidTrialId: original.arms.find(item => item.arm === 'H').trialId });
  await lab.run(3);
  const report = lab.report();
  const [first, second] = report.pairs;
  assert.equal(first.attempts[0].disposition, 'superseded');
  assert.match(first.acceptedAttemptId, /r02$/);
  assert.equal(arm(first, 'H').supporting.deployment, 'PROMOTION_FAILED');
  assert.equal(arm(first, 'H').metrics.deployment_overhead.status, 'censored');
  assert.equal(report.scenarios[0].measures.failed_requests.numericPairs, 1);
  assert.equal(report.scenarios[0].measures.deployment_overhead.numericPairs, 0);
  assert.ok(second.attempts[0].arms.some(item => item.status === 'interrupted'));
  assert.equal(second.acceptedAttemptId, null);
});

test('S2 prevention and unexpected H promotion stay distinct from C primary recovery', async t => {
  const lab = fixture(t, (scenario, { trialId }) => ({ unexpected: scenario === 'S2' && trialId.includes('p02-') }));
  await lab.run(20);
  const report = lab.report();
  const [first, second] = report.pairs.filter(pair => pair.scenario === 'S2');
  assert.equal(arm(first, 'H').supporting.prevention.status, 'successful_prevention');
  assert.equal(arm(first, 'H').metrics.recovery_time.status, 'not_applicable');
  assert.equal(arm(second, 'H').supporting.clientRecovery.status, 'recovered_in_window');
  assert.equal(arm(second, 'C').metrics.recovery_time.status, 'observed');
  assert.equal(report.scenarios[1].measures.recovery_time.numericPairs, 0);
  assert.equal(report.scenarios[0].measures.deployment_overhead.differencesCMinusH.median, 1e9);
});

test('S3 preserves stage failure, signed origin bounds, strict cutoff, late and cleanup attribution', async t => {
  const lab = fixture(t, (scenario, { trialId, arm: label }) => {
    if (scenario !== 'S3') return {};
    if (trialId.includes('p01-')) return { failure: label === 'H' };
    if (trialId.includes('p02-')) return label === 'H' ? { uncertain: true, monitor: ['LOCK_BUSY', 'ROLLED_BACK'] }
      : { restoreAt: 79.6, exactCutoff: true, conventionalReturn: true };
    return label === 'H' ? { restoreAt: 82, monitor: ['ROLLBACK_FAILED'] } : { noRestore: true, cleanupAt: 82 };
  });
  await lab.run(38);
  const report = lab.report();
  const [first, second, third] = report.pairs.filter(pair => pair.scenario === 'S3');
  assert.equal(arm(first, 'H').supporting.stageReason, 'deployment_failure');
  assert.equal(arm(first, 'H').metrics.recovery_success.status, 'not_applicable');
  assert.equal(arm(first, 'H').supporting.detectionEvidence.occurrence, null);
  assert.deepEqual(arm(second, 'H').metrics.failure_detection_time.boundsNs, ['-1000000000', '1000000000']);
  assert.equal(arm(second, 'C').metrics.recovery_success.value, 'no_in_window_recovery');
  assert.equal(arm(second, 'C').supporting.lateRecovery.status, 'late_recovery_observed');
  assert.equal(arm(third, 'H').supporting.lateRecovery.status, 'late_recovery_observed');
  assert.notEqual(arm(third, 'C').supporting.lateRecovery.status, 'late_recovery_observed');
  const healthyAware = arm(second, 'H').supporting;
  const conventional = arm(second, 'C').supporting;
  assert.equal(healthyAware.restoreOutcome, 'ROLLED_BACK');
  assert.deepEqual(healthyAware.restoration.monitorReports.map(event => event.outcome), ['LOCK_BUSY', 'ROLLED_BACK']);
  assert.equal(healthyAware.detectionEvidence.kind, 'locked_degradation_confirmation');
  assert.equal(healthyAware.detectionEvidence.classification.status, 'origin_uncertain');
  assert.notEqual(healthyAware.detectionEvidence.receiptNs, healthyAware.detectionEvidence.occurrence.atNs);
  assert.equal(conventional.restoreOutcome, 'RESTORED');
  assert.equal(conventional.detectionEvidence.kind, 'external_alert');
  assert.equal(conventional.detectionEvidence.sourceSampleIds.length, 3);
  assert.equal(conventional.lockDetection, null);
  assert.notEqual(conventional.detectionEvidence.receiptNs, conventional.detectionEvidence.occurrence.atNs);
  assert.equal(arm(third, 'H').supporting.restoreOutcome, 'ROLLBACK_FAILED');
  assert.equal(arm(third, 'C').supporting.restoreOutcome, null);
  assert.equal(arm(third, 'C').supporting.restoration.status, 'no_recorded_workflow_restoration');
  assert.equal(report.scenarios[2].recoveryFlow.allAssigned, 16);
});

test('conventional restore ownership is checked against the switch even without a return', async t => {
  const cases = [
    { name: 'matching owner with successful return', config: { conventionalReturn: true }, outcome: 'RESTORED' },
    { name: 'internally consistent but foreign invocation and return',
      config: { conventionalReturn: true, restoreOwner: 'foreign-deployment' }, conflict: true },
    { name: 'invocation missing its owner', config: { restoreOwner: undefined }, conflict: true },
    { name: 'trial deployment owner missing', config: { omitDeploymentOwner: true, restoreOwner: 'foreign-deployment',
      conventionalReturn: true, omitReturnOwner: true }, conflict: true },
    { name: 'foreign invocation without return', config: { restoreOwner: 'foreign-deployment' }, conflict: true },
    { name: 'matching invocation without return', config: {}, outcome: null },
    { name: 'matching invocation with failed return and optional owner omitted',
      config: { conventionalReturn: true, omitReturnOwner: true, returnStatus: 'FAILED' }, outcome: 'FAILED' },
    { name: 'matching invocation with recorded failed return',
      config: { conventionalReturn: true, returnStatus: 'FAILED' }, outcome: 'FAILED' }
  ];
  const lab = fixture(t, (scenario, { trialId, arm: label }) => {
    if (scenario !== 'S2' || label !== 'C') return {};
    return cases[Number(trialId.match(/-p(\d+)-/)[1]) - 1].config;
  });
  await lab.run(16 + 2 * cases.length);
  const report = lab.report();
  assert.equal(report.audit.status, 'trial_integrity_issues');
  const pairs = report.pairs.filter(pair => pair.scenario === 'S2');
  const baseline = arm(pairs[0], 'C');
  assert.equal(baseline.metrics.recovery_time.status, 'observed');
  assert.equal(baseline.supporting.detectionEvidence.kind, 'external_alert');
  for (const [i, sample] of cases.entries()) {
    const pair = pairs[i];
    const conventional = arm(pair, 'C');
    const audit = report.audit.trials.find(trial => trial.trialId === conventional.trialId);
    assert.deepEqual(audit.issues.map(issue => issue.code),
      sample.conflict ? ['supporting_restore_source_conflict'] : [], sample.name);
    if (sample.conflict) {
      assert.equal(pair.acceptedAttemptId, null, sample.name);
      assert.equal(conventional.accepted, false, sample.name);
      assert.equal(conventional.supporting, null, sample.name);
      assert.equal(conventional.metrics.recovery_time.status, 'invalid', sample.name);
    } else {
      assert.ok(pair.acceptedAttemptId, sample.name);
      assert.equal(conventional.supporting.restoreOutcome, sample.outcome, sample.name);
      assert.equal(conventional.supporting.restoration.status,
        sample.outcome ? 'recorded_outcome' : 'outcome_unavailable', sample.name);
      assert.deepEqual(conventional.metrics.recovery_time.value, baseline.metrics.recovery_time.value, sample.name);
    }
  }
});

test('WP5 audits observed timer expiry without inferring it for legacy traces', async t => {
  const lab = fixture(t, (scenario, { trialId }) => ({ conventionalReturn: true,
    operatorLifecycle: scenario === 'S2' && trialId.includes('p02-') }));
  await lab.run(20);
  const [legacy, modern] = lab.report().pairs.filter(pair => pair.scenario === 'S2');
  const old = arm(legacy, 'C');
  const current = arm(modern, 'C');
  assert.equal(old.supporting.operatorDelayLifecycle, null);
  assert.equal(current.supporting.operatorDelayLifecycle.expiryEvidence, 'separate_observation_contract');
  assert.equal(current.supporting.operatorDelayLifecycle.milestones[1].kind, 'operator_delay_expired');
  assert.equal(current.supporting.restoreOutcome, 'RESTORED');
  const file = join(lab.root, current.evidenceRef, 'events.jsonl');
  const events = readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse);
  events.find(event => event.event === 'operator_delay_expired').completion_minus_due_ns = '1';
  writeFileSync(file, events.map(event => JSON.stringify(event)).join('\n') + '\n');
  const report = lab.report();
  assert.equal(report.audit.status, 'trial_integrity_issues');
  assert.deepEqual(report.audit.trials.find(trial => trial.trialId === current.trialId).issues,
    [{ status: 'inconsistent', code: 'operator_delay_lifecycle_conflict' }]);
});

test('WP5 validates the modern operator action as a lifecycle', async t => {
  const rejected = [
    ['failed wait followed by legacy-shaped invocation and return', { failedWait: true }],
    ['refusal and invocation for the same action', { refusal: true }],
    ['invocation missing schedule linkage', { omitScheduleLink: true }],
    ['invocation missing expiry linkage', { omitExpiryLink: true }],
    ['return missing invocation linkage', { omitReturnAction: true }],
    ['return missing expiry linkage', { omitReturnExpiry: true }],
    ['conflicting expiry and wait failure', { conflictingWait: true }],
    ['duplicate terminal return', { duplicateReturn: true }]
  ];
  const lab = fixture(t, (scenario, { trialId, arm: label }) => scenario === 'S2' && label === 'C'
    ? { operatorLifecycle: true, conventionalReturn: true, ...rejected[Number(trialId.match(/-p(\d+)-/)[1]) - 1][1] } : {});
  await lab.run(32);
  const report = lab.report();
  assert.equal(report.audit.status, 'trial_integrity_issues');
  const pairs = report.pairs.filter(pair => pair.scenario === 'S2');
  for (const [i, [name, config]] of rejected.entries()) {
    const pair = pairs[i];
    const conventional = arm(pair, 'C');
    const audit = report.audit.trials.find(trial => trial.trialId === conventional.trialId);
    const codes = ['operator_delay_lifecycle_conflict'];
    if (config.omitReturnAction) codes.push('supporting_restore_source_conflict');
    assert.deepEqual(audit.issues, codes.map(code => ({ status: 'inconsistent', code })), name);
    assert.equal(conventional.supporting, null, name);
    assert.equal(conventional.metrics.recovery_time.status, 'invalid', name);
    assert.equal(pair.acceptedAttemptId, null, name);
    assert.equal(conventional.accepted, false, name);
  }
});

test('WP5 enforces a single operator schedule under either evidence contract', async t => {
  const cases = [
    [{}, null],
    [{ legacySchedule: true }, 'legacy_not_recorded'],
    [{ legacySchedule: true, duplicateSchedule: true }, false],
    [{ operatorLifecycle: true, duplicateSchedule: true }, false],
    [{ operatorLifecycle: true }, 'separate_observation_contract']
  ];
  const lab = fixture(t, (scenario, { trialId, arm: label }) => scenario === 'S2' && label === 'C'
    ? { conventionalReturn: true, ...cases[Number(trialId.match(/-p(\d+)-/)[1]) - 1][0] } : {});
  await lab.run(26);
  const report = lab.report();
  assert.equal(report.audit.status, 'trial_integrity_issues');
  const pairs = report.pairs.filter(pair => pair.scenario === 'S2');
  for (const [i, [config, expected]] of cases.entries()) {
    const pair = pairs[i];
    const conventional = arm(pair, 'C');
    const audit = report.audit.trials.find(trial => trial.trialId === conventional.trialId);
    const events = readFileSync(join(lab.root, conventional.evidenceRef, 'events.jsonl'), 'utf8')
      .trimEnd().split('\n').map(JSON.parse);
    const schedules = events.filter(event => event.event === 'operator_delay_scheduled');
    assert.equal(new Set(schedules.map(event => event.id)).size, config.duplicateSchedule ? 2 : expected === null ? 0 : 1);
    if (config.legacySchedule) {
      assert.ok(schedules.every(event => !Object.hasOwn(event, 'deployment_id') &&
        !Object.hasOwn(event, 'schedule_id') && !Object.hasOwn(event, 'expiry_id')));
      assert.ok(events.every(event => event.event !== 'operator_delay_expired'));
    }
    if (expected === false) {
      assert.deepEqual(audit.issues, [{ status: 'inconsistent', code: 'operator_delay_lifecycle_conflict' }]);
      assert.equal(conventional.supporting, null);
      assert.equal(conventional.metrics.recovery_time.status, 'invalid');
      assert.equal(conventional.metrics.recovery_success.status, 'invalid');
      assert.equal(conventional.accepted, false);
      assert.equal(pair.acceptedAttemptId, null);
    } else {
      assert.deepEqual(audit.issues, []);
      assert.equal(conventional.supporting.operatorDelayLifecycle?.expiryEvidence ?? null, expected);
      assert.equal(conventional.supporting.restoreOutcome, 'RESTORED');
      assert.equal(conventional.metrics.recovery_time.status, 'observed');
      assert.ok(pair.acceptedAttemptId);
    }
  }
});

test('WP5 distinguishes refusal, failed return and incomplete restoration', async t => {
  const scenarios = [
    { refusal: true, noRestore: true },
    { failedWait: true, refusal: true, noRestore: true },
    { conventionalReturn: true, returnStatus: 'FAILED' },
    {}, // Settled outcome cannot silently omit a return.
    { unsettled: true }
  ];
  const lab = fixture(t, (scenario, { trialId, arm: label }) => scenario === 'S2' && label === 'C'
    ? { operatorLifecycle: true, ...scenarios[Number(trialId.match(/-p(\d+)-/)[1]) - 1] } : {});
  const finalPair = lab.manifest.pairs.filter(pair => pair.scenario === 'S2')[4];
  await lab.run(25 + finalPair.original.arms.findIndex(trial => trial.arm === 'C'));
  const report = lab.report();
  const pairs = report.pairs.filter(pair => pair.scenario === 'S2');
  for (const [i, expected] of ['recorded_refusal', 'recorded_refusal', 'recorded_outcome',
    null, 'outcome_unavailable'].entries()) {
    const conventional = arm(pairs[i], 'C');
    const audit = report.audit.trials.find(trial => trial.trialId === conventional.trialId);
    if (expected === null) {
      assert.deepEqual(audit.issues, [{ status: 'inconsistent', code: 'operator_delay_lifecycle_conflict' }]);
      assert.equal(conventional.supporting, null);
      continue;
    }
    assert.deepEqual(audit.issues, []);
    assert.equal(conventional.validity.status, 'valid');
    assert.equal(conventional.supporting.restoration.status, expected);
    assert.equal(conventional.supporting.restoreOutcome, i === 2 ? 'FAILED' : null);
  }
  assert.equal(report.audit.collectionState, 'reset_blocked');
});

test('S1 monitor references preserve refusal and termination and reject a conflicting source', async t => {
  const lab = fixture(t, (_, { trialId }) => ({ monitor: trialId.includes('p01-') ? ['LOST_OWNERSHIP'] : [] }));
  await lab.run(4);
  const { pairs } = lab.report();
  const first = arm(pairs[0], 'H');
  assert.equal(first.supporting.restoration.status, 'recorded_refusal');
  assert.equal(first.supporting.restoreOutcome, null);
  assert.equal(arm(pairs[1], 'H').supporting.restoration.status, 'monitor_terminated_without_recorded_rollback');
  const path = join(lab.root, first.evidenceRef, 'events.jsonl');
  const records = readFileSync(path, 'utf8').trim().split('\n').map(JSON.parse);
  records.find(event => event.event === 'monitor_report').outcome.deployment_id = 'wrong-owner';
  writeFileSync(path, records.map(record => JSON.stringify(record)).join('\n') + '\n');
  const report = lab.report();
  assert.equal(report.audit.status, 'trial_integrity_issues');
  assert.equal(arm(report.pairs[0], 'H').supporting, null);
  assert.ok(report.audit.trials.find(item => item.trialId === first.trialId).issues.some(issue =>
    issue.code === 'supporting_monitor_source_conflict'));
});

test('tampered, missing and traversal evidence fail closed without modifying input', async t => {
  const lab = fixture(t);
  await lab.run(2);
  const first = lab.report().pairs[0];
  const path = join(lab.root, arm(first, 'H').evidenceRef);
  const csv = join(path, arm(first, 'H').driverRunId, 'requests.csv');
  const original = readFileSync(csv);
  writeFileSync(csv, Buffer.concat([original, Buffer.from('tampered')]));
  const tampered = lab.report();
  assert.equal(tampered.pairs[0].acceptedAttemptId, null);
  assert.ok(tampered.audit.trials.flatMap(trial => trial.artifacts).some(file => file.status === 'corrupted'));
  rmSync(csv);
  assert.ok(lab.report().audit.trials.flatMap(trial => trial.artifacts).some(file => file.status === 'missing'));
  writeFileSync(csv, original);
  const classifierPath = join(path, 'classifier.json');
  const classifier = read(classifierPath);
  classifier.files.requests.sha256 = null;
  write(classifierPath, classifier);
  const unbound = lab.report();
  assert.ok(unbound.audit.trials.flatMap(trial => trial.artifacts).some(file =>
    file.path.endsWith('/requests.csv') && file.status === 'unverifiable'));
  assert.equal(unbound.pairs[0].acceptedAttemptId, null);
  assert.equal(unbound.audit.trials.find(trial => trial.trialId === arm(first, 'H').trialId).classifierReplay, 'unverified');
  rmSync(csv);
  const outside = join(lab.parent, 'outside.csv');
  writeFileSync(outside, original);
  symlinkSync(outside, csv);
  assert.ok(lab.report().audit.trials.flatMap(trial => trial.artifacts).some(file => file.status === 'inconsistent'));
  assert.deepEqual(readFileSync(outside), original);
});

test('rejects conflicting IDs and ledger histories and leaves retained scoped review metric-specific', async t => {
  const lab = fixture(t, (_, { arm: label }) => ({ review: label === 'H' }));
  await lab.run(2);
  assert.equal(lab.report().pairs[0].acceptedAttemptId, null);
  lab.collection.decidePair({ ...review, decision: 'retain' });
  assert.ok(lab.report().pairs[0].acceptedAttemptId);
  const manifestPath = join(lab.root, 'manifest.json');
  const manifest = read(manifestPath);
  manifest.manifest.pairs[1].original.arms[0].trialId = manifest.manifest.pairs[0].original.arms[0].trialId;
  write(manifestPath, manifest);
  assert.equal(lab.report().audit.status, 'blocked');
});

test('a conflicting persisted classification and duplicate ledger start fail closed', async t => {
  const lab = fixture(t);
  await lab.run(2);
  const pair = lab.report().pairs[0];
  const path = join(lab.root, arm(pair, 'H').evidenceRef, 'classifier.json');
  const original = readFileSync(path);
  writeFileSync(path, '{"incomplete":');
  assert.ok(lab.report().audit.trials.flatMap(trial => trial.artifacts).some(file => file.status === 'corrupted'));
  const changed = JSON.parse(original);
  changed.result.accounting.counts.failed++;
  write(path, changed);
  const conflict = lab.report();
  assert.equal(conflict.pairs[0].acceptedAttemptId, null);
  assert.ok(conflict.audit.trials.flatMap(trial => trial.issues).some(issue => issue.code === 'classifier_replay_conflict'));
  const ledger = join(lab.root, 'ledger');
  const first = read(join(ledger, '000001.json'));
  write(join(ledger, '000005.json'), { ...first, sequence: 5 });
  assert.equal(lab.report().audit.status, 'blocked');
});

test('unavailable source provenance and nonconforming environment are distinguished', async t => {
  const lab = fixture(t);
  await lab.run(2);
  assert.equal(lab.report().audit.status, 'provenance_unverifiable');
  writeFileSync(join(lab.root, 'compose.txt'), 'different compose');
  const report = lab.report();
  assert.equal(report.audit.status, 'blocked');
  assert.equal(report.pairs[0].acceptedAttemptId, null);
  assert.ok(report.audit.collectionArtifacts.some(file => file.path === 'compose.txt' && file.status === 'corrupted'));
});

test('clock-bounded overhead stays bounded when client cohort membership is ambiguous', async t => {
  const lab = fixture(t, () => ({ clockWidth: 10n }));
  await lab.run(2);
  const report = lab.report();
  assert.ok(report.pairs[0].acceptedAttemptId);
  const measures = report.scenarios[0].measures;
  assert.equal(measures.failed_requests.numericPairs, 0);
  assert.equal(measures.deployment_overhead.numericPairs, 0);
  assert.equal(measures.deployment_overhead.boundedPairs, 1);
  const bounds = measures.deployment_overhead.examples[0].differenceBoundsNs;
  assert.ok(bounds[0] < 1e9 && bounds[1] > 1e9);
});

test('selected rehearsal arms retain provenance, safety holds and raw evidence without paired analysis', async t => {
  const parent = mkdtempSync(join(tmpdir(), 'wp5-rehearsal-schema-fixture-'));
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  const root = join(parent, 'rehearsal');
  const environment = { ...frozen, project: 'health-aware-workflow-comparison' };
  const manifest = generateRehearsalManifest({ sessionId: 'offline-schema-test', gitRevision, frozen: environment,
    arms: [{ scenario: 'S2', arm: 'C' }, { scenario: 'S3', arm: 'H' }, { scenario: 'S1', arm: 'H' }] });
  initializeCollection(root, manifest, { mode: 'rehearsal' });
  const evidenceRoot = join(root, 'rehearsal-evidence');
  mkdirSync(evidenceRoot);
  writeFileSync(join(root, 'compose.txt'), 'sanitized fixture compose');
  write(join(root, 'preflight.json'), { syntheticSchemaTest: true });
  const readOnly = openCollection(root);
  const collection = openCollection(root, { expectedMode: 'rehearsal' });
  assert.throws(() => openCollection(root, { expectedMode: 'formal' }), /expected mode/);
  assert.throws(() => initializeCollection(join(parent, 'formal'), manifest), /seed/);
  assert.throws(() => openCollection(root, { fixtureRunners: {} }), /Invalid collection mode/);
  assert.throws(() => initializeCollection(root, manifest, { mode: 'rehearsal' }), /EEXIST/);
  await assert.rejects(readOnly.runNext(), /Explicit rehearsal/);
  const formal = generateCollectionManifest({ seed: '01', gitRevision, frozen: environment });
  const formalRoot = join(parent, 'formal');
  initializeCollection(formalRoot, formal);
  assert.throws(() => openCollection(formalRoot, { expectedMode: 'rehearsal' }), /expected mode/);
  assert.throws(() => initializeCollection(join(parent, 'bad-plan'), { ...manifest,
    arms: [manifest.arms[0], manifest.arms[0]] }, { mode: 'rehearsal' }), /Invalid rehearsal manifest/);
  const formalIds = new Set(formal.pairs.flatMap(pair => pair.original.arms.map(arm => arm.trialId)));
  assert.ok(manifest.arms.every(trial => !formalIds.has(trial.trialId)));
  const [first, second, third] = manifest.arms;
  const pathFor = trial => join(evidenceRoot, trial.trialId);
  mkdirSync(pathFor(first));
  await assert.rejects(collection.runNext(), /already exists/);
  rmSync(pathFor(first), { recursive: true });

  // Replay records built by the offline fixture; never call the production runner.
  const event = (sequence, payload) => writeFileSync(join(root, 'ledger', String(sequence).padStart(6, '0') + '.json'),
    JSON.stringify({ sequence, mode: 'rehearsal', manifestHash: readOnly.inspect().manifestHash,
      recordedAt: '2026-11-25T00:00:00.000Z', ...payload }), { flag: 'wx' });
  const start = (sequence, trial) => event(sequence, { type: 'start', trial, evidencePath: pathFor(trial),
    host: hostname(), pid: process.pid });
  start(1, first);
  await assert.rejects(collection.runNext(), /interrupted_or_unresolved/);
  const outcome = syntheticTrial(first.scenario, { ...first, evidenceRoot, frozen: environment }, { failure: true });
  outcome.cleanup = { status: 'failed' };
  outcome.reset = { status: 'failed' };
  outcome.nextArmAllowed = false;
  const outcomeRef = join(pathFor(first), 'summary.json');
  write(outcomeRef, outcome);
  event(2, { type: 'outcome', trialId: first.trialId, startedAt: 1, outcomeRef, outcome });
  await assert.rejects(collection.runNext(), /reset_blocked/);
  assert.throws(() => collection.reconcile({ ...review, operationsSettled: true }), /verified reset/);
  collection.reconcile({ ...review, operationsSettled: true, resetVerified: true });
  assert.equal(collection.inspect().trial.trialId, second.trialId);
  start(4, second);
  collection.reconcile({ ...review, operationsSettled: true, resetVerified: true, aborted: true });
  assert.equal(collection.inspect().trial.trialId, third.trialId);
  assert.throws(() => collection.decidePair({ decision: 'replace' }), /not eligible/);
  const before = snap(root);
  const report = analyzeWorkflowCollection(root);
  assert.equal(report.provenance.mode, 'rehearsal');
  assert.deepEqual(report.pairs, []);
  assert.deepEqual(report.scenarios, []);
  assert.deepEqual(report.rehearsalArms.map(arm => arm.status), ['completed', 'aborted', 'planned']);
  assert.ok(report.rehearsalArms.every(arm => arm.provenance === 'rehearsal' && !arm.accepted));
  assert.equal(report.rehearsalArms[0].safety.nextArmAllowed, false);
  assert.equal(report.rehearsalArms[0].recordedOutcome, 'FAILED');
  assert.equal(report.audit.trials[0].clockVerified, true);
  const target = join(parent, 'report');
  writeWorkflowReports(report, target, { analysisGitRevision: gitRevision, analysisTimestamp: '2026-11-25T00:00:00.000Z' });
  assert.match(readFileSync(join(target, 'summary.md'), 'utf8'), /rehearsal — nonformal evidence/);
  assert.equal(read(join(target, 'rehearsal-arms.json')).mode, 'rehearsal');
  assert.ok(!readdirSync(target).includes('matched-pairs.json'));
  assert.deepEqual(snap(root), before);

  start(6, third);
  collection.reconcile({ ...review, operationsSettled: true, resetVerified: true, aborted: true });
  assert.equal(collection.inspect().status, 'collection_complete');
  await assert.rejects(collection.runNext(), /collection_complete/);

  write(join(root, 'manifest.json'), { mode: 'formal', manifest });
  assert.throws(() => openCollection(root), /seed/);
});

function preflightFailureFixture(t, { deferOutcome = false } = {}) {
  const parent = mkdtempSync(join(tmpdir(), 'wp5-preflight-fixture-'));
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  const root = join(parent, 'collection');
  const environment = { ...frozen, project: 'health-aware-workflow-comparison' };
  const manifest = generateRehearsalManifest({ sessionId: 'pre-driver-test', gitRevision, frozen: environment,
    arms: [{ scenario: 'S3', arm: 'H' }] });
  const [trial] = manifest.arms;
  initializeCollection(root, manifest, { mode: 'rehearsal' });
  writeFileSync(join(root, 'compose.txt'), 'sanitized fixture compose');
  write(join(root, 'preflight.json'), { synthetic: true });
  const collection = openCollection(root, { expectedMode: 'rehearsal' });
  const { manifestHash } = collection.inspect();
  const directory = join(root, 'rehearsal-evidence', trial.trialId);
  if (!deferOutcome) mkdirSync(directory, { recursive: true });
  const { scenario, arm, trialId, driverRunId: runId } = trial;
  const events = [
    { event: 'trial_started', scenario, arm, trialId, runId, frozen: environment },
    { event: 'runner_error', stage: 'PREFLIGHT', reason: 'fixture preflight failure' },
    { event: 'fault_stage_not_reached', reason: 'environment_failure' },
    { event: 'operations_settlement', settled: true },
    { event: 'driver_clock_reconciliation', passed: false }
  ].map((event, i) => ({ ...event, id: trialId + ':' + (i + 1), host_monotonic_ns: String(base + BigInt(i)) }));
  const inputs = { scenario, arm, expectedTargetUrl: environment.proxyUrl, exposureConfirmed: false };
  const result = classifyWorkflowClient(inputs);
  const classifier = { inputs, result, files: Object.fromEntries(
    Object.entries(readWorkload(directory, runId)).map(([key, { value, ...ref }]) => [key, ref])) };
  const summary = {
    scenario, arm, trialId, runId, directory, classifier: 'classifier.json',
    stage: 'STAGE_NOT_REACHED', fault_stage_reason: 'environment_failure', deployment_invocation: null,
    execution: { status: 'incomplete', error: events[1], driver: null, deployment: null, operations_settled: true },
    preparation: { status: 'stage_not_reached', invocation: null, acknowledgment: null },
    workflow: { deployment: 'NOT_INVOKED', restore: null, recovery: result.recovery, monitor_reports: [] },
    validity: { status: 'invalid', issues: ['setup_or_clock_invalid'] },
    cleanup: { status: 'blocked' }, reset: { status: 'unverified' }, nextArmAllowed: false
  };
  const ledger = (sequence, payload) => write(join(root, 'ledger', String(sequence).padStart(6, '0') + '.json'),
    { sequence, manifestHash, mode: 'rehearsal', recordedAt: '2026-11-25T00:00:00.000Z', ...payload });
  const outcomeRef = join(directory, 'summary.json');
  const publish = () => {
    writeFileSync(join(directory, 'events.jsonl'), events.map(event => JSON.stringify(event)).join('\n') + '\n');
    write(join(directory, 'classifier.json'), classifier);
    write(outcomeRef, summary);
    ledger(2, { type: 'outcome', trialId, startedAt: 1, outcomeRef, outcome: summary });
  };
  ledger(1, { type: 'start', trial, evidencePath: directory, pid: process.pid, host: hostname() });
  if (!deferOutcome) publish();
  return { root, parent, collection, directory, runId, summary, events, classifier, publish, trial, environment, ledger };
}

test('actual S3 preflight error preserves the five-event WP5 contract with bounded diagnostics', async t => {
  const lab = preflightFailureFixture(t, { deferOutcome: true });
  let at = base;
  const diagnostic = preflightDiagnostic('stable_public_workload', 1000, {
    http_status: 200, version: 'private body', error_category: 'invalid_json', elapsed_ns: '120'
  }, 'stable_workload_status_and_version', '1.0.0');
  const outcome = await runFormalPostRolloutDegradation({ ...lab.trial, frozen: lab.environment,
    evidenceRoot: join(lab.root, 'rehearsal-evidence') }, {
    now: () => at++,
    waitUntil: () => new Promise(() => {}),
    preflight() { throw Object.assign(new Error('Stable public workload check failed'), { diagnostic }); },
    startDriver() { assert.fail('Driver must not start'); }
  });
  const events = readFileSync(join(lab.directory, 'events.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.deepEqual(events.map(event => event.event), ['trial_started', 'runner_error', 'fault_stage_not_reached',
    'operations_settlement', 'driver_clock_reconciliation']);
  assert.deepEqual(events[1], outcome.execution.error);
  assert.deepEqual(events[1].diagnostic, diagnostic);
  assert.doesNotMatch(JSON.stringify(events[1]), /private body/);
  assert.equal(events[4].passed, false);
  lab.ledger(2, { type: 'outcome', trialId: lab.trial.trialId, startedAt: 1,
    outcomeRef: join(lab.directory, 'summary.json'), outcome });
  const report = analyzeWorkflowCollection(lab.root);
  assert.equal(report.audit.status, 'provenance_unverifiable');
  assert.equal(report.audit.collectionState, 'reset_blocked');
  const [audit] = report.audit.trials;
  assert.equal(audit.classifierReplay, 'not_run_pre_driver');
  assert.equal(audit.clockVerified, false);
  assert.deepEqual(driverFiles(audit).map(file => file.status), ['not_produced', 'not_produced']);
  const [arm] = report.rehearsalArms;
  assert.equal(arm.validity.status, 'invalid');
  assert.equal(arm.accepted, false);
  assert.deepEqual(arm.safety, { cleanup: 'blocked', reset: 'unverified', nextArmAllowed: false });
  assert.equal(Object.keys(arm.metrics).length, 6);
  assert.ok(Object.values(arm.metrics).every(metric => metric.status === 'invalid' &&
    metric.reason === 'preflight_failed_before_driver' && !Object.hasOwn(metric, 'value')));
});

const driverFiles = audit => audit.artifacts.filter(file => /\/(run\.json|requests\.csv)$/.test(file.path));

test('CLI audits an intact pre-Driver invalid attempt both before and after reconciliation', t => {
  const lab = preflightFailureFixture(t);
  for (const reconciled of [false, true]) {
    if (reconciled) lab.collection.reconcile({ ...review, operationsSettled: true, resetVerified: true });
    const before = snap(lab.root);
    const output = join(lab.parent, 'report-' + reconciled);
    const cli = spawnSync(process.execPath, [fileURLToPath(new URL('analyze-workflow-collection.mjs', import.meta.url)),
      'report', lab.root, '--out', output], { encoding: 'utf8' });
    assert.equal(cli.status, 0, cli.stderr);
    const audit = read(join(output, 'integrity.json'));
    assert.equal(audit.status, 'provenance_unverifiable');
    assert.equal(audit.collectionState, reconciled ? 'collection_complete' : 'reset_blocked');
    assert.deepEqual(audit.operatorAnnotations.map(event => event.type), reconciled ? ['reconcile'] : []);
    const [entry] = audit.trials;
    assert.equal(entry.clockVerified, false);
    assert.equal(entry.classifierReplay, 'not_run_pre_driver');
    assert.deepEqual(driverFiles(entry).map(file => file.status), ['not_produced', 'not_produced']);
    const report = analyzeWorkflowCollection(lab.root);
    const [attempt] = report.rehearsalArms;
    assert.equal(attempt.started, true);
    assert.equal(attempt.status, 'completed');
    assert.equal(attempt.recordedOutcome, 'NOT_INVOKED');
    assert.equal(attempt.accepted, false);
    assert.equal(attempt.validity.status, 'invalid');
    assert.deepEqual(attempt.safety, { cleanup: 'blocked', reset: 'unverified', nextArmAllowed: false });
    assert.equal(attempt.supporting, null);
    assert.ok(Object.values(attempt.metrics).every(metric => metric.status === 'invalid' &&
      metric.reason === 'preflight_failed_before_driver' && !Object.hasOwn(metric, 'value')));
    assert.deepEqual(report.pairs, []);
    assert.deepEqual(report.scenarios, []);
    assert.deepEqual(snap(lab.root), before);
  }
});

test('pre-Driver exemption fails closed on lifecycle and artifact contradictions', async t => {
  const cases = [
    ['spawn without notification', lab => { lab.events[2].event = 'driver_spawned'; }, 'missing'],
    ['startup notification', lab => { lab.events[2].event = 'driver_start_notification_received'; }, 'missing'],
    ['insufficient lifecycle', lab => { lab.events.pop(); }, 'missing'],
    ['wrong fault stage', lab => { lab.summary.stage = 'FAULT_ACKNOWLEDGED'; }, 'missing'],
    ['wrong classifier input', lab => { lab.classifier.inputs.arm = 'C'; }, 'missing'],
    ['unsafe classifier path', lab => { lab.classifier.files.run.path = '../run.json'; }, 'missing'],
    ['unexpected unbound Driver artifact', lab => {
      mkdirSync(join(lab.directory, lab.runId));
      write(join(lab.directory, lab.runId, 'run.json'), {});
    }, 'unverifiable'],
    ['symlink', lab => {
      mkdirSync(join(lab.directory, lab.runId));
      symlinkSync(join(lab.directory, 'summary.json'), join(lab.directory, lab.runId, 'run.json'));
    }, 'inconsistent'],
    ['partial started Driver', lab => {
      lab.events[2].event = 'driver_spawned';
      mkdirSync(join(lab.directory, lab.runId));
      writeFileSync(join(lab.directory, lab.runId, 'run.json'), '{}');
      lab.classifier.files.run.sha256 = sha('{}');
    }, 'missing']
  ];
  for (const [name, mutate, expected] of cases) await t.test(name, sub => {
    const lab = preflightFailureFixture(sub);
    mutate(lab);
    lab.publish();
    const report = analyzeWorkflowCollection(lab.root);
    assert.equal(report.audit.status, 'trial_integrity_issues');
    assert.ok(driverFiles(report.audit.trials[0]).some(file => file.status === expected));
    assert.ok(driverFiles(report.audit.trials[0]).every(file => file.status !== 'not_produced'));
    if (name === 'spawn without notification') {
      const out = join(lab.parent, 'integrity-report');
      const cli = spawnSync(process.execPath, [fileURLToPath(new URL('analyze-workflow-collection.mjs', import.meta.url)),
        'report', lab.root, '--out', out], { encoding: 'utf8' });
      assert.equal(cli.status, 1, cli.stderr);
      assert.equal(read(join(out, 'integrity.json')).status, 'trial_integrity_issues');
    }
  });
  await t.test('malformed events', sub => {
    const lab = preflightFailureFixture(sub);
    writeFileSync(join(lab.directory, 'events.jsonl'), 'invalid JSON');
    const report = analyzeWorkflowCollection(lab.root);
    assert.equal(report.audit.status, 'trial_integrity_issues');
    assert.ok(report.audit.trials[0].artifacts.some(file => file.status === 'corrupted'));
    assert.ok(driverFiles(report.audit.trials[0]).every(file => file.status === 'missing'));
  });
});

test('WP5 keeps a certified late recovery and insufficient primary evidence separate', async t => {
  const lab = fixture(t, scenario => scenario === 'S3' ? { restoreAt: 82, incompletePrimary: true } : {});
  await lab.run(34);
  const report = lab.report();
  const item = arm(report.pairs.find(pair => pair.scenario === 'S3'), 'H');
  assert.equal(item.supporting.clientRecovery.status, 'insufficient_evidence');
  assert.equal(item.supporting.lateRecovery.status, 'late_recovery_observed');
  assert.equal(item.supporting.lateRecovery.primaryAbsenceEstablished, false);
  assert.equal(item.metrics.recovery_success.status, 'insufficient_evidence');
  assert.equal(item.metrics.recovery_time.status, 'insufficient_evidence');
  assert.equal(Object.hasOwn(item.metrics.recovery_time, 'value'), false);
  const target = join(lab.parent, 'late-report');
  writeWorkflowReports(report, target, { analysisGitRevision: gitRevision, analysisTimestamp: '2026-11-25T00:00:00.000Z' });
  const persisted = arm(read(join(target, 'inventory.json')).find(pair => pair.scenario === 'S3'), 'H');
  assert.deepEqual(persisted.supporting.clientRecovery, item.supporting.clientRecovery);
  assert.deepEqual(persisted.supporting.lateRecovery, item.supporting.lateRecovery);
  assert.deepEqual(persisted.metrics.recovery_time, item.metrics.recovery_time);
});
