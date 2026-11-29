import { digest, insist, isDigest, isNs, parseRecord } from './provenance-records.mjs';

// This stage model is intentionally not an eligibility credential.
export function inspectModernObligations({ catalogueBytes, expectedDigest, events, summary, trial, partial, artifactNames = [] }) {
  insist(isDigest(expectedDigest) && digest(catalogueBytes) === expectedDigest, 'Unknown expected evidence contract');
  const profile = parseRecord(catalogueBytes, { exact: false });
  insist(profile.profile === 'workflow-comparison-modern/v1', 'Unsupported modern profile');
  const byType = name => events.filter(event => event.event === name);
  const issues = [];
  const requireEvidence = (condition, code) => { if (!condition) issues.push(code); };

  const [start] = byType('trial_started');
  requireEvidence(byType('trial_started').length === 1 && start.trialId === trial.trialId &&
    start.scenario === trial.scenario && start.arm === trial.arm, 'trial_identity');
  const driverReached = [profile.driver.intent, profile.driver.finalization, 'driver_start_notification_received',
    'deployment_invoked'].some(name => byType(name).length) ||
    (summary.driver_lifecycle != null && summary.driver_lifecycle.status !== 'unavailable') ||
    summary.execution?.driver != null || artifactNames.some(path => path.endsWith('/run.json') || path.endsWith('/requests.csv'));
  if (driverReached) {
    requireEvidence(byType(profile.driver.intent).length === 1, 'driver_invocation_identity');
    requireEvidence(summary.driver_lifecycle != null && byType(profile.driver.reconciliation).length === 1,
      'driver_lifecycle_required');
    if (!partial) requireEvidence(byType(profile.driver.finalization).length === 1, 'driver_finalization_required');
  }

  if (profile.operator.scenarios.includes(trial.scenario) && trial.arm === profile.operator.arm) {
    const schedule = byType('operator_delay_scheduled');
    const alert = byType('external_alert');
    const [owner] = byType('deployment_returned');
    const switched = owner?.outcome?.status === 'SWITCHED';
    const actionEvidence = summary.workflow?.alert || summary.workflow?.restore ||
      summary.workflow?.restore_outcome || profile.operator.events.some(name => byType(name).length);
    if ((alert.length && switched) || actionEvidence) {
      requireEvidence(schedule.length === 1, 'operator_schedule_required');
      requireEvidence(alert.length === 1, 'operator_alert_required');
    }
    if (schedule.length) {
      requireEvidence(schedule.length === 1 && typeof owner?.outcome?.deployment_id === 'string' &&
        schedule[0].deployment_id === owner.outcome.deployment_id &&
        alert.some(event => event.id === schedule[0].alert_id && isNs(event.host_monotonic_ns) &&
          isNs(schedule[0].due_monotonic_ns) &&
          BigInt(schedule[0].due_monotonic_ns) - BigInt(event.host_monotonic_ns) === BigInt(profile.operator.delayNs)),
      'operator_schedule_linkage');
      const terminals = [...byType('operator_delay_expired'), ...byType('operator_delay_wait_failed')];
      const invokes = byType('operator_restore_invoked');
      const refuses = byType('operator_restore_not_invoked');
      requireEvidence(partial ? terminals.length <= 1 : terminals.length === 1, 'operator_wait_disposition');
      for (const invocation of invokes) {
        requireEvidence(terminals.length === 1 && terminals[0].event === 'operator_delay_expired' &&
          terminals[0].schedule_id === schedule[0].id && invocation.schedule_id === schedule[0].id &&
          invocation.expiry_id === terminals[0].id && refuses.length === 0, 'operator_invocation_linkage');
      }
      if (!partial && invokes.length) {
        requireEvidence(byType('operator_restore_returned').length === 1, 'operator_return_required');
      }
    }
  }
  if (!partial) {
    requireEvidence(byType('operations_settlement').length === 1, 'settlement_required');
    if (summary.reset?.status === 'verified') {
      requireEvidence(byType('reset_verified').length === 1, 'reset_verification_required');
    }
  }
  return issues;
}

export function inspectApprovedTrialContract({ catalogueBytes, expectedDigest, events, summary, trial, index, artifactNames }) {
  const issues = inspectModernObligations({ catalogueBytes, expectedDigest, events, summary, trial,
    partial: index.disposition === 'partial', artifactNames });
  const profile = parseRecord(catalogueBytes, { exact: false });
  const stage = profile.stages[trial.scenario];
  insist(stage, 'Unknown approved scenario');
  const complete = index.disposition === 'complete';
  const count = name => events.filter(event => event.event === name).length;
  const first = name => events.find(event => event.event === name);
  const has = name => count(name) > 0;
  const requires = (test, code) => { if (!test) issues.push(code); };
  const records = new Map(events.map(event => [event.id, event]));
  const ref = (record, name) => record && record.event === name &&
    JSON.stringify(record) === JSON.stringify(records.get(record.id));
  const file = name => artifactNames.some(path => path === name);
  const producer = name => Object.entries(index.producers)
    .some(([key, state]) => key.startsWith(name + '-') && state === 'closed');
  const requiredFiles = names => names.every(file);

  const start = first('trial_started');
  requires(start?.runId === trial.driverRunId && events[0] === start, 'trial_driver_identity');
  const runnerError = first('runner_error');
  const preflightPassed = count('preflight_passed') === 1;
  const preDriver = !preflightPassed && runnerError &&
    (!runnerError.stage || runnerError.stage === 'PREFLIGHT') &&
    ![profile.driver.intent, profile.driver.finalization, 'driver_start_notification_received', 'deployment_invoked',
      'external_probe', 'fault_command_invoked', 'monitor_invoked'].some(has) &&
    !artifactNames.some(path => path.startsWith(trial.driverRunId + '/') || /^(driver|deployment|monitor)\./.test(path));
  requires(preflightPassed || preDriver, 'preflight_disposition');
  if (!complete) return { issues, preDriver: Boolean(preDriver) };

  requires(requiredFiles(profile.artifacts.base), 'required_sealed_artifacts');
  requires(index.missing.length === 0 && Object.values(index.producers).every(status => ['closed', 'not_started'].includes(status)) &&
    producer('scenario_runner') && producer('event_writer') && producer('preflight') &&
    index.producers.settlement === 'closed' && index.producers.post_arm_observer === 'closed',
  'producer_finalization_required');
  const driverFiles = [trial.driverRunId + '/run.json', trial.driverRunId + '/requests.csv', ...profile.artifacts.driverLogs];
  if (preDriver) {
    requires(driverFiles.every(name => index.absent.some(path => path.endsWith('/' + name))) &&
      index.producers.driver_child === 'not_started' && summary.validity?.status !== 'valid',
    'corroborated_pre_driver_absence_required');
  } else {
    // A reached preflight cannot downgrade to the no-Driver branch by deleting
    // intent, process, trace and summary lifecycle records together.
    requires(count(profile.driver.intent) === 1 && count(profile.driver.finalization) === 1 &&
      requiredFiles(driverFiles) && producer('driver_child') && producer('driver_child_streams') &&
      producer('driver_child_ipc'), 'complete_driver_branch_required');
    const expectedArguments = ['tools/driver/driver.js', '--url', start?.frozen?.proxyUrl,
      ...profile.driver.fixedArgs, '--out', summary.directory, '--run-id', trial.driverRunId, '--notify-start'];
    requires(typeof start?.frozen?.proxyUrl === 'string' && typeof summary.directory === 'string' &&
      JSON.stringify(first(profile.driver.intent)?.args) === JSON.stringify(expectedArguments), 'driver_invocation_arguments');
    const notification = first('driver_start_notification_received');
    const closure = first('trigger_admission_closed');
    requires(count('trigger_admission_closed') === 1 && ref(summary.trigger_admission_closure, 'trigger_admission_closed') &&
      (closure?.reason !== 'driver_exit' || closure.source_event_id === first(profile.driver.finalization)?.id),
    'parent_admission_closure_required');
    if (!runnerError || summary.validity?.status === 'valid' || notification) {
      requires(count('driver_start_notification_received') === 1 && notification?.payload?.run_id === trial.driverRunId &&
        notification.payload.clock_alignment && has('prospective_coverage_check'), 'driver_start_and_horizon_required');
    }
  }

  const deployment = first('deployment_returned');
  const deployedBranch = has('deployment_invoked') || deployment || producer('controller') || summary.origin ||
    summary.deployment_invocation || file('deployment.stdout.log') ||
    ![undefined, 'NOT_INVOKED'].includes(summary.workflow?.deployment) ||
    (preflightPassed && !runnerError && stage.deployment && !summary.fault_stage_reason);
  if (deployedBranch && !preDriver) {
    requires(count('deployment_invoked') === 1 && count('deployment_returned') === 1 &&
      requiredFiles(profile.artifacts.controllerLogs) && producer('controller') &&
      deployment?.outcome?.status === summary.workflow?.deployment, 'controller_branch_required');
    requires(count('observer_finished') === 1 && producer('observer') &&
      ref(summary.observer?.end, 'observer_finished') &&
      first('observer_finished').sample_count === count('external_probe') &&
      (!summary.observer.primary_covered || count('external_probe') > 0), 'observer_finalization_required');
  }
  if (deployment?.outcome?.deployment_id) {
    requires(requiredFiles(profile.artifacts.linked) && index.linkedArtifacts?.length === profile.artifacts.linked.length &&
      index.linkedArtifacts.every(({ source }) => source.path.startsWith(deployment.outcome.deployment_id + '/')),
    'linked_controller_evidence_required');
  }

  const monitorReached = has('monitor_invoked') || producer('monitor_worker') ||
    file('monitor.stdout.log') || (trial.arm === 'H' && deployment?.outcome?.status === 'PROMOTED');
  if (monitorReached) {
    requires(trial.arm === 'H' && count('monitor_invoked') === 1 && count('monitor_worker_status') === 1 &&
      count('monitor_finished') === 1 && producer('monitor_worker') && producer('monitor_worker_ipc') &&
      first('monitor_invoked')?.deployment_id === deployment?.outcome?.deployment_id &&
      requiredFiles(profile.artifacts.monitorLogs), 'monitor_branch_required');
    const stop = first('monitor_stop_requested');
    if (stop) requires(stop.source_event_id === first('trigger_admission_closed')?.id, 'monitor_stop_source_required');
    const confirmed = summary.workflow?.locked_confirmation;
    if (trial.scenario === 'S1') {
      const reports = events.filter(event => event.event === 'monitor_report');
      requires(Array.isArray(summary.workflow?.monitor_outcomes) &&
        summary.workflow.monitor_outcomes.length === reports.length &&
        reports.every((report, i) => summary.workflow.monitor_outcomes[i]?.id === report.id &&
          summary.workflow.monitor_outcomes[i]?.status === report.outcome?.status &&
          report.outcome?.deployment_id === deployment.outcome.deployment_id), 's1_monitor_report_source_required');
      if (reports.some(report => ['ROLLED_BACK', 'ROLLBACK_FAILED', 'FINALIZATION_FAILED'].includes(report.outcome?.status))) {
        requires(events.some(event => event.event === stage.monitorTiming &&
          event.marker?.event === 'locked_degradation_confirmed' &&
          event.marker?.deployment_id === deployment.outcome.deployment_id &&
          isNs(event.marker?.occurred_monotonic_ns)), 's1_monitor_timing_source_required');
      }
    } else if (confirmed || summary.workflow?.restore || has('automatic_restore_started')) {
      requires(has(stage.monitorTiming) && (!confirmed || ref(confirmed, 'monitor_locked_confirmation')),
        'monitor_locked_confirmation_required');
    }
  }

  const faultReached = stage.fault !== 'not_applicable' && (has('fault_write_requested') || producer('fault_writer') ||
    summary.preparation?.request || summary.preparation?.acknowledgment || file('fault-write.stdout.log') ||
    (stage.fault === 'pre_deployment' && deployedBranch) || (stage.fault === 'post_rollout' && summary.origin));
  if (faultReached) {
    const request = first('fault_write_requested');
    const invocation = first('fault_command_invoked');
    const returned = first('fault_command_returned');
    const refusal = stage.fault === 'post_rollout' && count('fault_command_invoked') === 0 &&
      returned?.action_id === null && typeof returned.refusal_reason === 'string' && returned.refusal_reason &&
      !has('fault_write_acknowledged') && !summary.origin;
    requires(count('fault_write_requested') === 1 && count('fault_command_returned') === 1 &&
      (refusal || (count('fault_command_invoked') === 1 && returned?.action_id === invocation?.id &&
        (invocation?.request_id ?? invocation?.action_id) === request?.id)) && producer('fault_writer') &&
      requiredFiles(['fault-write.stdout.log', 'fault-write.stderr.log']), 'fault_command_branch_required');
    if (summary.preparation?.acknowledgment || (stage.fault === 'pre_deployment' && deployedBranch) ||
        (stage.fault === 'post_rollout' && summary.origin)) {
      requires(count('fault_write_acknowledged') === 1 && first('fault_write_acknowledged')?.source_event_id === returned?.id &&
        ref(summary.preparation?.acknowledgment, 'fault_write_acknowledged'), 'fault_acknowledgment_required');
    }
    if (stage.fault === 'pre_deployment' && deployedBranch) {
      requires(count('direct_candidate_precondition_probe') === 3 && count('fault_independently_confirmed') === 1 &&
        count('public_stable_precondition_probe') === 1, 's2_fault_confirmation_required');
    }
    if (stage.fault === 'post_rollout') {
      requires(count('candidate_externally_verified') >= 1 && has('post_rollout_horizon_checked') &&
        has('pre_fault_candidate_rechecked') && has('pre_fault_flag_checked') &&
        (!has('fault_write_acknowledged') || has('fault_write_started')), 's3_fault_preparation_required');
    }
  }
  if (stage.fault === 'post_rollout' && !summary.origin) {
    requires(has('fault_stage_not_reached') && summary.fault_stage_reason, 's3_stage_disposition_required');
  }

  if (trial.arm === 'C' && ['S2', 'S3'].includes(trial.scenario) && deployment?.outcome?.status === 'SWITCHED') {
    const closure = first('trigger_admission_closed');
    const limit = summary.trigger_admission_limit_ns;
    const faultStart = first('fault_write_started');
    if (isNs(closure?.host_monotonic_ns) && isNs(limit) && isNs(deployment.host_monotonic_ns) &&
        BigInt(deployment.host_monotonic_ns) < BigInt(closure.host_monotonic_ns) &&
        (trial.scenario === 'S2' || (isNs(faultStart?.host_monotonic_ns) && has('fault_write_acknowledged')))) {
      const cutoff = BigInt(limit) < BigInt(closure.host_monotonic_ns) ? BigInt(limit) : BigInt(closure.host_monotonic_ns);
      let streak = 0;
      for (const sample of events.filter(event => event.event === 'external_probe')) {
        if (!isNs(sample.host_monotonic_ns) || BigInt(sample.host_monotonic_ns) >= cutoff) continue;
        if (trial.scenario === 'S3' && (!isNs(sample.started_monotonic_ns) ||
            BigInt(sample.started_monotonic_ns) < BigInt(faultStart.host_monotonic_ns))) continue;
        streak = sample.observation?.http_status === 500 && sample.observation.version === '2.0.0' ? streak + 1 : 0;
        if (streak === 3) {
          requires(count('external_alert') === 1 && count('operator_delay_scheduled') === 1,
            'corroborated_operator_branch_required');
          break;
        }
      }
    }
  }
  if (has('operator_delay_scheduled')) {
    requires(count('operator_restore_invoked') + count('operator_restore_not_invoked') === 1,
      'operator_action_disposition_required');
  }
  if (first('operator_restore_returned')?.execution) {
    requires(requiredFiles(['operator-restore.stdout.log', 'operator-restore.stderr.log']), 'operator_capture_required');
  }
  if (summary.reset?.status === 'verified') {
    requires(producer('reset') && ref(summary.reset.event, 'reset_verified'), 'reset_source_required');
  }
  for (const [trigger, terminal, names] of [
    ['cleanup_restore_started', ['cleanup_restore_returned', 'cleanup_restore_failed'], []],
    ['cleanup_restore_invoked', ['cleanup_restore_returned', 'cleanup_blocked_or_failed'], []],
    ['cleanup_fault_clear_invoked', ['cleanup_fault_clear_returned'], ['fault-clear.stdout.log', 'fault-clear.stderr.log']]
  ]) {
    if (has(trigger)) requires(terminal.some(has) && requiredFiles(names), 'cleanup_terminal_required');
  }
  return { issues, preDriver: Boolean(preDriver) };
}
