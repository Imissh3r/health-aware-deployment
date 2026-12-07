import { suffixSuccessor } from './formal-authorization.mjs';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs, promisify } from 'node:util';
import { collectionEvidenceDirectory } from './formal-collection.mjs';
import { auditApprovedWorkflowCollection, auditCommittedFixture, auditWorkflowCollection, inside } from './workflow-evidence-audit.mjs';

const verifiedReports = new WeakSet();

const version = '1.1.0';
const metrics = ['failure_detection_time', 'recovery_time', 'observed_downtime',
  'failed_requests', 'recovery_success', 'deployment_overhead'];
const limitations = [
  'Descriptive paired comparison on one host. No inference about general superiority or component-level causation.',
  'The conventional treatment includes a modeled 10-second operator delay. Fault evidence concerns candidate HTTP 500.',
  'Client and observer sample at nominal 5 Hz and 1 Hz. Sampled disruption and failed requests are related.',
  'Stable response identity supports recovery under the tested scenario. Successful-response durations are conditional on observed milestones.',
  'WP4 does not bind the full artifact set, executable bytes or per-arm observed environment to independent digests.',
  'Frozen V1 and historical pilot evidence are outside this analysis.'
];
const researcherAssurance = 'Separately retained researcher-controlled commitments support procedural consistency and evidence-integrity verification. They do not constitute independent witnessing or protection against deliberate replacement of all researcher-controlled copies.';

const qualificationScope = context => context?.mode === 'qualification' ||
  (context?.mode === 'fixture' && context.exerciseMode === 'qualification');

const observed = (value, unit, extra = {}) => ({ status: 'observed', value, unit, ...extra });
const state = (status, reason, extra = {}) => ({ status, reason, ...extra });
const na = reason => state('not_applicable', reason);
const insufficient = reason => state('insufficient_evidence', reason);
const stamp = event => BigInt(event.host_monotonic_ns);
const exact = bounds => Array.isArray(bounds) && bounds.length === 2 && bounds[0] === bounds[1] ? bounds[0] : null;
const delta = (a, b) => a && b ? String(stamp(b) - stamp(a)) : null;
const bad = record => ['missing', 'inconsistent', 'corrupted'].includes(record.status);
const countBy = values => Object.fromEntries([...new Set(values)].sort().map(value =>
  [value, values.filter(item => item === value).length]));

function timing(primary) {
  if (!primary) return insufficient('no_classifier_metric');
  if (primary.status === 'not_applicable') return na('classifier_not_applicable');
  if (['not_observed', 'no_in_window_recovery'].includes(primary.status)) {
    return state('censored', primary.status, { classifierStatus: primary.status });
  }
  const milestone = primary.milestone;
  if (!milestone) return insufficient('no_certified_primary_milestone');
  const evidence = { milestone };
  const value = exact(milestone.sinceOriginNs);
  return primary.completeness === 'complete' && value !== null
    ? observed(value, 'ns', evidence) : state('uncertain',
      primary.completeness === 'complete' ? 'clock_interval' : 'earliest_certification_uncertainty', evidence);
}

function detection(trial, evidence) {
  const { summary, result, eventIndex } = evidence;
  const { workflow, origin } = summary;
  if (trial.scenario === 'S1' || (trial.scenario === 'S2' && trial.arm === 'H')) return na('protocol_scenario_endpoint');
  if (trial.scenario === 'S3' && !origin && result.recovery.primary.status === 'not_applicable') return na('stage_not_reached');
  if (!origin) return insufficient('primary_origin_unavailable');
  const event = trial.arm === 'C' ? workflow.alert : workflow.locked_confirmation;
  const declared = workflow.detection;
  if (!event && trial.scenario === 'S2' && result.recovery.primary.status === 'not_applicable') {
    return na('no_public_fault_exposure_requiring_alert');
  }
  if (!event && trial.scenario === 'S2' && summary.observer?.primary_covered && result.accounting.candidateFailed?.length) {
    return state('censored', 'no_actionable_detection_observed');
  }
  if (!event) {
    const covered = trial.arm === 'C' ? summary.observer?.primary_covered
      : workflow.monitor_status?.outcome?.status === 'ADMISSION_CLOSED';
    return declared?.status === 'not_observed' && covered && summary.metrics?.client_coverage?.primary_covered
      ? state('censored', 'no_actionable_detection_observed') : insufficient('actionable_detection_unavailable');
  }
  const expected = trial.arm === 'C' ? 'external_alert' : 'monitor_locked_confirmation';
  if (event.event !== expected) return state('invalid', 'detection_event_type_conflict');
  const ns = delta(origin, event);
  const details = { eventId: event.id, originId: origin.id };
  if (trial.scenario === 'S3') {
    const start = summary.fault_write_started;
    if (!start || declared?.event_id !== event.id || declared.originating_event_id !== origin.id ||
        declared.fault_write_start_id !== start.id || declared.from_acknowledgment_ns !== ns ||
        declared.from_write_start_ns !== delta(start, event) || !eventIndex.has(event.id)) {
      return state('invalid', 'detection_provenance_conflict');
    }
    if (stamp(event) < stamp(start)) return state('invalid', 'attribution_precedes_write_start', details);
    if (stamp(event) < stamp(origin)) {
      const bounds = [ns, delta(start, event)];
      if (declared.status !== 'origin_uncertain' || JSON.stringify(bounds) !== JSON.stringify(declared.onset_relative_bounds_ns)) {
        return state('invalid', 'detection_origin_bounds_conflict');
      }
      return state('uncertain', 'origin_uncertain', { ...details, boundsNs: bounds });
    }
    if (stamp(event) < BigInt(origin.cutoff_ns) && (declared.status !== 'observed' || declared.latency_ns !== ns)) {
      return state('invalid', 'detection_latency_conflict');
    }
  } else if (stamp(event) < stamp(origin) ||
      (stamp(event) < BigInt(origin.cutoff_ns) &&
        (workflow.primary_deployment_to_alert?.elapsed_ns !== ns ||
          workflow.primary_deployment_to_alert?.start_event_id !== origin.id ||
          workflow.primary_deployment_to_alert?.end_event_id !== event.id))) {
    return state('invalid', 'deployment_origin_alert_conflict');
  }
  if (stamp(event) < BigInt(origin.cutoff_ns)) return observed(ns, 'ns', details);
  if (trial.scenario === 'S3' && declared?.status !== 'post_cutoff_action') {
    return state('invalid', 'detection_cutoff_conflict', details);
  }
  return state('censored', 'post_cutoff_action', details);
}

function metricsFor(trial, evidence) {
  const unavailable = (status, reason) => Object.fromEntries(metrics.map(metric => [metric, state(status, reason)]));
  if (!trial.terminal) return unavailable('missing', trial.status);
  const { summary, result, clockVerified, earlyCleanup } = evidence ?? {};
  if (evidence?.driverNotProduced && !evidence.issues.some(bad) && !evidence.artifacts.some(bad)) {
    return unavailable('invalid', 'preflight_failed_before_driver');
  }
  if (!summary || !result) return unavailable(evidence?.issues.some(bad) ||
    evidence?.artifacts.some(item => ['corrupted', 'inconsistent'].includes(item.status)) ? 'invalid' : 'missing',
  'verified_metric_inputs_unavailable');
  if (summary.validity.status === 'invalid') return unavailable('invalid', 'runner_technical_invalidity');
  if (evidence.issues.some(bad) || evidence.artifacts.some(bad)) return unavailable('invalid', 'evidence_integrity_failure');
  if (!clockVerified || result.configuration.status !== 'compliant' || result.requestIntegrity.status === 'invalid') {
    return unavailable('insufficient_evidence', 'driver_clock_or_configuration_unverified');
  }
  const { scenario, arm } = trial;
  const preFaultOnly = scenario === 'S3' && !summary.origin && result.recovery.primary.status === 'not_applicable';
  const recoveryApplicable = scenario === 'S3' || (scenario === 'S2' && arm === 'C');
  const { primary } = result.recovery;
  const recoveryKnown = ['recovered_in_window', 'no_in_window_recovery'].includes(primary.status);
  const recoverySuccess = !recoveryApplicable ? na('no_primary_recovery_measure_for_scenario_arm')
    : primary.status === 'not_applicable' ? na(preFaultOnly ? 'stage_not_reached' : 'no_recovery_needed')
    : recoveryKnown && summary.metrics?.client_coverage?.primary_covered === true
      ? observed(primary.status, 'category', { milestone: primary.milestone })
      : insufficient('recovery_or_primary_coverage_unestablished');
  const { accounting, episodes } = result;
  let downtime = insufficient('client_episodes_incomplete');
  if (episodes.items?.some(episode => episode.status !== 'closed')) {
    downtime = state(episodes.items.some(episode => ['uncertain', 'open'].includes(episode.status))
      ? 'uncertain' : 'censored', 'open_or_uncertain_failure_episode', { episodes });
  } else if (episodes.completeness === 'complete' && episodes.completedTotalNs !== null) {
    downtime = observed(episodes.completedTotalNs, 'ns', { episodes });
  }
  const failures = accounting.completeness === 'complete' && accounting.counts.dispatched > 0
    ? observed(accounting.counts.failed, 'requests', { accounting })
    : insufficient('complete_dispatched_cohort_unavailable');
  let rows = {
    failure_detection_time: detection(trial, evidence),
    recovery_time: !recoveryApplicable ? na('no_primary_recovery_duration_for_scenario_arm')
      : preFaultOnly ? na('stage_not_reached')
      : recoveryKnown && recoverySuccess.status !== 'observed' ? insufficient('primary_coverage_unestablished') : timing(primary),
    observed_downtime: preFaultOnly ? na('stage_not_reached') : downtime,
    failed_requests: preFaultOnly ? na('stage_not_reached') : failures,
    recovery_success: recoverySuccess,
    deployment_overhead: scenario === 'S2' ? na('no_common_s2_deployment_endpoint') : timing(result.candidate.primary)
  };
  if (earlyCleanup) rows = Object.fromEntries(Object.entries(rows).map(([key, value]) =>
    [key, value.status === 'not_applicable' ? value : state('invalid', 'cleanup_before_primary_cutoff')]));
  rows.deployment_overhead.role = scenario === 'S3' ? 'supporting_pre_fault' : 'primary';
  return rows;
}

function summarize(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const quantile = p => {
    const index = (sorted.length - 1) * p;
    const low = Math.floor(index);
    return sorted[low] + (sorted[Math.ceil(index)] - sorted[low]) * (index - low);
  };
  const q1 = quantile(0.25);
  const q3 = quantile(0.75);
  return { n: sorted.length, min: sorted[0], q1, median: quantile(0.5), q3, max: sorted.at(-1), iqr: q3 - q1 };
}

function supporting(evidence) {
  const { summary, result, requests } = evidence ?? {};
  if (!summary) return null;
  const { workflow = {}, observer = {}, preparation = {} } = summary;
  const event = e => e ? { id: e.id, atNs: e.host_monotonic_ns, postCutoff: e.post_cutoff_action ?? e.after_primary_cutoff ?? null } : null;
  const action = workflow.restore;
  const actionable = evidence.sources?.detection;
  const decision = evidence.sources?.returned;
  const reports = (evidence.sources?.reports ?? []).map(report => ({
    ...event(report), outcome: report.outcome.status, deploymentId: report.outcome.deployment_id
  }));
  const rollback = reports.filter(report =>
    ['ROLLED_BACK', 'ROLLBACK_FAILED', 'FINALIZATION_FAILED'].includes(report.outcome));
  const refusal = reports.some(report => ['LOST_OWNERSHIP', 'RECONCILIATION_REQUIRED'].includes(report.outcome));
  const worker = evidence.sources?.worker;
  const monitor = evidence.sources?.monitor;
  const recordedDetection = summary.arm === 'H' ? workflow.locked_confirmation : workflow.alert;
  const restoreOutcome = summary.arm === 'H'
    ? rollback.length === 1 ? rollback[0].outcome : null : decision?.outcome?.status ?? null;
  const restoration = {
    kind: summary.arm === 'H' ? 'automatic_rollback' : 'conventional_restore',
    status: rollback.length || decision?.outcome ? 'recorded_outcome'
      : refusal || decision?.event === 'operator_restore_not_invoked' ? 'recorded_refusal'
      : action || decision || (worker && ['ROLLED_BACK', 'ROLLBACK_FAILED', 'FINALIZATION_FAILED'].includes(worker.outcome?.status))
        ? 'outcome_unavailable'
        : worker ? 'monitor_terminated_without_recorded_rollback'
          : monitor ? 'outcome_unavailable' : 'no_recorded_workflow_restoration',
    outcome: restoreOutcome,
    returnEvent: event(decision),
    monitorReports: reports,
    monitorTermination: worker ? { ...event(worker), status: worker.outcome?.status ?? null } : null
  };
  const external = observer.stable_verification ?? observer.verification;
  const delay = [...evidence.eventIndex.values()].filter(item =>
    ['operator_delay_scheduled', 'operator_delay_expired', 'operator_delay_wait_failed',
      'operator_restore_not_invoked', 'operator_restore_invoked', 'operator_restore_returned'].includes(item.event));
  const schedule = delay.find(item => item.event === 'operator_delay_scheduled');
  const latency = [];
  if (result?.accounting.dispatched && requests) {
    for (const seq of result.accounting.dispatched) {
      const row = requests[seq - 1];
      if (row?.outcome === 'ok' && row.http_status === '200' && row.latency_ms !== '' &&
          Number.isFinite(Number(row.latency_ms))) latency.push(Number(row.latency_ms));
    }
  }
  return {
    deployment: workflow.deployment ?? null, stage: summary.stage ?? null, stageReason: summary.fault_stage_reason ?? null,
    prevention: result?.prevention ?? null, candidateResponses: result?.accounting.candidate ?? null,
    candidateFailedResponses: result?.accounting.candidateFailed ?? null,
    firstCandidateDispatch: result?.accounting.firstCandidate ?? null, accounting: result?.accounting ?? null,
    candidateFirstSuccess: result?.candidate.firstSuccess ?? null, candidateLate: result?.candidate.late ?? null,
    clientRecovery: result?.recovery.primary ?? null, lateRecovery: result?.recovery.late ?? null,
    recoveryAlternatives: result?.recovery.alternatives ?? null, followup: result?.followup ?? null,
    observerCovered: observer.primary_covered ?? null, cleanup: summary.cleanup?.status ?? null,
    reset: summary.reset?.status ?? null, earlyCleanup: evidence.earlyCleanup,
    observerVerification: event(external), preFaultVerification: event(summary.candidate_verified),
    origin: event(summary.origin), faultWriteStart: event(summary.fault_write_started),
    detection: event(recordedDetection), thirdFailure: event(workflow.third_failure), restore: event(action),
    lockDetection: summary.arm === 'H' ? workflow.detection ?? null : null,
    detectionEvidence: {
      kind: summary.arm === 'H' ? 'locked_degradation_confirmation' : 'external_alert',
      occurrence: event(actionable), receiptNs: evidence.sources?.receiptNs ?? null,
      sourceEventId: actionable?.source_event_id ?? actionable?.source_sample_id ?? null,
      sourceSampleIds: actionable?.source_sample_ids ?? [],
      classification: workflow.detection ?? null
    },
    detectionToActionNs: delta(recordedDetection, action),
    originToExternalNs: delta(summary.origin, external),
    operatorDelay: workflow.alert_to_restore ?? null, activationToAlert: workflow.fault_ack_to_alert ?? null,
    operatorDelayLifecycle: schedule ? { dueNs: schedule.due_monotonic_ns,
      expiryEvidence: schedule.deployment_id ? 'separate_observation_contract' : 'legacy_not_recorded',
      milestones: delay.map(item => ({ ...event(item), kind: item.event, alertId: item.alert_id ?? null,
        scheduleId: item.schedule_id ?? null, expiryId: item.expiry_id ?? null, actionId: item.action_id ?? null,
        owner: item.deployment_id ?? null, completionMinusDueNs: item.completion_minus_due_ns ?? null,
        waitFailure: item.event === 'operator_delay_wait_failed' ? item.reason : null })) } : null,
    lifecycle: summary.driver_lifecycle ? {
      driver: summary.driver_lifecycle, prospectiveAdmissionLimitNs: summary.trigger_admission_limit_ns,
      parentClosure: event(summary.trigger_admission_closure),
      monitorStopRequest: event([...evidence.eventIndex.values()].find(item => item.event === 'monitor_stop_requested')),
      workerClosure: [...evidence.eventIndex.values()].find(item => item.event === 'monitor_worker_admission_closed')?.outcome ?? null
    } : null,
    preventionDecision: workflow.promotion_rejection_latency ?? null,
    preparationIntervals: Object.fromEntries(['acknowledgment_to_confirmation', 'confirmation_to_deployment',
      'acknowledgment_to_deployment', 'deployment_to_acknowledgment'].map(key => [key, preparation[key] ?? null])),
    toleranceBreached: preparation.tolerance_breached ?? null,
    routeRegressions: workflow.route_regressions ?? null, clientRouteRegressions: workflow.client_route_regression_request_ids ?? null,
    routeTiming: workflow.route_timing_bounds ? Object.fromEntries(['candidate_installation', 'stable_restoration'].map(key =>
      [key, { earliest: event(workflow.route_timing_bounds[key]?.earliest_event),
        latest: event(workflow.route_timing_bounds[key]?.latest_event) }])) : null,
    restoreOutcome, restoration,
    successfulResponseLatencyMs: summarize(latency)
  };
}

const scopedIssues = new Set(['external_coverage_incomplete', 'observer_coverage_incomplete',
  'client_coverage_incomplete', 'driver_execution_not_complete', 'monitor_timing_missing',
  'post_fault_coverage_not_established']);

function trialUsable(trial, evidence, reviewed) {
  const validity = trial.terminal?.outcome.validity;
  return trial.status === 'completed' && evidence?.result && evidence.clockVerified &&
    evidence.result.configuration.status === 'compliant' && evidence.result.requestIntegrity.status !== 'invalid' &&
    !evidence.issues.some(bad) && !evidence.artifacts.some(bad) && !evidence.earlyCleanup &&
    (validity?.status === 'valid' || (validity?.status === 'needs_review' && reviewed &&
      validity.issues.length > 0 && validity.issues.every(issue => scopedIssues.has(issue))));
}

function numericBounds(metric) {
  if (metric.status === 'observed' && metric.unit === 'ns') return [Number(metric.value), Number(metric.value)];
  if (metric.status === 'uncertain' && metric.reason === 'clock_interval' && metric.milestone) return metric.milestone.sinceOriginNs.map(Number);
  return null;
}

function aggregate(pairs, scenario, eligibleAttempt) {
  const selected = pairs.filter(pair => pair.scenario === scenario);
  const accepted = selected.filter(pair => {
    const attempt = pair.attempts.at(-1);
    return pair.acceptedAttemptId === attempt.attemptId && eligibleAttempt(attempt);
  });
  const acceptedArms = accepted.flatMap(pair => pair.attempts.at(-1).arms);
  const allArms = selected.flatMap(pair => pair.attempts.flatMap(attempt => attempt.arms));
  const eligible = acceptedArms.filter(arm => arm.supporting?.stage === 'FAULT_ACKNOWLEDGED' &&
    arm.metrics.recovery_success.status === 'observed');
  const measure = Object.fromEntries(metrics.map(key => {
    const examples = accepted.map(pair => {
      const arms = pair.attempts.at(-1).arms;
      const H = arms.find(arm => arm.arm === 'H');
      const C = arms.find(arm => arm.arm === 'C');
      const h = H.metrics[key];
      const c = C.metrics[key];
      const comparable = h.status === 'observed' && c.status === 'observed' && h.unit === c.unit;
      const hb = numericBounds(h);
      const cb = numericBounds(c);
      return { pairId: pair.pairId, attemptId: pair.acceptedAttemptId, H: { trialId: H.trialId, ...h },
        C: { trialId: C.trialId, ...c }, difference: comparable && h.unit !== 'category'
          ? Number(c.value) - Number(h.value) : null,
        differenceBoundsNs: hb && cb && !comparable ? [cb[0] - hb[1], cb[1] - hb[0]] : null,
        category: comparable && h.unit === 'category' ? h.value + ' / ' + c.value : null };
    });
    const paired = examples.filter(pair => pair.difference !== null);
    const categories = examples.flatMap(pair => pair.category ? [pair.category] : []);
    return [key, { acceptedPairs: accepted.length, numericPairs: paired.length, categoricalPairs: categories.length,
      boundedPairs: examples.filter(pair => pair.differenceBoundsNs).length,
      pairedCategoriesHThenC: countBy(categories),
      armStatuses: Object.fromEntries(['H', 'C'].map(arm => [arm, countBy(examples.map(item => item[arm].status))])),
      armCategories: Object.fromEntries(['H', 'C'].map(arm => [arm,
        countBy(examples.flatMap(item => item[arm].unit === 'category' ? [item[arm].value] : []))])),
      observedArmDistributions: Object.fromEntries(['H', 'C'].map(arm => [arm,
        summarize(examples.filter(item => item[arm].status === 'observed' && item[arm].unit !== 'category')
          .map(item => Number(item[arm].value)))])),
      H: summarize(paired.map(pair => Number(pair.H.value))), C: summarize(paired.map(pair => Number(pair.C.value))),
      differencesCMinusH: summarize(paired.map(pair => pair.difference)), examples }];
  }));
  return {
    scenario, plannedPairs: selected.length, acceptedPairs: accepted.length,
    attemptedArms: allArms.filter(arm => arm.started).length, armStates: countBy(allArms.map(arm => arm.status)),
    validity: countBy(allArms.map(arm => arm.validity?.status ?? 'unadjudicated')),
    replacements: selected.reduce((total, pair) => total + pair.attempts.length - 1, 0),
    selectionStatuses: countBy(selected.map(pair => pair.selectionReason)),
    assignedArmOutcomes: Object.fromEntries(['H', 'C'].map(label => [label, countBy(selected.map(pair => {
      const attempt = pair.attempts.at(-1);
      const arm = attempt.arms.find(entry => entry.arm === label);
      return arm.supporting?.deployment ?? arm.status;
    }))])),
    ...(scenario === 'S3' && { recoveryFlow: {
      allAssigned: selected.length * 2,
      latestAttemptStages: countBy(selected.flatMap(pair => pair.attempts.at(-1).arms.map(arm =>
        arm.supporting?.stageReason ?? arm.supporting?.stage ?? arm.status))),
      acceptedArmEligibility: countBy(acceptedArms.map(arm => eligible.includes(arm) ? 'eligible'
        : arm.supporting?.stageReason ?? arm.metrics.recovery_success.status)),
      eligible: eligible.length, recoveredInWindow: eligible.filter(arm =>
        arm.metrics.recovery_success.value === 'recovered_in_window').length,
      lateObserved: eligible.filter(arm => arm.supporting?.lateRecovery?.status === 'late_recovery_observed').length,
      lateStatuses: countBy(eligible.map(arm => arm.supporting?.lateRecovery?.status ?? 'unavailable')),
      byArm: Object.fromEntries(['H', 'C'].map(label => {
        const arms = eligible.filter(arm => arm.arm === label);
        return [label, { assigned: selected.length, eligible: arms.length,
          primary: countBy(arms.map(arm => arm.metrics.recovery_success.value)),
          late: countBy(arms.map(arm => arm.supporting?.lateRecovery?.status ?? 'unavailable')) }];
      }))
    } }),
    measures: measure
  };
}

export function analyzeWorkflowCollection(directory, { committedFixture } = {}) {
  return renderAnalysis(committedFixture ? auditCommittedFixture(directory, committedFixture) : auditWorkflowCollection(directory));
}

export async function analyzeApprovedWorkflowCollection(directory, approval) {
  const report = renderAnalysis(await auditApprovedWorkflowCollection(directory, approval));
  function freeze(value) {
    if (!value || typeof value !== 'object' || Object.isFrozen(value)) return value;
    for (const item of Object.values(value)) freeze(item);
    return Object.freeze(value);
  }
  verifiedReports.add(report);
  return freeze(report);
}

function renderAnalysis(input) {
  const { manifest, mode } = input.wrapper ?? {};
  const context = input.verifiedContext;
  const eligibleAttempt = attempt => {
    if (!context) return mode === 'fixture';
    if (context.mode !== 'formal' && !(context.mode === 'fixture' && context.exerciseMode === 'formal')) return false;
    if (attempt.arms.length !== 2 || attempt.arms[0].arm === attempt.arms[1].arm) return false;
    const [first, second] = attempt.arms.map(arm => input.trialEvidence.get(arm.trialId));
    return first?.provenance === 'verified_complete' && second?.provenance === 'verified_complete' &&
      typeof first.epoch === 'string' && first.epoch === second.epoch;
  };
  const blocked = !input.ledger || input.issues.some(bad) || input.artifacts.some(bad);
  const describeTrial = ({ start, terminal, ...trial }, accepted) => {
    const evidence = input.trialEvidence.get(trial.trialId);
    const trusted = (!context || evidence?.provenance === 'verified_complete') &&
      evidence?.summary && evidence.result && evidence.clockVerified &&
      !evidence.earlyCleanup && !evidence.issues.some(bad) && !evidence.artifacts.some(bad);
    return { ...trial, started: Boolean(start), validity: terminal?.outcome.validity
      ? { status: terminal.outcome.validity.status, issues: terminal.outcome.validity.issues.filter(issue =>
        typeof issue === 'string' && /^[a-z_]+$/.test(issue)) } : null,
    evidenceRef: start ? join(collectionEvidenceDirectory(mode), trial.trialId) : null,
    accepted,
    ...(context && { provenance: evidence?.provenance ?? 'unverified',
      scientificEligibility: accepted ? context.mode === 'formal' ? 'formal' : 'synthetic_only' : 'excluded' }),
    ...(mode === 'rehearsal' && { provenance: 'rehearsal', safety: terminal ? {
      nextArmAllowed: terminal.outcome.nextArmAllowed,
      cleanup: terminal.outcome.cleanup?.status ?? null, reset: terminal.outcome.reset?.status ?? null
    } : null }),
    metrics: metricsFor({ ...trial, terminal }, evidence),
    recordedOutcome: typeof terminal?.outcome.workflow?.deployment === 'string' &&
      /^[A-Z_]+$/.test(terminal.outcome.workflow.deployment) ? terminal.outcome.workflow.deployment : null,
    supporting: trusted ? supporting(evidence) : null };
  };
  const pairs = input.pairs.map(pair => {
    const latest = pair.attempts.at(-1);
    const reviewed = latest.disposition === 'retained_for_review';
    const usable = latest.arms.every(arm => trialUsable(arm, input.trialEvidence.get(arm.trialId), reviewed));
    const acceptedAttemptId = !blocked && usable && eligibleAttempt(latest) ? latest.attemptId : null;
    const selectionReason = blocked ? 'collection_integrity_blocked'
      : acceptedAttemptId ? reviewed ? 'retained_with_metric_scoped_review' : 'current_valid_round'
        : latest.arms.some(arm => arm.status !== 'completed') ? 'incomplete_round'
          : latest.arms.some(arm => arm.terminal.outcome.validity.status === 'invalid') ? 'technical_invalidity'
            : mode === 'formal' ? 'formal_provenance_required' : 'evidence_or_validity_unresolved';
    return { ...pair, acceptedAttemptId, selectionReason, attempts: pair.attempts.map(attempt => ({
      ...attempt,
      arms: attempt.arms.map(trial => describeTrial(trial, attempt.attemptId === acceptedAttemptId))
    })) };
  });
  const audit = {
    status: blocked ? 'blocked' : [...input.trialEvidence.values()].some(evidence =>
      evidence.issues.some(bad) || evidence.artifacts.some(bad)) ? 'trial_integrity_issues'
      : context ? 'approved_evidence_replay' : 'provenance_unverifiable',
    ...(mode === 'rehearsal' && { mode, sessionId: manifest.sessionId }),
    collectionArtifacts: input.artifacts, issues: input.issues,
    trials: [...input.trialEvidence].map(([trialId, evidence]) =>
      ({ trialId, artifacts: evidence.artifacts, issues: evidence.issues, clockVerified: evidence.clockVerified ?? false,
        classifierReplay: evidence.result ? 'matched' : evidence.driverNotProduced ? 'not_run_pre_driver' : 'unverified',
        ...(context && { provenance: evidence.provenance, ...(evidence.partial && { partialSeal: evidence.partial }) }) })),
    collectionState: input.ledger?.status ?? 'unavailable',
    operatorAnnotations: (input.ledger?.events ?? []).filter(event =>
      ['pair_decision', 'reconcile', 'preflight_blocked', 'interrupted'].includes(event.type)).map(event =>
      ({ ledgerSequence: event.sequence, type: event.type, trialId: event.trialId ?? event.trial?.trialId ?? null,
        attemptId: event.attemptId ?? null, decision: event.decision ?? null,
        authorizationRecorded: Boolean(event.authorizedBy && event.evidenceRef && event.reason),
        resetAttested: event.resetVerified ?? null, operationsSettledAttested: event.operationsSettled ?? null }))
  };
  const analysisSourceSha256 = Object.fromEntries(['analyze-workflow-collection.mjs', 'workflow-evidence-audit.mjs',
    'workflow-client-classifier.mjs', 'formal-collection.mjs', 'run-formal-healthy-release.mjs'].map(file =>
    [file, createHash('sha256').update(readFileSync(new URL(file, import.meta.url))).digest('hex')]));
  const provenance = {
    analysisSourceSha256,
    schemaVersion: 1, toolVersion: version, protocolRevision: manifest?.protocolRevision ?? null,
    mode: mode === 'rehearsal' ? 'rehearsal' : mode === 'fixture' ? 'synthetic_fixture' : mode === 'formal' ? 'formal_collection_input' : mode === 'qualification' ? 'qualification' : 'unverified_input',
    ...(mode === 'rehearsal' && { sessionId: manifest.sessionId }),
    scheduleId: manifest?.scheduleId ?? null, manifestHash: input.ledger?.manifestHash ?? null,
    collectionGitRevision: manifest?.gitRevision ?? null, seed: manifest?.seed ?? null,
    algorithm: manifest?.algorithm ?? null,
    environment: manifest?.frozen ? { fingerprint: manifest.frozen.environmentFingerprint,
      composeConfigSha256: manifest.frozen.composeConfigSha256, stableConfigSha256: manifest.frozen.stableConfigSha256,
      imageDigests: manifest.frozen.imageDigests } : null,
    selectionRule: qualificationScope(context)
      ? 'Individual-arm qualification metrics only. Excluded from formal statistical contribution.'
      : mode === 'rehearsal' ? 'Individual rehearsal arms only. Excluded from formal paired analysis.' : 'Current WP4 round only. Original and superseded evidence remains in the inventory. Unresolved review excludes the pair.',
    ...(manifest?.successor && { successorCoverage: { originalPlannedPairs: 24, successorPlannedPairs: manifest.pairs.length,
      originalProvenanceShortfalls: suffixSuccessor(manifest.successor) ? 2 : 1,
      ...(suffixSuccessor(manifest.successor) && {
        historicalAuthenticatedPairs: 6, historicalConsumedStarts: 16, historicalPairsIncludedInCurrentAggregates: false
      }), transferredOutcomes: 0, dispositionSha256: manifest.successor.dispositionSha256 } }),
    pairedDifference: mode === 'rehearsal' ? null : 'C minus H',
    quantileMethod: mode === 'rehearsal' ? null : 'Linear interpolation at (n - 1) * p',
    provenanceStatus: audit.status,
    ...(context && { verification: context, certification: context.mode === 'formal' && context.final &&
      !manifest?.successor && context.coverage?.coverage === 'complete' && pairs.length > 0 && pairs.every(pair => pair.acceptedAttemptId) &&
      audit.status === 'approved_evidence_replay' ? 'final_formal' : context.final ? 'verified_closed_not_certified' : 'interim' }),
    limitations: context ? [...limitations.slice(0, 4), researcherAssurance, limitations.at(-1)] : limitations
  };
  return { root: input.root, provenance, audit, pairs,
    ...((mode === 'rehearsal' || qualificationScope(context)) && { rehearsalArms: input.rehearsalArms.map(trial => describeTrial(trial, false)) }),
    scenarios: mode === 'rehearsal' ? [] : ['S1', 'S2', 'S3'].map(scenario => aggregate(pairs, scenario, eligibleAttempt)) };
}

function markdown(report) {
  const { provenance, audit, scenarios } = report;
  if (provenance.mode === 'rehearsal') {
    return ['# Workflow comparison rehearsal — nonformal evidence', '',
      'Session — ' + provenance.sessionId, 'Integrity state — ' + audit.status,
      'Collection state — ' + audit.collectionState, '', 'Individual rehearsals are excluded from formal paired analysis.', '',
      '| Trial | Scenario | Arm | Status | Outcome | Cleanup | Reset |',
      '| --- | --- | --- | --- | --- | --- | --- |',
      ...report.rehearsalArms.map(arm => `| ${arm.trialId} | ${arm.scenario} | ${arm.arm} | ${arm.status} | ${arm.recordedOutcome ?? '—'} | ${arm.safety?.cleanup ?? '—'} | ${arm.safety?.reset ?? '—'} |`), ''].join('\n');
  }
  const verification = provenance.verification;
  const scope = provenance.mode === 'synthetic_fixture'
    ? '**Synthetic fixture. These values are test results.**'
    : verification?.mode === 'qualification'
      ? '**Verified qualification. Individual arms are excluded from formal statistics.**'
      : verification?.mode === 'formal'
        ? ({
          interim: '**Verified formal prefix. Final certification has not been established.**',
          verified_closed_not_certified: '**Verified closed formal scope. Final formal certification was not established.**',
          final_formal: '**Verified final formal certification.**'
        })[provenance.certification]
        : '**Offline descriptive report. Full collection provenance remains unverified.**';
  const lines = ['# Workflow comparison evidence report', '', scope, '',
    'Integrity state — ' + audit.status, 'Collection state — ' + audit.collectionState,
    'Schedule — ' + (provenance.scheduleId ?? 'unavailable'), '',
    ...(verification ? [
      'Verified commitment head — ' + verification.commitmentHead,
      'Certification — ' + provenance.certification,
      'Expected closure — ' + (verification.final ? 'verified at the commitment head' : 'not verified'),
      ...(verification.coverage ? [
        'Closure coverage — ' + verification.coverage.coverage,
        'Completed assignments — ' + verification.coverage.completedAssignments,
        'Shortfalls — ' + (verification.coverage.shortfalls?.join(', ') || 'none')
      ] : []), ''
    ] : [])];
  if (qualificationScope(verification)) {
    return [...lines, 'Individual-arm metrics are retained in qualification-arms.json. These arms are excluded from formal statistics.',
      '', '## Limitations', '', ...provenance.limitations.map(item => '- ' + item), ''].join('\n');
  }
  lines.push('Paired differences are C minus H. Positive differences indicate a larger measured value under C.',
    'The JSON tables retain clock-bounded differences, censored episodes, unpaired arm distributions and categorical outcomes.',
    'Quartiles use linear interpolation at (n − 1) × p. See the JSON tables for individual paired values and evidence references.', '');
  for (const scenario of scenarios) {
    lines.push('## ' + scenario.scenario, '',
      `Accepted ${scenario.acceptedPairs} of ${scenario.plannedPairs} planned pairs. ${scenario.attemptedArms} arms started across ${scenario.replacements} replacement rounds and the original plan.`, '',
      '| Measure | Numeric pairs | Categorical pairs | H median | C median | Median C − H | Range C − H | IQR C − H |',
      '| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
    for (const [metric, stats] of Object.entries(scenario.measures)) {
      const d = stats.differencesCMinusH;
      const duration = metric.endsWith('_time') || ['observed_downtime', 'deployment_overhead'].includes(metric);
      const format = value => value == null ? '—' : duration ? (value / 1e6).toFixed(3) + ' ms' : String(value);
      lines.push(`| ${metric.replaceAll('_', ' ')} | ${stats.numericPairs} | ${stats.categoricalPairs} | ${format(stats.H?.median)} | ${format(stats.C?.median)} | ${format(d?.median)} | ${d ? format(d.min) + ' to ' + format(d.max) : '—'} | ${format(d?.iqr)} |`);
    }
    lines.push('', 'Validity counts — ' + JSON.stringify(scenario.validity),
      'Selection counts — ' + JSON.stringify(scenario.selectionStatuses), '');
    if (scenario.recoveryFlow) {
      const flow = scenario.recoveryFlow;
      lines.push(`S3 assigned-arm denominator ${flow.allAssigned}. Fault-acknowledged, adequately observed arms in accepted rounds ${flow.eligible}. In-window recovery ${flow.recoveredInWindow}. Supplementary late recovery observed ${flow.lateObserved}.`, '');
    }
  }
  return [...lines, '## Limitations', '', ...provenance.limitations.map(item => '- ' + item), ''].join('\n');
}

export function writeWorkflowReports(report, directory, { analysisGitRevision, analysisTimestamp } = {}) {
  if ((report.provenance.verification || report.provenance.certification) &&
      !verifiedReports.has(report)) throw new Error('Certification requires the authenticated analysis report');
  const target = join(realpathSync(dirname(resolve(directory))), basename(resolve(directory)));
  if (inside(report.root, target)) throw new Error('Output directory must be outside the collection root');
  if (!/^[a-f0-9]{40}$/.test(analysisGitRevision ?? '') ||
      typeof analysisTimestamp !== 'string' || !Number.isFinite(Date.parse(analysisTimestamp)) || new Date(analysisTimestamp).toISOString() !== analysisTimestamp) {
    throw new Error('Provide exact analysis Git revision and ISO generation timestamp');
  }
  mkdirSync(target, { mode: 0o700 });
  const write = (name, content) => writeFileSync(join(target, name), content, { flag: 'wx', mode: 0o600 });
  const artifacts = {
    'integrity.json': report.audit,
    ...(report.provenance.mode === 'rehearsal'
      ? { 'rehearsal-arms.json': { mode: 'rehearsal', arms: report.rehearsalArms } }
      : qualificationScope(report.provenance.verification)
        ? { 'qualification-arms.json': { mode: report.provenance.mode, formalStatisticalContribution: false, arms: report.rehearsalArms } }
        : { 'inventory.json': report.pairs, 'matched-pairs.json': report.scenarios }),
    'provenance.json': { ...report.provenance, analysisGitRevision, analysisTimestamp }
  };
  for (const [name, value] of Object.entries(artifacts)) write(name, JSON.stringify(value, null, 2) + '\n');
  write('summary.md', markdown(report));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const { positionals, values } = parseArgs({ allowPositionals: true, options: { out: { type: 'string' }, approval: { type: 'string' } } });
    const [command, directory] = positionals;
    if (positionals.length !== 2 || !['audit', 'inspect', 'report'].includes(command) ||
        Boolean(values.out) !== (command === 'report')) {
      throw new Error('Usage: analyze-workflow-collection.mjs audit|inspect <collection> or report <collection> --out <new-directory> [--approval <separate-replay-input.json>]');
    }
    const report = values.approval
      ? await analyzeApprovedWorkflowCollection(directory, JSON.parse(readFileSync(values.approval, 'utf8')))
      : analyzeWorkflowCollection(directory);
    if (command === 'audit') console.log(JSON.stringify(report.audit, null, 2));
    if (command === 'inspect') console.log(JSON.stringify({ provenance: report.provenance, inventory: report.rehearsalArms ?? report.pairs }, null, 2));
    if (command === 'report') {
      const git = await promisify(execFile)('git', ['rev-parse', 'HEAD'], {
        cwd: fileURLToPath(new URL('../../', import.meta.url)), encoding: 'utf8'
      });
      writeWorkflowReports(report, values.out, { analysisGitRevision: git.stdout.trim(),
        analysisTimestamp: new Date().toISOString() });
    }
    if (['blocked', 'trial_integrity_issues'].includes(report.audit.status)) process.exitCode = 1;
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
