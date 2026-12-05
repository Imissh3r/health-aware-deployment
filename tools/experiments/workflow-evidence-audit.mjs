import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { isDeepStrictEqual as equal } from 'node:util';
import { collectionEvidenceDirectory, openCollection, validateCollectionPlan } from './formal-collection.mjs';
import { controllerResult, driverLifecycle, preflightDiagnostic, readWorkload } from './run-formal-healthy-release.mjs';
import { canonical, identity, isDigest, parseRecord, readVerified } from './provenance-records.mjs';
import { validateObservationScope, verifyDispatchGate, verifyEnvironmentEpoch } from './provenance-admission.mjs';
import { verifyCommittedLedger } from './provenance-receipts.mjs';
import { indexIdentity, verifyFixtureArtifacts, verifyPartialRunnerSeal, verifyRunnerSeal } from './provenance-seal.mjs';
import { inspectApprovedTrialContract } from './provenance-contract.mjs';
import { openApprovedCollection } from './verified-collection-bootstrap.mjs';
import { classifyWorkflowClient } from './workflow-client-classifier.mjs';
import { validateObserverBinding } from './production-database-observation.mjs';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const decoder = new TextDecoder('utf-8', { fatal: true });
const digest = /^[a-f0-9]{64}$/;
const trialStamp = /^\d+$/;
const windowNs = 60_000_000_000n;

export function inside(parent, path) {
  const rel = relative(parent, path);
  return rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel);
}

function entry(root, path) {
  const target = resolve(root, path);
  if (!inside(root, target)) throw new Error('path_outside_collection');
  let current = root;
  const parts = relative(root, target).split(sep).filter(Boolean);
  for (const part of parts) {
    current = join(current, part);
    const stat = lstatSync(current, { throwIfNoEntry: false });
    if (!stat) return null;
    if (stat.isSymbolicLink() || (!stat.isFile() && !stat.isDirectory())) throw new Error('unsafe_evidence_path');
    if (current === target) return stat;
    if (!stat.isDirectory()) throw new Error('invalid_evidence_parent');
  }
  return lstatSync(root);
}

function artifact(root, path, audit, parse = null, expected = null, verifiedBytes) {
  let bytes;
  let sha256;
  let status;
  try {
    const file = verifiedBytes ? null : entry(root, path);
    if (verifiedBytes ? !verifiedBytes.has(path) : !file) status = 'missing';
    else if (!verifiedBytes && !file.isFile()) status = 'inconsistent';
    else {
      bytes = verifiedBytes ? verifiedBytes.get(path) : readFileSync(join(root, path));
      sha256 = hash(bytes);
      status = expected === null ? 'unverifiable' : sha256 === expected ? 'verified' : 'corrupted';
    }
  } catch {
    status = 'inconsistent';
  }
  const record = { path, status, ...(sha256 && { sha256 }) };
  audit.push(record);
  if (!bytes || status === 'corrupted') return undefined;
  try { return parse ? parse(decoder.decode(bytes)) : bytes; }
  catch { record.status = 'corrupted'; return undefined; }
}

function jsonl(text) {
  return text.trimEnd().split('\n').map(line => JSON.parse(line));
}

function inventory(manifest, events) {
  const pairs = (manifest.pairs ?? []).map(pair => ({
    scenario: pair.scenario, pairId: pair.pairId, plannedOrder: pair.plannedOrder,
    attempts: [{ ...pair.original, disposition: 'current' }]
  }));
  const attempts = new Map(pairs.map(pair => [pair.attempts[0].attemptId, pair]));
  const arms = new Map();
  function add(attempt) {
    attempt.arms = attempt.arms.map(trial => ({ ...trial, status: 'planned', history: [] }));
    for (const arm of attempt.arms) arms.set(arm.trialId, arm);
  }
  for (const pair of pairs) add(pair.attempts[0]);
  const rehearsal = manifest.purpose === 'rehearsal' ? { arms: manifest.arms } : null;
  if (rehearsal) add(rehearsal);
  for (const event of events) {
    if (event.type === 'final_closure') continue;
    if (event.type === 'pair_decision') {
      const pair = attempts.get(event.attemptId);
      const previous = pair.attempts.at(-1);
      previous.decision = { sequence: event.sequence, decision: event.decision,
        invalidTrialId: event.invalidTrialId ?? null, adjudicatedValidity: event.adjudicatedValidity ?? null,
        rerunOf: event.rerunOf ?? [] };
      previous.disposition = event.decision === 'replace' ? 'superseded' : 'retained_for_review';
      if (event.decision === 'replace') {
        const round = previous.round + 1;
        const attemptId = pair.pairId + '-r0' + round;
        const attempt = { round, attemptId, disposition: 'current', arms: previous.arms.map(arm => {
          const trialId = attemptId + '-' + arm.arm;
          return { scenario: arm.scenario, pairId: pair.pairId, position: arm.position,
            arm: arm.arm, round, attemptId, trialId, driverRunId: trialId + '-driver' };
        }) };
        add(attempt);
        pair.attempts.push(attempt);
        attempts.set(attemptId, pair);
      }
      continue;
    }
    const arm = arms.get(event.trial?.trialId ?? event.trialId);
    arm.history.push({ sequence: event.sequence, type: event.type });
    if (event.type === 'start') {
      arm.status = 'started';
      arm.start = event;
    } else if (event.type === 'interrupted') {
      arm.status = 'interrupted';
      arm.interruption = event;
    }
    else if (event.type === 'preflight_blocked') arm.status = 'preflight_blocked';
    else if (event.type === 'outcome' || (event.type === 'reconcile' && event.outcome)) {
      arm.status = 'completed';
      arm.terminal = event;
    } else if (event.type === 'reconcile') {
      arm.reconciled = true;
      if (event.aborted) arm.status = 'aborted';
      else if (!arm.start) arm.status = 'planned';
    }
    if (event.type === 'reconcile') arm.reconciled = true;
  }
  return { pairs, rehearsalArms: rehearsal?.arms ?? [] };
}

function validOperatorLifecycle(events, index, primary, summary, approvedModern = false) {
  const types = ['operator_delay_scheduled', 'operator_delay_expired', 'operator_delay_wait_failed',
    'operator_restore_not_invoked', 'operator_restore_invoked', 'operator_restore_returned'];
  const lifecycle = events.filter(event => types.includes(event.event));
  // Both evidence contracts permit only one operator-delay schedule per trial.
  if (lifecycle.filter(event => event.event === 'operator_delay_scheduled').length > 1) return false;
  const modern = approvedModern || lifecycle.some(event => event.event === 'operator_delay_expired' ||
    event.event === 'operator_delay_wait_failed' || event.schedule_id != null || event.expiry_id != null ||
    (event.event === 'operator_delay_scheduled' && event.deployment_id != null));
  if (!modern || lifecycle.length === 0) return true;

  // The runner admits at most one conventional alert and schedules one action
  // per trial. A second schedule or a detached action is therefore ambiguous.
  const byType = types.map(type => lifecycle.filter(event => event.event === type));
  if (byType.some(records => records.length > 1)) return false;
  const [[schedule], [expiry], [failedWait], [refusal], [invocation], [returned]] = byType;
  if (!schedule || Boolean(expiry) === Boolean(failedWait) || Boolean(refusal) === Boolean(invocation)) return false;

  const deployment = events.find(event => event.event === 'deployment_returned')?.outcome;
  const alert = index.get(schedule.alert_id);
  const due = schedule.due_monotonic_ns;
  const stamp = event => BigInt(event.host_monotonic_ns);
  if (alert?.event !== 'external_alert' || deployment?.status !== 'SWITCHED' ||
      typeof deployment.deployment_id !== 'string' || !deployment.deployment_id.trim() ||
      schedule.deployment_id !== deployment.deployment_id || schedule.delay_ms !== 10_000 ||
      !trialStamp.test(due ?? '') || BigInt(due) - stamp(alert) !== 10_000_000_000n ||
      stamp(schedule) < stamp(alert) || !trialStamp.test(primary?.cutoff_ns ?? '')) return false;

  const cutoff = BigInt(primary.cutoff_ns);
  const wait = expiry ?? failedWait;
  const action = refusal ?? invocation;
  const attributed = event => event.post_cutoff_action === (stamp(event) >= cutoff) &&
    event.after_primary_cutoff === event.post_cutoff_action;
  if (![wait, action].every(event => event.schedule_id === schedule.id &&
      event.alert_id === alert.id && event.deployment_id === schedule.deployment_id &&
      event.due_monotonic_ns === due && attributed(event)) ||
      stamp(wait) < stamp(schedule) || stamp(action) < stamp(wait)) return false;

  const offset = stamp(wait) - BigInt(due);
  if (expiry ? offset < 0n || wait.completion_minus_due_ns !== String(offset)
    : !['cancelled', 'wait_failed', 'premature_completion', 'settlement_deadline'].includes(wait.reason) ||
      (wait.reason === 'premature_completion' && (offset >= 0n || wait.completion_minus_due_ns !== String(offset)))) return false;
  if ((action.expiry_id ?? null) !== (expiry?.id ?? null)) return false;
  if (refusal) return !returned;
  if (!expiry) return false;

  const settlement = events.find(event => event.event === 'operations_settlement');
  if (trialStamp.test(settlement?.deadline_ns ?? '') && stamp(invocation) >= BigInt(settlement.deadline_ns)) return false;
  if (!returned) return settlement?.settled === false && summary?.execution?.operations_settled === false;
  return returned.action_id === invocation.id && returned.expiry_id === expiry.id &&
    returned.deployment_id === schedule.deployment_id && attributed(returned) && stamp(returned) >= stamp(invocation);
}

function verifyEventSources(index, issue, summary) {
  const events = [...index.values()];
  const probes = events.filter(event => event.event === 'external_probe');
  const primary = events.find(event => event.event === 'fault_write_acknowledged' && event.cutoff_ns != null) ??
    events.find(event => event.event === 'deployment_invoked');
  if (!validOperatorLifecycle(events, index, primary, summary)) {
    issue('inconsistent', 'operator_delay_lifecycle_conflict');
  }
  const requirements = {
    external_alert: [500, '2.0.0'],
    candidate_externally_verified: [200, '2.0.0'],
    external_restoration_verified: [200, '1.0.0']
  };
  for (const event of index.values()) {
    if (event.event === 'runner_error' && event.diagnostic != null) {
      const info = event.diagnostic;
      const check = {
        stable_public_workload: [1000, 'stable_workload_status_and_version', '1.0.0', 200],
        candidate_health: [1500, 'candidate_health_readiness_and_workload', null, 200],
        candidate_readiness: [1500, 'candidate_health_readiness_and_workload', null, 200],
        candidate_workload: [1500, 'candidate_health_readiness_and_workload', '2.0.0', 200],
        proxy_binding: [10_000, 'frozen_proxy_binding', null, null],
        stable_routing: [null, 'unowned_frozen_stable_route', null, null],
        candidate_fault_flag: [10_000, 'candidate_fault_absent', null, null],
        candidate_checks_command: [10_000, ['candidate_checks_command_success', 'candidate_check_output_parseable',
          'candidate_health_readiness_and_workload'], null, null]
      };
      const contract = Object.hasOwn(check, info.check) ? check[info.check] : null;
      if (!contract || ![contract[1]].flat().includes(info.failed_predicate) ||
          !equal(info, preflightDiagnostic(info.check, contract[0], {
            http_status: info.actual_http_status, version: info.actual_version, elapsed_ns: info.elapsed_ns,
            error_category: info.error_category
          }, info.failed_predicate, contract[2], contract[3]))) {
        issue('inconsistent', 'runner_diagnostic_source_conflict');
      }
    }
    for (const key of ['source_sample_ids', 'sample_ids', 'source_sample_id', 'source_event_id', 'action_id',
      'alert_id', 'write_start_id', 'detection_event_id', 'fault_confirmation_id', 'deployment_event_id']) {
      const ids = ['source_sample_ids', 'sample_ids'].includes(key) ? event[key] ?? [] : [event[key]];
      if (!Array.isArray(ids) || ids.some(id => id != null && !index.has(id))) issue('inconsistent', 'unlinked_derived_event');
    }
    const expected = Object.hasOwn(requirements, event.event) ? requirements[event.event] : null;
    if (expected) {
      const ids = event.source_sample_ids ?? event.sample_ids;
      const start = probes.findIndex(probe => probe.id === ids?.[0]);
      const streak = start < 0 ? [] : probes.slice(start, start + 3);
      if (ids?.length !== 3 || streak.length !== 3 || !streak.every((sample, i) =>
        sample.id === ids[i] && sample.observation?.http_status === expected[0] &&
        sample.observation?.version === expected[1]) || streak[2].host_monotonic_ns !== event.host_monotonic_ns) {
        issue('inconsistent', 'external_streak_source_conflict');
      }
    }
    if (event.event === 'fault_independently_confirmed') {
      const samples = event.source_sample_ids?.map(id => index.get(id)) ?? [];
      const expected = new Map([['/api/work', 500], ['/health', 200], ['/ready', 200]]);
      if (samples.length !== 3 || new Set(samples.map(sample => sample?.path)).size !== 3 ||
          samples.some(sample => sample?.event !== 'direct_candidate_precondition_probe' ||
            sample.source_clock_correlated !== true || !expected.has(sample.path) ||
            sample.observation?.http_status !== expected.get(sample.path) ||
            (sample.path === '/api/work' && sample.observation.version !== '2.0.0')) ||
          samples.at(-1)?.host_monotonic_ns !== event.host_monotonic_ns) {
        issue('inconsistent', 's2_fault_precondition_source_conflict');
      }
    }
    if (event.event === 'operator_restore_invoked') {
      const alert = index.get(event.alert_id);
      if (alert?.event !== 'external_alert' || !trialStamp.test(event.due_monotonic_ns ?? '') ||
          BigInt(event.due_monotonic_ns) - BigInt(alert.host_monotonic_ns) !== 10_000_000_000n ||
          BigInt(event.host_monotonic_ns) < BigInt(event.due_monotonic_ns)) {
        issue('inconsistent', 'operator_delay_source_conflict');
      }
    }
    if (event.event === 'trigger_admission_closed' && event.reason === 'driver_exit') {
      const exit = index.get(event.source_event_id);
      if (exit?.event !== 'driver_finished' || BigInt(event.host_monotonic_ns) < BigInt(exit.host_monotonic_ns)) {
        issue('inconsistent', 'trigger_admission_source_conflict');
      }
    }
    if (event.event === 'monitor_stop_requested') {
      const close = index.get(event.source_event_id);
      if (close?.event !== 'trigger_admission_closed' ||
        BigInt(event.host_monotonic_ns) < BigInt(close.host_monotonic_ns)) issue('inconsistent', 'trigger_admission_source_conflict');
    }
    if (event.event === 'monitor_worker_admission_closed' &&
      (!trialStamp.test(event.outcome?.occurred_monotonic_ns ?? '') ||
       BigInt(event.outcome.occurred_monotonic_ns) > BigInt(event.host_monotonic_ns))) {
      issue('inconsistent', 'trigger_admission_source_conflict');
    }
    if (['monitor_third_failure', 'monitor_locked_confirmation', 'automatic_restore_started'].includes(event.event)) {
      const source = index.get(event.source_event_id);
      const marker = event.event === 'monitor_third_failure' ? 'third_qualifying_failure' : 'locked_degradation_confirmed';
      if (source?.event !== 'monitor_timing_received' || source.marker?.event !== marker ||
          source.marker.occurred_monotonic_ns !== event.host_monotonic_ns ||
          BigInt(source.host_monotonic_ns) < BigInt(event.host_monotonic_ns)) {
        issue('inconsistent', 'monitor_occurrence_source_conflict');
      }
    }
  }
}

// The S3 runner publishes exactly these records when its initial preflight throws.
// Any additional record needs its ordinary artifact checks, even without startup IPC.
function preDriverFailure(trial, summary, classifier, events, paths) {
  if (trial.scenario !== 'S3' || trial.terminal?.type !== 'outcome' ||
      trial.terminal.startedAt !== trial.start.sequence || events.length !== 5) return false;
  const [start, failure, stage, settlement, clock] = events;
  const execution = summary?.execution;
  const input = classifier.inputs;
  const result = classifier.result;
  return summary?.validity?.status === 'invalid' && summary.stage === 'STAGE_NOT_REACHED' &&
    summary.fault_stage_reason === 'environment_failure' && summary.workflow?.deployment === 'NOT_INVOKED' &&
    summary.deployment_invocation === null && summary.origin == null && summary.fault_write_started == null &&
    summary.preparation?.status === 'stage_not_reached' && summary.preparation.invocation === null &&
    summary.preparation.acknowledgment === null && summary.workflow.restore === null &&
    summary.workflow.restore_outcome == null && summary.workflow.alert == null &&
    summary.workflow.locked_confirmation == null && summary.workflow.monitor_execution == null &&
    summary.reset?.status === 'unverified' && summary.nextArmAllowed === false &&
    execution?.status === 'incomplete' && execution.driver === null && execution.deployment === null &&
    execution.operations_settled === true && equal(execution.error, failure) &&
    start.event === 'trial_started' && failure.event === 'runner_error' && failure.stage === 'PREFLIGHT' &&
    typeof failure.reason === 'string' && failure.reason.length > 0 &&
    stage.event === 'fault_stage_not_reached' && stage.reason === summary.fault_stage_reason &&
    settlement.event === 'operations_settlement' && settlement.settled === true &&
    clock.event === 'driver_clock_reconciliation' && clock.passed === false &&
    events.every((event, i) => i === 0 || BigInt(event.host_monotonic_ns) >= BigInt(events[i - 1].host_monotonic_ns)) &&
    input?.arm === trial.arm && input.scenario === trial.scenario && input.expectedTargetUrl === start.frozen.proxyUrl &&
    input.origin == null && input.deployment == null && input.faultWriteStarted == null && input.restore == null &&
    input.intervention == null && input.externalVerification == null && input.prevention?.rejected == null &&
    input.prevention?.stableContinuity == null && input.exposureConfirmed === false &&
    result?.scenario === trial.scenario && result.arm === trial.arm && result.runId === null && result.trace?.clock === null &&
    result.requestIntegrity?.status === 'unavailable' && result.accounting?.completeness === 'insufficient' &&
    !result.accounting.counts && equal(summary.workflow.recovery, {
      primary: result.recovery?.primary, late: result.recovery?.late
    }) && result.recovery?.primary?.status === 'insufficient_evidence' &&
    result.recovery.primary.milestone === null && result.recovery.late?.milestone === null &&
    paths.every(([key, path]) => {
      const ref = classifier.files?.[key];
      return ref?.path === path && ref.sha256 === null && typeof ref.error === 'string' && ref.error.startsWith('ENOENT:');
    });
}

const rollbackOutcomes = new Set(['ROLLED_BACK', 'ROLLBACK_FAILED', 'FINALIZATION_FAILED']);

function supportingSources(trial, workflow, index, issue) {
  const events = [...index.values()];
  const alert = workflow.alert;
  const locked = workflow.locked_confirmation ?? (trial.scenario === 'S2' ? workflow.restore : null);
  const detection = trial.arm === 'H' ? locked : alert;
  if (detection && (trial.arm === 'C' ? detection.event !== 'external_alert'
    : !['monitor_locked_confirmation', 'automatic_restore_started'].includes(detection.event))) {
    issue('inconsistent', 'supporting_detection_source_conflict');
  }
  if (workflow.detection?.event_id != null && workflow.detection.event_id !== detection?.id) {
    issue('inconsistent', 'supporting_detection_source_conflict');
  }
  if (alert && ((alert.source_sample_id != null && alert.source_sample_id !== alert.source_sample_ids?.at(-1)) ||
      (alert.recorded_monotonic_ns != null && (!trialStamp.test(alert.recorded_monotonic_ns) ||
       BigInt(alert.recorded_monotonic_ns) < BigInt(alert.host_monotonic_ns))))) {
    issue('inconsistent', 'supporting_alert_source_conflict');
  }
  if (trial.arm === 'C') {
    const returned = workflow.restore_outcome;
    const deployment = events.find(event => event.event === 'deployment_returned')?.outcome;
    const owner = deployment?.status === 'SWITCHED' ? deployment.deployment_id : null;
    const wrongOwner = events.some(event => event.event === 'operator_restore_invoked' &&
      (typeof owner !== 'string' || owner.trim() === '' || event.deployment_id !== owner));
    if (wrongOwner || (returned?.outcome && (returned.event !== 'operator_restore_returned' ||
        workflow.restore?.event !== 'operator_restore_invoked' || returned.action_id !== workflow.restore.id ||
        (returned.outcome.deployment_id != null && returned.outcome.deployment_id !== workflow.restore.deployment_id) ||
        BigInt(returned.host_monotonic_ns) < BigInt(workflow.restore.host_monotonic_ns)))) {
      issue('inconsistent', 'supporting_restore_source_conflict');
    }
    return { detection, receiptNs: alert?.recorded_monotonic_ns ?? null, returned };
  }

  const reports = events.filter(event => event.event === 'monitor_report');
  const declared = trial.scenario === 'S1' ? workflow.monitor_outcomes : workflow.monitor_reports;
  const expected = trial.scenario === 'S1' ? reports.map(event => ({ id: event.id, status: event.outcome?.status })) : reports;
  const monitor = events.find(event => event.event === 'monitor_invoked');
  const owner = events.find(event => event.event === 'deployment_returned')?.outcome?.deployment_id;
  const worker = events.filter(event => event.event === 'monitor_worker_status').at(-1);
  if (!equal(declared ?? [], expected) || reports.some(event =>
    !owner || monitor?.deployment_id !== owner || event.outcome?.deployment_id !== owner ||
    typeof event.outcome?.status !== 'string' || BigInt(event.host_monotonic_ns) < BigInt(monitor.host_monotonic_ns) ||
    (rollbackOutcomes.has(event.outcome.status) && workflow.restore &&
      (workflow.restore.deployment_id !== owner ||
       BigInt(event.host_monotonic_ns) < BigInt(workflow.restore.host_monotonic_ns))))) {
    issue('inconsistent', 'supporting_monitor_source_conflict');
  }
  if ((worker && (!monitor || monitor.deployment_id !== owner ||
      BigInt(worker.host_monotonic_ns) < BigInt(monitor.host_monotonic_ns))) ||
      (workflow.monitor_status && !equal(workflow.monitor_status, worker))) {
    issue('inconsistent', 'supporting_monitor_termination_conflict');
  }
  return { detection, receiptNs: index.get(detection?.source_event_id)?.host_monotonic_ns ?? null,
    reports, worker, monitor };
}

function auditTrial(root, prefix, trial, { frozen, gitRevision }, verifiedBytes) {
  const artifacts = [];
  const issues = [];
  const readArtifact = (path, audit, parser, expected) => artifact(root, path, audit, parser, expected, verifiedBytes);
  const parse = (file, parser = JSON.parse) => readArtifact(join(prefix, file), artifacts, parser);
  const summary = parse('summary.json');
  const classifier = parse('classifier.json');
  const records = parse('events.jsonl', jsonl);
  const eventIndex = new Map();
  const issue = (status, code) => issues.push({ status, code });
  if (trial.terminal && summary && (!equal(summary, trial.terminal.outcome) || summary.classifier !== 'classifier.json')) {
    issue('inconsistent', 'summary_ledger_conflict');
  }
  if (records) {
    for (const [index, event] of records.entries()) {
      if (event?.id !== trial.trialId + ':' + (index + 1) ||
          typeof event.event !== 'string' || !trialStamp.test(event.host_monotonic_ns ?? '')) {
        issue('inconsistent', 'event_identity_or_clock');
        break;
      }
      eventIndex.set(event.id, event);
    }
    const start = records[0];
    if (start?.event !== 'trial_started' || start.trialId !== trial.trialId ||
        start.runId !== trial.driverRunId || start.arm !== trial.arm || start.scenario !== trial.scenario ||
        !frozen || !['project', 'proxyUrl', 'stableConfigSha256', 'environmentFingerprint']
          .every(key => start.frozen?.[key] === frozen[key])) issue('inconsistent', 'runner_start_identity');
  }
  const reference = (actual, code) => {
    if (!actual) return;
    const event = eventIndex.get(actual.id);
    if (!event || !Object.entries(actual).every(([key, value]) => equal(event[key], value))) {
      issue('inconsistent', code);
    }
  };
  if (records && summary) {
    for (const event of [summary.origin, summary.reset?.event, summary.cleanup?.event, summary.workflow?.alert,
      summary.workflow?.restore, summary.workflow?.restore_outcome, summary.observer?.stable_verification,
      summary.observer?.verification, summary.preparation?.acknowledgment, summary.preparation?.confirmation,
      summary.deployment_invocation, summary.fault_write_started, summary.candidate_verified,
      summary.workflow?.locked_confirmation, summary.workflow?.third_failure, summary.execution?.error,
      summary.trigger_admission_closure, summary.driver_lifecycle ? summary.execution?.driver ?? summary.driver : null
    ]) reference(event, 'summary_event_conflict');
    verifyEventSources(eventIndex, issue, summary);
    const deployment = [...eventIndex.values()].find(event => event.event === 'deployment_returned');
    if (deployment) {
      if (deployment.outcome?.status && deployment.outcome.status !== summary.workflow?.deployment) {
        issue('inconsistent', 'deployment_summary_conflict');
      }
      const stdout = readArtifact(join(prefix, 'deployment.stdout.log'), artifacts, text => text);
      readArtifact(join(prefix, 'deployment.stderr.log'), artifacts);
      if (stdout !== undefined) {
        const execution = deployment.execution ?? deployment;
        const decoded = controllerResult({ stdout, exitCode: trial.scenario === 'S1' ? execution.exitCode : execution.exit_code,
          signal: execution.signal,
          timedOut: execution.timed_out }, trial.arm);
        if (!equal(decoded, deployment.outcome ?? null)) issue('inconsistent', 'controller_stdout_conflict');
      }
    }
  }
  const input = classifier?.inputs;
  if (input && records) {
    for (const event of [input.origin, input.deployment, input.faultWriteStarted, input.restore,
      input.intervention, input.externalVerification, input.prevention?.rejected, input.prevention?.stableContinuity]) {
      reference(event, 'classifier_event_conflict');
    }
    const primary = input.origin;
    const originKind = trial.scenario === 'S3' ? 'fault_write_acknowledged' : 'deployment_invoked';
    if (primary && (primary.event !== originKind || !trialStamp.test(primary.host_monotonic_ns ?? '') ||
        !trialStamp.test(primary.cutoff_ns ?? '') ||
        BigInt(primary.cutoff_ns) - BigInt(primary.host_monotonic_ns) !== windowNs)) issue('inconsistent', 'incorrect_primary_origin_or_cutoff');
    if ((primary?.id ?? null) !== (summary?.origin?.id ?? null) && summary) issue('inconsistent', 'classifier_origin_conflict');
    if (trial.scenario === 'S2' && primary && (!primary.fault_confirmation_id ||
      summary?.preparation?.confirmation?.id !== primary.fault_confirmation_id ||
      !eventIndex.has(primary.fault_confirmation_id))) issue('inconsistent', 's2_fault_precondition_unlinked');
    if (summary?.workflow?.restore?.id !== input.restore?.id) issue('inconsistent', 'classifier_restore_conflict');
    const restoreKind = trial.arm === 'H' ? 'automatic_restore_started' : 'operator_restore_invoked';
    if (input.restore && (input.restore.event !== restoreKind || input.restore.role !== 'normal_workflow_restore')) {
      issue('inconsistent', 'non_workflow_restore_attribution');
    }
  }

  let workload;
  let result;
  let clockVerified = false;
  let earlyCleanup = false;
  let driverNotProduced = false;
  const trialFiles = verifiedBytes ? [...verifiedBytes.keys()].filter(path =>
    path.startsWith(prefix + '/') && !path.slice(prefix.length + 1).includes('/'))
    .map(path => path.slice(prefix.length + 1)).sort() : entry(root, prefix)?.isDirectory() ? readdirSync(join(root, prefix)).sort() : [];
  const sources = records && summary?.workflow && supportingSources(trial, summary.workflow, eventIndex, issue);
  if (classifier) {
    const paths = [['run', join(trial.driverRunId, 'run.json')], ['requests', join(trial.driverRunId, 'requests.csv')]];
    const preflightFailure = issues.length === 0 && preDriverFailure(trial, summary, classifier, [...eventIndex.values()], paths);
    const driverArtifacts = [];
    let canRead = true;
    for (const [key, path] of paths) {
      const ref = classifier.files?.[key];
      if (ref?.path !== path) {
        issue('inconsistent', 'workload_path_conflict');
        canRead = false;
        continue;
      }
      const expected = typeof ref.sha256 === 'string' && digest.test(ref.sha256) ? ref.sha256 : null;
      if (!readArtifact(join(prefix, path), driverArtifacts, null, expected) || !expected) canRead = false;
    }
    if (summary?.execution?.error?.stage === 'PREFLIGHT') {
      const executionLogs = trialFiles.filter(file => /^(driver|deployment|monitor)\.(stdout|stderr)\.log$/.test(file));
      for (const file of executionLogs.filter(file => file.startsWith('deployment.'))) {
        readArtifact(join(prefix, file), artifacts);
      }
      const contradictory = executionLogs.length > 0 || driverArtifacts.some(file => file.status !== 'missing');
      if (contradictory) issue('inconsistent', 'pre_driver_artifact_conflict');
      driverNotProduced = preflightFailure && !contradictory;
      if (driverNotProduced) for (const file of driverArtifacts) {
        file.status = 'not_produced';
        file.reason = 'preflight_failed_before_driver';
      }
    }
    artifacts.push(...driverArtifacts);
    if (canRead) {
      workload = readWorkload(join(root, prefix), trial.driverRunId,
        verifiedBytes && (path => verifiedBytes.get(join(prefix, path))));
      if (Object.entries(workload).some(([key, file]) => file.sha256 !== classifier.files[key].sha256)) {
        issue('corrupted', 'driver_evidence_changed_during_audit');
        workload = undefined;
      }
    }
    if (workload && Object.values(workload).some(({ error }) => error)) issue('corrupted', 'invalid_driver_format');
    else if (workload && (workload.run.value?.run_id !== trial.driverRunId ||
      input?.arm !== trial.arm || input.scenario !== trial.scenario ||
      input.expectedTargetUrl !== frozen?.proxyUrl)) issue('inconsistent', 'classifier_identity_or_target');
    else if (workload) {
      const run = workload.run.value;
      if (!/^[a-f0-9]{40}$/.test(run.git?.commit ?? '') ||
          !['clean', 'dirty'].includes(run.git?.working_tree)) issue('unverifiable', 'driver_git_provenance_unavailable');
      else if (run.git.commit !== gitRevision || run.git.working_tree !== 'clean') {
        issue('inconsistent', 'driver_git_provenance_conflict');
      }
      const args = { ...input, run, requests: workload.requests.value };
      const log = [...eventIndex.values()];
      const notifications = log.filter(event => event.event === 'driver_start_notification_received');
      const reconciliations = log.filter(event => event.event === 'driver_clock_reconciliation');
      clockVerified = notifications.length === 1 && reconciliations.length === 1 &&
        reconciliations[0].passed === true && notifications[0].payload?.event === 'driver_start' &&
        notifications[0].payload.run_id === trial.driverRunId &&
        ['source', 'version', 'start_before_ns', 'start_after_ns'].every(key =>
          run.clock_alignment?.[key] !== undefined &&
          run.clock_alignment[key] === notifications[0].payload?.clock_alignment?.[key]);
      try {
        const derive = intervention => {
          const replay = classifyWorkflowClient({ ...args, ...intervention });
          if (classifier.supportingPreFaultInputs) {
            const expected = { ...input, recoveryApplicable: false };
            if (trial.scenario !== 'S3' || input.origin || !equal(classifier.supportingPreFaultInputs, expected)) {
              throw new Error('Conflicting pre-fault classifier inputs');
            }
            replay.candidate = classifyWorkflowClient({ ...args, ...expected, ...intervention }).candidate;
          }
          return replay;
        };
        const replay = derive({});
        if (!equal(replay, classifier.result)) issue('inconsistent', 'classifier_replay_conflict');
        else if (summary?.driver_lifecycle && !equal(summary.driver_lifecycle,
          driverLifecycle(replay, summary.execution?.driver ?? summary.driver))) {
          issue('inconsistent', 'driver_lifecycle_summary_conflict');
        }
        else if ((summary?.workflow?.recovery && !equal(summary.workflow.recovery, replay.recovery)) ||
          (summary?.workflow?.prevention && !equal(summary.workflow.prevention, replay.prevention))) {
          issue('inconsistent', 'summary_classifier_conflict');
        } else {
          const cleanup = log.filter(event => ['cleanup_restore_started', 'cleanup_restore_invoked',
            'cleanup_fault_clear_invoked', 'manual_intervention', 'emergency_intervention'].includes(event.event)).sort((a, b) =>
            BigInt(a.host_monotonic_ns) < BigInt(b.host_monotonic_ns) ? -1 : 1)[0];
          earlyCleanup = Boolean(cleanup && replay.window &&
            BigInt(cleanup.host_monotonic_ns) < BigInt(replay.window.cutoff[0]));
          result = cleanup && replay.trace.drainEnd &&
            BigInt(cleanup.host_monotonic_ns) < BigInt(replay.trace.drainEnd[1])
            ? derive({ intervention: cleanup }) : replay;
        }
      } catch {
        issue('inconsistent', 'classifier_replay_failed');
      }
    }
  }
  for (const file of trialFiles.filter(file => /\.(stdout|stderr)\.log$/.test(file) && !file.startsWith('deployment.'))) {
    readArtifact(join(prefix, file), artifacts);
  }
  return { artifacts, issues, summary, result, clockVerified, earlyCleanup, driverNotProduced, sources,
    eventIndex, requests: workload?.requests.value };
}

export function auditWorkflowCollection(directory, { verifiedLedger, verifiedTrials, approvedReplay = false } = {}) {
  const root = realpathSync(directory);
  const artifacts = [];
  const issues = [];
  const ledgerBytes = verifiedLedger && new Map([
    ['manifest.json', verifiedLedger.manifest],
    ...verifiedLedger.records.map((bytes, index) => ['ledger/' + String(index + 1).padStart(6, '0') + '.json', bytes])
  ]);
  const parsed = artifact(root, 'manifest.json', artifacts, JSON.parse, null, ledgerBytes);
  let wrapper;
  let ledger;
  let inventoryResult = { pairs: [], rehearsalArms: [] };
  const trialEvidence = new Map();
  if (parsed) {
    try {
      validateCollectionPlan(parsed.mode, parsed.manifest);
      wrapper = parsed;
      inventoryResult = inventory(wrapper.manifest, []);
    } catch {
      issues.push({ status: 'inconsistent', code: 'manifest_validation_failed' });
    }
  }
  if (wrapper) {
    try {
      if (!verifiedLedger && !entry(root, 'ledger')?.isDirectory()) {
        issues.push({ status: 'missing', code: 'ledger_directory_unavailable' });
        throw new Error('missing');
      }
      const ledgerPaths = verifiedLedger ? [...ledgerBytes.keys()].slice(1) : readdirSync(join(root, 'ledger'))
        .sort().filter(file => !file.startsWith('.pending-')).map(file => join('ledger', file));
      const recorded = ledgerPaths.map(file => artifact(root, file, artifacts, JSON.parse, null, ledgerBytes));
      if (recorded.some(event => !event)) throw new Error('ledger_artifact');
      const replay = openCollection(root, { verifiedLedger }).inspect();
      if (replay.manifestHash !== hash(JSON.stringify({ mode: wrapper.mode, manifest: wrapper.manifest })) ||
          !equal(recorded, replay.events)) throw new Error('collection_changed_during_audit');
      ledger = replay;
      inventoryResult = inventory(wrapper.manifest, ledger.events);
      const evidenceRoot = collectionEvidenceDirectory(wrapper.mode);
      const trials = [...inventoryResult.rehearsalArms,
        ...inventoryResult.pairs.flatMap(pair => pair.attempts.flatMap(attempt => attempt.arms))];
      if (entry(root, evidenceRoot)?.isDirectory()) {
        const started = new Set(trials.filter(trial => trial.start).map(trial => trial.trialId));
        for (const trialId of readdirSync(join(root, evidenceRoot))) {
          if (!started.has(trialId)) issues.push({ status: 'inconsistent', code: 'unregistered_evidence_entry' });
        }
      }
      for (const trial of trials.filter(trial => trial.start)) {
        try {
          trialEvidence.set(trial.trialId, auditTrial(root, join(evidenceRoot, trial.trialId), trial, wrapper.manifest, verifiedTrials && (verifiedTrials.get(trial.trialId) ?? new Map())));
        } catch {
          trialEvidence.set(trial.trialId, { artifacts: [], issues: [{ status: 'inconsistent', code: 'unsafe_or_unreadable_trial_path' }] });
        }
      }
    } catch {
      issues.push({ status: 'inconsistent', code: 'ledger_replay_or_path_failed' });
    }
  }
  const frozen = ledger && wrapper.manifest.frozen;
  if (frozen && !approvedReplay) {
    for (const [ref, expected] of [[frozen.composeConfigRef, frozen.composeConfigSha256], [frozen.preflightRef, null]]) {
      if (inside(root, resolve(root, ref)) && !ref.startsWith('fixture:')) {
        artifact(root, relative(root, resolve(root, ref)), artifacts, null, expected);
      } else {
        issues.push({ status: 'unverifiable', code: 'external_or_opaque_environment_reference' });
      }
    }
  }
  issues.push({ status: 'unverifiable', code: 'no_collection_bound_source_or_full_artifact_digest_index' });
  return { root, wrapper, ledger, artifacts, issues, ...inventoryResult, trialEvidence };
}

// This path verifies the fixture's commitments before using any trial byte
// snapshot. It carries no production authority.
export function auditCommittedFixture(directory, { store, expectedHead, expectedClosure }) {
  const root = realpathSync(directory);
  const manifest = readVerified(root, 'manifest.json');
  const records = readdirSync(join(root, 'ledger')).sort().map((name, index) => {
    if (name !== String(index + 1).padStart(6, '0') + '.json') throw new Error('Uncertain ledger publication');
    return readVerified(root, 'ledger/' + name);
  });
  if (store.loadApproval().mode !== 'fixture') throw new Error('Committed fixture cannot grant production authority');
  const replay = verifyCommittedLedger(store, { manifest, records, expectedHead, expectedClosure,
    replay: verifiedLedger => openCollection(root, { verifiedLedger }).inspect() });
  const verifiedTrials = new Map();
  for (const event of replay.result.events.filter(record => record.type === 'outcome')) {
    const start = replay.result.events[event.startedAt - 1];
    if (!isDigest(start.observationId) || !isDigest(event.artifactIndexId)) throw new Error('Missing committed trial bindings');
    const observation = parseRecord(readVerified(root, 'observation-' + start.observationId + '.json'));
    validateObservationScope(observation, start.trial);
    if (identity('observation', observation) !== start.observationId) {
      throw new Error('Committed observation mismatch');
    }
    const index = parseRecord(readVerified(root, 'artifact-index-' + event.artifactIndexId + '.json'));
    if (indexIdentity(index) !== event.artifactIndexId) throw new Error('Committed artifact index mismatch');
    const prefix = join(collectionEvidenceDirectory('fixture'), start.trial.trialId);
    verifiedTrials.set(event.trialId, verifyFixtureArtifacts(root, prefix, start.trial, index));
  }
  return auditWorkflowCollection(root, { verifiedLedger: { manifest, records }, verifiedTrials });
}


function verifyApprovedOperatorLifecycle(trialEvents, summary) {
  const primary = trialEvents.find(event => event.event === 'fault_write_acknowledged' && event.cutoff_ns != null) ??
    trialEvents.find(event => event.event === 'deployment_invoked');
  const index = new Map(trialEvents.map(event => [event.id, event]));
  const disposition = summary.workflow?.restore_outcome;
  const corroborated = !['operator_restore_not_invoked', 'operator_restore_returned'].includes(disposition?.event) ||
    equal(index.get(disposition.id), disposition);
  if (!corroborated || !trialEvents.every(event => trialStamp.test(event.host_monotonic_ns ?? '')) ||
      !validOperatorLifecycle(trialEvents, index, primary, summary, true)) {
    throw new Error('Modern evidence contract failed: operator_delay_lifecycle_conflict');
  }
}

function verifyApprovedPostArm(afterBytes, before, trial, context, gate) {
  const after = parseRecord(afterBytes);
  validateObservationScope(after, trial);
  verifyEnvironmentEpoch(after, { fixture: context.mode === 'fixture' });
  if (!['boot', 'session', 'epoch', 'clock', 'observerDigest'].every(key => before[key] === after[key]) ||
      identity('approved-environment', after.facts) !== context.environmentSha256 ||
      BigInt(after.earliest) < BigInt(gate.sample.at)) throw new Error('Post-arm epoch or environment differs');
}

export async function auditApprovedWorkflowCollection(directory, approval) {
  const root = realpathSync(directory);
  const collection = await openApprovedCollection({ ...approval,
    candidate: approval.candidate ?? root, substitute: undefined,
    relocatedCandidate: approval.candidate && approval.candidate !== root ? root : undefined });
  const context = collection.verificationSnapshot(approval.expectedClosure);
  const catalogueBytes = readVerified(approval.root, 'tools/experiments/formal-evidence-contract.json');
  if (hash(catalogueBytes) !== context.contractSha256) throw new Error('Unknown expected evidence contract');
  const { verifiedLedger, events } = context;
  const { manifest } = parseRecord(verifiedLedger.manifest, { exact: false });
  const verifiedTrials = new Map();
  const provenance = new Map();
  const trialEpochs = new Map();
  const partialSeals = new Map();
  const observationAttempts = new Set();
  const challenges = new Set();
  const terminalEvents = events.filter(event => event.type === 'outcome' || event.type === 'interrupted');
  for (const terminal of terminalEvents) {
    const start = events.find(event => event.type === 'start' && event.trial.trialId === terminal.trialId);
    const trial = start?.trial;
    if (!trial) throw new Error('Terminal trial has no committed start');
    const dispatch = events.find(event => event.type === 'dispatch_intent' && event.startedAt === start.sequence);
    if (!isDigest(start.observationId) || (terminal.type === 'outcome' && !dispatch)) {
      throw new Error('Missing approved observation or dispatch binding');
    }
    const before = parseRecord(readVerified(root, 'observation-' + start.observationId + '.json'));
    const formal = context.formalBindings?.get(trial.trialId);
    if(context.formalBindings && !formal) throw new Error('Missing authenticated formal dispatch');
    const checkFormalPhase = (binding, observation) => {
      validateObserverBinding(binding, [trial.trialId], context.observerSource);
      if (!['attemptId','challenge','trialId','driverRunId','session','epoch','observerDigest']
        .every(key=>binding[key]===observation[key]) || binding.runtime.bootId!==observation.boot ||
        binding.environmentSha256!==identity('approved-environment',observation.facts) ||
        BigInt(binding.issued)>BigInt(observation.earliest) || BigInt(binding.expires)<BigInt(observation.completed) ||
        BigInt(binding.expires)-BigInt(binding.issued)>60_000_000_000n) {
        throw new Error('Formal observer phase differs from its retained binding');
      }
    };
    if(formal)checkFormalPhase(formal.pre,before);
    validateObservationScope(before, trial);
    verifyEnvironmentEpoch(before, { fixture: context.mode === 'fixture' });
    if (terminal.dispatchGate || terminal.type === 'outcome' || terminal.artifactIndexId) {
      verifyDispatchGate(terminal.dispatchGate, before, start.observationId,
        hash(verifiedLedger.records[start.sequence - 1]), dispatch);
    }
    if (identity('observation', before) !== start.observationId || before.observerDigest !== (formal?.pre.observerDigest ?? context.observerDigest) ||
        identity('approved-environment', before.facts) !== context.environmentSha256 ||
        observationAttempts.has(before.attemptId) || challenges.has(before.challenge)) {
      throw new Error('Approved observation identity differs');
    }
    observationAttempts.add(before.attemptId);
    challenges.add(before.challenge);
    if (terminal.type === 'interrupted' && !terminal.artifactIndexId) {
      provenance.set(trial.trialId, 'unsealed_interruption');
      continue;
    }
    if (!isDigest(terminal.artifactIndexId)) throw new Error('Missing terminal seal identity');
    const seal = parseRecord(readVerified(root, 'artifact-index-' + terminal.artifactIndexId + '.json'));
    if (indexIdentity(seal) !== terminal.artifactIndexId || seal.trialId !== trial.trialId ||
        seal.disposition !== terminal.sealDisposition || Object.hasOwn(seal.producers, 'fixture')) {
      throw new Error('Committed runner seal differs');
    }
    const prefix = join(collectionEvidenceDirectory(context.mode), trial.trialId);
    const verifyFormalPost = afterBytes => {
      if (!formal) return;
      if (!isDigest(terminal.formalPostSha256)) throw new Error('Missing formal post-observation binding');
      const raw=readVerified(context.observerRecordRoot,'formal-post-'+terminal.formalPostSha256+'.json');
      if(hash(raw)!==terminal.formalPostSha256)throw new Error('Formal post-observation binding bytes differ');
      const post=parseRecord(raw);
      const after=parseRecord(afterBytes);
      checkFormalPhase(post,after);
      if(post.attemptId===formal.pre.attemptId||post.challenge===formal.pre.challenge||
        !['runtime','placement','expected','executionUser'].every(key=>canonical(post[key]).equals(canonical(formal.pre[key])))){
        throw new Error('Formal post-observation identity differs or was reused');
      }
    };
    if (seal.disposition === 'partial') {
      const partial = verifyPartialRunnerSeal(seal, { collection: root }, prefix, trial.trialId);
      const afterBytes = partial.get(prefix + '/post-arm-observation.json');
      if (afterBytes) {
        verifyApprovedPostArm(afterBytes, before, trial, context, terminal.dispatchGate);
        verifyFormalPost(afterBytes);
      }
      const eventBytes = partial.get(prefix + '/events.jsonl');
      const summaryBytes = partial.get(prefix + '/summary.json');
      // A closed writer's retained records can contradict the modern contract
      // even when another producer prevents complete scientific replay.
      if (eventBytes && summaryBytes && Object.entries(seal.producers).some(([id, state]) =>
        /^event_writer-[0-9]+$/.test(id) && state === 'closed')) {
        const summary = JSON.parse(decoder.decode(summaryBytes));
        const trialEvents = jsonl(decoder.decode(eventBytes));
        verifyApprovedOperatorLifecycle(trialEvents, summary);
      }
      partialSeals.set(trial.trialId, { artifacts: seal.artifacts, missing: seal.missing,
        producers: seal.producers, verifiedBytes: partial.size });
      provenance.set(trial.trialId, 'verified_partial');
      continue;
    }
    if (terminal.type !== 'outcome') throw new Error('Interrupted attempt claims a complete seal');
    const qualified = verifyRunnerSeal(seal, { collection: root }, prefix);
    const bytes = new Map([...qualified].map(([key, value]) => [key.slice('collection:'.length), value]));
    const afterBytes = bytes.get(prefix + '/post-arm-observation.json');
    if (!afterBytes) throw new Error('Missing bound post-arm observation');
    verifyApprovedPostArm(afterBytes, before, trial, context, terminal.dispatchGate);
    verifyFormalPost(afterBytes);
    const summary = JSON.parse(decoder.decode(bytes.get(prefix + '/summary.json')));
    const trialEvents = jsonl(decoder.decode(bytes.get(prefix + '/events.jsonl')));
    verifyApprovedOperatorLifecycle(trialEvents, summary);
    const stage = inspectApprovedTrialContract({ catalogueBytes, expectedDigest: context.contractSha256,
      events: trialEvents, summary, trial, index: seal,
      artifactNames: [...bytes.keys()].map(path => path.slice(prefix.length + 1)) });
    if (stage.issues.length) throw new Error('Modern evidence contract failed: ' + stage.issues.join(', '));
    trialEpochs.set(trial.trialId, before.epoch);
    provenance.set(trial.trialId, stage.preDriver ? 'verified_pre_driver' : 'verified_complete');
    verifiedTrials.set(trial.trialId, bytes);
  }
  const audit = auditWorkflowCollection(root, { verifiedLedger, verifiedTrials, approvedReplay: true });
  for (const [trialId, evidence] of audit.trialEvidence) {
    const disposition = provenance.get(trialId);
    if (disposition === 'verified_partial' || disposition === 'unsealed_interruption') {
      audit.trialEvidence.set(trialId, { artifacts: [], issues: [], provenance: disposition,
        partial: partialSeals.get(trialId) ?? null });
    } else {
      evidence.provenance = disposition ?? 'unverified';
      evidence.epoch = trialEpochs.get(trialId) ?? null;
      if (disposition === 'verified_pre_driver') {
        evidence.driverNotProduced = true;
        for (const artifact of evidence.artifacts) if (/\/(run\.json|requests\.csv)$/.test(artifact.path) &&
          artifact.status === 'missing') artifact.status = 'not_produced';
      }
    }
  }
  audit.issues = audit.issues.filter(issue => issue.code !== 'no_collection_bound_source_or_full_artifact_digest_index');
  return { ...audit, verifiedContext: { mode: context.mode, exerciseMode: context.exerciseMode,
    commitmentHead: context.commitmentHead, final: context.final, coverage: context.coverage,
    contractSha256: context.contractSha256, sourceRevision: context.sourceRevision } };
}
