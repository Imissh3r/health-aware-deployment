import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import fs, { cpSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { syncBuiltinESMExports } from 'node:module';
import { generateCollectionManifest, generateRehearsalManifest, initializeCollection, openCollection } from './formal-collection.mjs';
import { ledgerPrefix, openCommitments } from './provenance-receipts.mjs';
import { candidatePreflightChecks, monitorAdmission, preflightDiagnostic, readWorkload, runFormalHealthyRelease } from './run-formal-healthy-release.mjs';
import { runFormalFaultyCandidate } from './run-formal-faulty-candidate.mjs';
import { replayRunnerBranch } from './analyze-workflow-collection.test.mjs';
import { observeProxy } from '../controller/observe-proxy.mjs';

import { deriveEnvironmentEpoch } from './provenance-admission.mjs';
import { canonical, digest, identity, publishOnce } from './provenance-records.mjs';
import { sealRunnerEvidence, verifyRunnerSeal } from './provenance-seal.mjs';

const second = 1_000_000_000n;
const base = 1_000n * second;
const frozen = {
  project: 's1-fixture', proxyUrl: 'http://127.0.0.1:18080/api/work',
  stableConfigSha256: '0'.repeat(64), environmentFingerprint: 's1-fixture'
};
const clear = { deployment_id: null, pending_deployment_id: null };
const owner = { deployment_id: 'fixture-deployment', pending_deployment_id: null };
const success = version => ({ http_status: 200, version });

async function fixture(t, config = {}) {
  const evidenceRoot = config.input?.evidenceRoot ?? await mkdtemp(join(tmpdir(), 'formal-s1-'));
  if (!config.input) t.after(() => rm(evidenceRoot, { recursive: true, force: true }));
  const arm = config.input?.arm ?? config.arm ?? 'H';
  let now = base;
  let state = clear;
  let deployAt;
  let stopped = false;
  let monitorStops = 0;
  let faulted = false;
  const tasks = [];
  const trace = [];
  const schedule = (at, callback) => tasks.push({ at, callback });
  const start = base + second;
  const projection = {
    version: 1, source: 'process.hrtime.bigint',
    start_before_ns: String(start - 10n), start_after_ns: String(start + 10n)
  };
  const finished = Promise.withResolvers();
  const ops = {
    now: () => now,
    waitUntil(at, signal) {
      if (at <= now || signal?.aborted) return Promise.resolve();
      return new Promise(resolve => {
        const wake = () => {
          signal?.removeEventListener('abort', wake);
          resolve();
        };
        if (signal) signal.addEventListener('abort', wake, { once: true });
        schedule(at, () => { if (!signal?.aborted) wake(); });
      });
    },
    async preflight() {
      if (config.preflightFails) throw new Error('frozen snapshot mismatch');
      return { ok: true };
    },
    routingState: () => state,
    startDriver(args, onMessage) {
      const arg = name => args[args.indexOf('--' + name) + 1];
      assert.ok(args.includes('--notify-start'));
      assert.deepEqual(['rate', 'duration', 'warmup', 'timeout', 'max-concurrency', 'max-lateness'].map(arg),
        ['5', '120', '5', '3000', '50', '200']);
      const runId = arg('run-id');
      const finishAt = start + BigInt(Math.round((config.finish ?? 120) * 1e9));
      if (!config.noNotification) {
        schedule(start + 20n, () => onMessage({ event: 'driver_start', run_id: runId, clock_alignment: projection }));
      }
      const finish = () => {
        if (stopped) return;
        trace.push(['driver_finish', now]);
        const output = join(arg('out'), runId);
        mkdirSync(output);
        const options = {
          rate: 5, duration_seconds: 120, warmup_seconds: 5,
          timeout_ms: 3000, max_concurrency: 50, max_lateness_ms: 200
        };
        const duration = config.finish ?? 120;
        const complete = duration >= 120 || config.finalSlotDrain;
        const run = { run_id: runId, ...(config.approved && { git: { commit: 'a'.repeat(40), working_tree: 'clean' } }), status: complete ? 'complete' : 'incomplete',
          options, target_url: frozen.proxyUrl,
          clock_alignment: { ...projection,
            ...(config.badFinalClock && { start_before_ns: String(start - 11n) }),
            end_before_ns: String(finishAt - 10n), end_after_ns: String(finishAt),
            elapsed_ns: String(finishAt - start)
          } };
        writeFileSync(join(output, 'run.json'), JSON.stringify(run));
        const header = 'run_id,seq,scheduled_ms,dispatched_ms,completed_ms,dispatch_delay_ms,latency_ms,outcome,http_status,error_code,miss_reason,version,warmup';
        const rows = Array.from({ length: complete ? 600 : duration * 5 }, (_, index) => {
          const ms = index * 200;
          const relative = start + BigInt(ms) * 1_000_000n - (deployAt ?? finishAt);
          const candidateBegins = config.earlyRegression ? 1_600_000_000n : second;
          const version = !config.failure && relative > candidateBegins &&
            (!config.regression || relative < 10n * second) &&
            (!config.earlyRegression || relative < 2n * second || relative >= 4n * second) ? '2.0.0' : '1.0.0';
          return [runId, index + 1, ms, ms, ms + 10, 0, 10, 'ok', 200, '', '', version, ms < 5000].join(',');
        });
        writeFileSync(join(output, 'requests.csv'), [header, ...rows].join('\n') + '\n');
        finished.resolve(config.unconfirmedDriver ? { signal: 'SIGTERM' } : { exitCode: complete ? 0 : 1 });
      };
      schedule(finishAt, () => {
        if (config.pending === 'driver') void config.release.promise.then(finish);
        else finish();
      });
      return { finished: finished.promise, hardStopAt: now + 160n * second, stop() { stopped = true; finished.resolve({ signal: 'SIGTERM' }); } };
    },
    driverRunning() {
      if (config.slowWarmup) now += 75n * second;
      return !stopped;
    },
    async deploy() {
      deployAt = now;
      trace.push(['deploy', now]);
      if (config.deploymentDelay) await ops.waitUntil(now + BigInt(config.deploymentDelay) * second);
      if (config.deploymentTimeout) {
        const timedOut = Promise.withResolvers();
        schedule(now + 5n * second, () => {
          state = config.timeoutState ?? clear;
          timedOut.resolve({
            timedOut: true, signal: 'SIGKILL', error: 'fixture timeout',
            stdout: 'partial deployment output', stderr: 'deployment diagnostics'
          });
        });
        return timedOut.promise;
      }
      if (!config.failure) state = owner;
      const status = config.failure ?? (arm === 'H' ? 'PROMOTED' : 'SWITCHED');
      return { exitCode: config.failure ? 1 : 0, stdout: JSON.stringify({
        event: arm === 'H' ? 'candidate_promotion' : 'conventional_release', action: 'switch',
        status, ...(config.failure ? {} : { deployment_id: owner.deployment_id })
      }) };
    },
    startMonitor(_id, horizon, report) {
      trace.push(['monitor', now]);
      const done = Promise.withResolvers();
      if (config.regression) schedule(deployAt + 10n * second, () => {
        state = clear;
        if (config.approved) report({ type: 'timing', value: { event: 'locked_degradation_confirmed',
          occurred_monotonic_ns: String(now), deployment_id: owner.deployment_id } });
        report({ type: 'report', value: { status: 'ROLLED_BACK',
          ...(config.approved && { deployment_id: owner.deployment_id }) } });
        if (config.approved) report({ type: 'status', value: { status: 'ROLLED_BACK' } });
        done.resolve({ exitCode: 0 });
      });
      if (config.foreignOwner) schedule(deployAt + 30n * second, () => {
        state = { ...owner, deployment_id: 'foreign' };
      });
      if (config.hungMonitor) schedule(horizon + 45n * second, () => done.resolve({ exitCode: 0 }));
      return { finished: done.promise, stop() {
        monitorStops++;
        trace.push(['monitor_stop', now]);
        if (!config.hungMonitor) done.resolve({ exitCode: 0 });
        if (config.lateMonitorCallback) queueMicrotask(() =>
          report({ type: 'status', value: { status: 'ADMISSION_CLOSED' } }));
      } };
    },
    async writeFault(onInvoke) { onInvoke(); faulted = true; return { exitCode: 0 }; },
    async candidateProbe(path) {
      now += 20_000_000n;
      return { http_status: path === '/api/work' ? 500 : 200,
        version: path === '/api/work' ? '2.0.0' : null, completed_monotonic_ns: String(now) };
    },
    async faultState() { return { present: faulted }; },
    async verifyStableForFaultClear() { assert.equal(state, clear); },
    async clearFault() { faulted = false; return { exitCode: 0 }; },
    async observe() {
      if (config.pending === 'observer' && deployAt !== undefined) await config.release.promise;
      if (deployAt === undefined) return success('1.0.0');
      if (config.observerFails) throw new Error('observer unavailable');
      trace.push(['probe', now]);
      const relative = now - deployAt;
      if (config.delayedObserver && relative >= 5n * second) await ops.waitUntil(now + 75n * second);
      const regression = config.earlyRegression && relative >= 2n * second && relative < 4n * second;
      return success(state === owner && !regression ? '2.0.0' : '1.0.0');
    },
    async restore(_arm, _owner, onControllerResult) {
      trace.push(['restore', now]);
      if (config.cleanupTimeout) {
        const result = { status: 'RESTORED', event: 'conventional_release', action: 'restore',
          deployment_id: owner.deployment_id };
        onControllerResult({ timedOut: true, signal: 'SIGKILL', error: 'fixture timeout',
          stdout: JSON.stringify(result), stderr: 'restore diagnostics' });
        return result;
      }
      if (config.cleanupFails) throw new Error('restore failed');
      state = clear;
      return { status: 'RESTORED' };
    },
    async reset() {
      trace.push(['reset', now]);
      assert.equal(state, clear);
      if (config.resetDiagnostics) throw Object.assign(new Error('stable route unverified'), { resetVerification: config.resetDiagnostics });
      if (config.resetFails) throw new Error('stable route unverified');
      return { cleared: true };
    }
  };
  const input = config.input ?? { arm, trialId: 'trial', evidenceRoot, accountEvidence: config.accountEvidence,
    frozen: config.accountEvidence ? { ...frozen, stableConfigSha256: digest('stable configuration') } : frozen };
  const run = config.scenario === 'S2' ? runFormalFaultyCandidate : runFormalHealthyRelease;
  const result = run(input, ops);
  let done = false;
  result.then(() => { done = true; }, () => { done = true; });
  for (let tick = 0; !done && tick < 400; tick++) {
    await new Promise(resolve => setImmediate(resolve));
    if (done) break;
    tasks.sort((a, b) => a.at < b.at ? -1 : a.at > b.at ? 1 : 0);
    const next = tasks.shift();
    assert.ok(next, 'Runner stalled without a scheduled operation');
    if (now < next.at) now = next.at;
    next.callback();
    if (config.pending && now >= (config.pending === 'driver' ? base + 160n * second : start + 150n * second)) {
      await config.release.promise;
    }
  }
  assert.ok(done, 'Runner did not settle');
  const summary = await result;
  const read = name => readFile(join(summary.directory, name), 'utf8');
  return {
    summary, trace, monitorStops, input, ops, read,
    classifier: JSON.parse(await read('classifier.json')),
    events: (await read('events.jsonl')).trimEnd().split('\n').map(JSON.parse)
  };
}

test('H uses the measured bracket, verifies candidate independently, and cleans up after drain', async t => {
  const { summary, trace, classifier, events, input, ops } = await fixture(t);
  assert.equal(summary.validity.status, 'valid');
  assert.equal(summary.workflow.deployment, 'PROMOTED');
  assert.equal(summary.nextArmAllowed, true);
  assert.equal(summary.client_coverage.clock_matches, true);
  assert.equal(classifier.result.candidate.primary.status, 'observed');
  assert.equal(classifier.result.candidate.primary.milestone.requestIds.length, 3);
  assert.equal(classifier.result.accounting.offered.length, 300);
  assert.equal(summary.observer.verification.sample_ids.length, 3);
  const arrival = events.find(event => event.event === 'driver_start_notification_received');
  const inv = BigInt(summary.origin.host_monotonic_ns);
  assert.equal(inv, BigInt(arrival.payload.clock_alignment.start_after_ns) + 5n * second);
  assert.notEqual(arrival.host_monotonic_ns, arrival.payload.clock_alignment.start_after_ns);
  assert.ok(trace.find(([event]) => event === 'restore')[1] >= trace.find(([event]) => event === 'driver_finish')[1]);
  assert.ok(events.some(event => event.event === 'external_probe' && event.after_primary_cutoff));
  await assert.rejects(runFormalHealthyRelease(input, ops), { code: 'EEXIST' });
});

test('C switches and uses the same client classifier without a monitor', async t => {
  const { summary, classifier, trace, monitorStops } = await fixture(t, { arm: 'C' });
  assert.equal(summary.workflow.deployment, 'SWITCHED');
  assert.equal(classifier.result.candidate.primary.status, 'observed');
  assert.equal(summary.validity.status, 'valid');
  assert.equal(monitorStops, 0);
  assert.ok(!trace.some(([event]) => event === 'monitor'));
});

for (const [arm, failure] of [['H', 'PROMOTION_BLOCKED'], ['H', 'PROMOTION_FAILED'], ['C', 'FAILED']]) {
  test(`${arm} ${failure} remains a measured adverse outcome through cutoff`, async t => {
    const { summary, classifier, trace } = await fixture(t, { arm, failure });
    assert.equal(summary.workflow.deployment, failure);
    assert.equal(summary.validity.status, 'valid');
    assert.equal(summary.observer.primary_covered, true);
    assert.equal(classifier.result.candidate.primary.status, 'not_observed');
    assert.ok(trace.some(([event, at]) => event === 'probe' && at > BigInt(summary.origin.cutoff_ns)));
    assert.equal(summary.cleanup.status, 'not_required');
  });
}

test('missing startup and a delayed warm-up cannot invoke deployment', async t => {
  for (const config of [{ noNotification: true }, { slowWarmup: true }]) {
    const { summary, trace } = await fixture(t, config);
    assert.equal(summary.workflow.deployment, 'NOT_INVOKED');
    assert.equal(summary.validity.status, 'invalid');
    assert.ok(!trace.some(([event]) => ['deploy', 'restore'].includes(event)));
  }
});

test('an observer failure leaves independently usable client evidence', async t => {
  const { summary, classifier } = await fixture(t, { observerFails: true });
  assert.equal(summary.observer.status, 'failed');
  assert.equal(summary.metrics.external_verification, 'insufficient');
  assert.equal(summary.metrics.request_accounting, 'complete');
  assert.equal(classifier.result.candidate.primary.status, 'observed');
  assert.equal(summary.validity.status, 'needs_review');
});

test('early driver finalization is a coverage problem and never causes early cleanup', async t => {
  const { summary, trace } = await fixture(t, { finish: 55 });
  assert.equal(summary.client_coverage.primary_covered, false);
  assert.equal(summary.observer.primary_covered, true);
  assert.equal(summary.validity.status, 'needs_review');
  assert.ok(trace.find(([event]) => event === 'restore')[1] >= BigInt(summary.origin.cutoff_ns));
});

test('final bracket mismatch makes the measurement invalid while preserving raw classification', async t => {
  const { summary, classifier } = await fixture(t, { badFinalClock: true });
  assert.equal(summary.client_coverage.clock_matches, false);
  assert.equal(summary.validity.status, 'invalid');
  assert.equal(classifier.result.candidate.primary.status, 'observed');
});

test('an unexpected rollback is preserved and does not invalidate an observed trial', async t => {
  const { summary } = await fixture(t, { regression: true });
  assert.equal(summary.workflow.deployment, 'PROMOTED');
  assert.equal(summary.workflow.monitor_outcomes[0].status, 'ROLLED_BACK');
  assert.ok(summary.workflow.route_regressions.length > 0);
  assert.equal(summary.cleanup.status, 'not_required');
  assert.equal(summary.validity.status, 'valid');
});

test('cleanup failure preserves classification and blocks continuation', async t => {
  const { summary, trace, classifier } = await fixture(t, { cleanupFails: true });
  assert.equal(summary.cleanup.status, 'failed');
  assert.equal(summary.nextArmAllowed, false);
  assert.equal(summary.validity.status, 'valid');
  assert.equal(classifier.result.candidate.primary.status, 'observed');
  assert.ok(!trace.some(([event]) => event === 'reset'));
});

test('foreign ownership and unsettled monitoring block restore and reset', async t => {
  for (const config of [{ foreignOwner: true }, { hungMonitor: true }]) {
    const { summary, trace } = await fixture(t, config);
    assert.equal(summary.nextArmAllowed, false);
    assert.equal(summary.cleanup.status, 'blocked');
    assert.ok(!trace.some(([event]) => ['restore', 'reset'].includes(event)));
  }
});


test('preflight and post-cleanup reset failures preserve their separate evidence', async t => {
  const blocked = await fixture(t, { preflightFails: true });
  assert.equal(blocked.summary.validity.status, 'invalid');
  assert.equal(blocked.summary.nextArmAllowed, false);
  assert.equal(blocked.events[0].event, 'trial_started');
  assert.deepEqual(blocked.trace, []);

  const unverified = await fixture(t, { resetFails: true });
  assert.equal(unverified.summary.cleanup.status, 'completed');
  assert.equal(unverified.summary.reset.status, 'failed');
  assert.equal(unverified.summary.validity.status, 'valid');
  assert.equal(unverified.summary.nextArmAllowed, false);
  assert.equal(unverified.classifier.result.candidate.primary.status, 'observed');
});


test('early stable regression survives subsequent external and client verification', async t => {
  const { summary, classifier, events } = await fixture(t, { earlyRegression: true });
  const externalFirst = BigInt(summary.observer.first_candidate.host_monotonic_ns);
  const externalVerified = BigInt(summary.observer.verification.host_monotonic_ns);
  const externalRegressions = events.filter(event => summary.workflow.route_regressions.includes(event.id));
  assert.ok(externalRegressions.some(event => event.observation.version === '1.0.0' &&
    externalFirst < BigInt(event.host_monotonic_ns) && BigInt(event.host_monotonic_ns) < externalVerified));

  const result = classifier.result;
  const clientFirst = BigInt(result.candidate.firstSuccess.completion[1]);
  const clientVerified = BigInt(result.candidate.primary.milestone.certification[0]);
  const clientRegressions = result.trace.rows.filter(row => summary.workflow.client_route_regression_request_ids.includes(row.seq));
  assert.ok(clientRegressions.some(row => row.version === '1.0.0' &&
    clientFirst < BigInt(row.dispatch_time[0]) && BigInt(row.completion_time[1]) < clientVerified));
});

test('deployment timeout retains controller evidence and blocks cleanup even if ownership looks clear', async t => {
  for (const timeoutState of [clear, { deployment_id: null, pending_deployment_id: 'foreign' }]) {
    const { summary, trace, classifier, read } = await fixture(t, { deploymentTimeout: true, timeoutState });
    assert.equal(summary.controller.timed_out, true);
    assert.equal(summary.controller.signal, 'SIGKILL');
    assert.equal(summary.workflow.deployment, 'UNKNOWN');
    assert.equal(summary.cleanup.status, 'blocked');
    assert.equal(summary.reset.status, 'unverified');
    assert.equal(summary.nextArmAllowed, false);
    assert.ok(trace.some(([event, at]) => event === 'probe' && at > BigInt(summary.origin.cutoff_ns)));
    assert.ok(!trace.some(([event]) => ['restore', 'reset'].includes(event)));
    assert.equal(classifier.result.accounting.completeness, 'complete');
    assert.equal(await read('deployment.stdout.log'), 'partial deployment output');
    assert.equal(await read('deployment.stderr.log'), 'deployment diagnostics');
  }
});

test('conventional cleanup timeout retains evidence and cannot certify restoration', async t => {
  const { summary, trace, classifier, read, events } = await fixture(t, { arm: 'C', cleanupTimeout: true });
  assert.equal(summary.cleanup.status, 'timed_out');
  assert.equal(summary.reset.status, 'unverified');
  assert.equal(summary.nextArmAllowed, false);
  assert.equal(summary.validity.status, 'valid');
  assert.equal(classifier.result.candidate.primary.status, 'observed');
  assert.ok(!trace.some(([event]) => event === 'reset'));
  assert.equal(events.find(event => event.id === summary.cleanup.event.controller_event_id).timed_out, true);
  assert.equal(JSON.parse(await read('cleanup-controller.stdout.log')).status, 'RESTORED');
  assert.equal(await read('cleanup-controller.stderr.log'), 'restore diagnostics');
});

test('observed Driver exit prevents late promotion from starting a monitor', async t => {
  const { summary, events, trace } = await fixture(t, { finish: 12, deploymentDelay: 10 });
  assert.equal(summary.trigger_admission_closure.reason, 'driver_exit');
  assert.equal(summary.trigger_admission_closure.source_event_id, summary.driver.id);
  assert.equal(events.filter(event => event.event === 'trigger_admission_closed').length, 1);
  assert.ok(!trace.some(([name]) => name === 'monitor'));
  assert.equal(summary.driver_lifecycle.status, 'abnormal_or_incomplete');
});

test('normal final-slot drain closes admission before the prospective horizon', async t => {
  const { summary, events, monitorStops } = await fixture(t, { finish: 119.9, finalSlotDrain: true, deploymentDelay: 2 });
  assert.equal(summary.driver_lifecycle.status, 'normal_drain');
  assert.equal(summary.driver_lifecycle.last_observed_scheduled_slot.seq, 600);
  assert.ok(BigInt(summary.trigger_admission_closure.host_monotonic_ns) < BigInt(summary.trigger_admission_limit_ns));
  assert.equal(events.filter(event => event.event === 'monitor_stop_requested').length, 1);
  assert.equal(monitorStops, 1);
});

test('monitor admission orders closure against the final lock-held gate', async () => {
  const marker = { event: 'locked_degradation_confirmed' };
  for (const order of ['before_lock', 'during_confirmation', 'after_admission', 'horizon']) {
    let now = 0n;
    const closures = [];
    const gate = monitorAdmission(10n, () => now, value => closures.push(value));
    const takeLock = Promise.withResolvers();
    const confirmed = Promise.withResolvers();
    const owned = Promise.withResolvers();
    const settlement = Promise.withResolvers();
    const done = (async () => {
      await takeLock.promise;
      gate.check();
      await confirmed.promise;
      return gate.recover(() => {
        owned.resolve();
        return settlement.promise;
      });
    })();
    if (order === 'before_lock') gate.close('parent_stop_received');
    takeLock.resolve();
    await Promise.resolve();
    if (order === 'during_confirmation') gate.close('parent_stop_received');
    if (order === 'horizon') now = 10n;
    confirmed.resolve();
    if (order === 'after_admission') {
      await owned.promise;
      gate.close('parent_stop_received');
      settlement.resolve('settled');
      assert.equal(await done, 'settled');
      assert.equal(gate.allowsTiming(marker), true);
    } else {
      await assert.rejects(done, error => error === gate.denied);
      assert.equal(gate.allowsTiming(marker), false);
    }
    gate.close('duplicate');
    assert.equal(closures.length, 1);
  }
});

test('diagnostic proxy observations are bounded and use exactly one mocked request', async () => {
  for (const [status, version, error, category] of [
    [503, null, null, null], [200, '2.0.0', null, null],
    [null, null, new Error('private request text'), 'request_failed'],
    [200, null, new SyntaxError('private body'), 'invalid_json'],
    [200, null, new DOMException('private body', 'TimeoutError'), 'timeout']
  ]) {
    let calls = 0;
    const observation = await observeProxy(1000, { diagnostics: true, request: async () => {
      calls++;
      if (status === null) throw error;
      return { status, body: { cancel() {} }, async json() {
        if (error) throw error;
        return { version };
      } };
    } });
    const diagnostic = preflightDiagnostic('stable_public_workload', 1000, observation, 'status_version', '1.0.0');
    assert.equal(calls, 1);
    assert.equal(diagnostic.actual_http_status, status);
    assert.equal(diagnostic.actual_version, version);
    assert.equal(diagnostic.error_category, category);
    assert.match(diagnostic.elapsed_ns, /^\d+$/);
    assert.doesNotMatch(JSON.stringify(diagnostic), /private/);
  }
  assert.deepEqual(preflightDiagnostic('candidate_workload', 1500, {
    version: 'private-response', error_category: 'private-error', elapsed_ns: 'private-timing'
  }, 'candidate_health_readiness_and_workload', '2.0.0'), {
    check: 'candidate_workload', deadline_ms: 1500, failed_predicate: 'candidate_health_readiness_and_workload',
    expected_http_status: 200, expected_version: '2.0.0', actual_http_status: null, actual_version: null,
    elapsed_ns: null, error_category: null
  });
});

test('candidate preflight enforces original checks and emits only bounded failure facts', () => {
  const pass = ['/health', '/ready', '/api/work'].map((endpoint, index) =>
    ({ endpoint, status: 200, version: index === 2 ? '2.0.0' : null }));
  assert.deepEqual(candidatePreflightChecks(JSON.stringify(pass), '99'), pass);
  for (const [index, observation, expected] of [
    [0, { status: 503 }, 'candidate_health'],
    [1, { status: null, error_category: 'request_failed' }, 'candidate_readiness'],
    [2, { status: 200, version: '1.0.0' }, 'candidate_workload'],
    [2, { status: 200, version: 'private-token', error_category: 'invalid_json' }, 'candidate_workload']
  ]) {
    const checks = structuredClone(pass);
    Object.assign(checks[index], { elapsed_ns: '42' }, observation);
    assert.throws(() => candidatePreflightChecks(JSON.stringify(checks), '99'), error => {
      assert.equal(error.diagnostic.check, expected);
      assert.equal(error.diagnostic.actual_http_status, observation.status);
      assert.equal(error.diagnostic.elapsed_ns, '42');
      assert.doesNotMatch(JSON.stringify(error.diagnostic), /private-token/);
      return true;
    });
  }
  assert.throws(() => candidatePreflightChecks('private body', '99'), error =>
    error.diagnostic.error_category === 'invalid_json' && !JSON.stringify(error.diagnostic).includes('private body'));
});

test('Driver exit before startup notification closes admission without deployment', async t => {
  const { summary, trace, events } = await fixture(t, { finish: 2, noNotification: true });
  assert.equal(summary.trigger_admission_limit_ns, null);
  assert.equal(summary.trigger_admission_closure.source_event_id, summary.driver.id);
  assert.ok(!trace.some(([name]) => name === 'deploy'));
  assert.equal(events.filter(event => event.event === 'trigger_admission_closed').length, 1);
});

test('monitor stop precedes a delayed observer finalization', async t => {
  const { summary, events } = await fixture(t, { finish: 12, delayedObserver: true });
  const stop = events.find(event => event.event === 'monitor_stop_requested');
  assert.equal(stop.source_event_id, summary.trigger_admission_closure.id);
  assert.ok(BigInt(stop.host_monotonic_ns) < BigInt(summary.observer.end.host_monotonic_ns));
  assert.equal(summary.trigger_admission_closure.reason, 'driver_exit');
});


test('Driver replay consumes only the supplied verified artifact buffers', () => {
  const paths = [];
  const read = path => {
    paths.push(path);
    if (path === 'run/run.json') return Buffer.from('{"run_id":"run"}');
    assert.equal(path, 'run/requests.csv');
    return Buffer.from('run_id,seq,scheduled_ms,dispatched_ms,completed_ms,dispatch_delay_ms,latency_ms,outcome,http_status,error_code,miss_reason,version,warmup\n');
  };
  const workload = readWorkload('/unused-fixture-path', 'run', read);
  assert.deepEqual(paths, ['run/run.json', 'run/requests.csv']);
  assert.deepEqual(workload.run.value, { run_id: 'run' });
  assert.deepEqual(workload.requests.value, []);
});


function sealFixture(result, deployment = null, postArm = { fixture: true }) {
  const root = dirname(result.directory);
  const linked = join(root, 'linked');
  if (deployment) {
    const path = join(linked, deployment);
    mkdirSync(path, { recursive: true });
    writeFileSync(join(path, 'deployment.json'), JSON.stringify({ deployment_id: deployment }));
    writeFileSync(join(path, 'previous-nginx.conf'), 'stable configuration');
    writeFileSync(join(path, 'candidate-nginx.conf'), 'candidate configuration');
  }
  return { root, index: sealRunnerEvidence({ result, root, prefix: 'trial',
    trial: { trialId: result.trialId, driverRunId: result.runId, scenario: result.scenario, arm: result.arm },
    linked: deployment ? linked : undefined, postArm }) };
}


test('S1 producer evidence seals exact linked snapshots and refuses a missing Driver output', async t => {
  const { summary } = await fixture(t, { arm: 'C', accountEvidence: true });
  const { root, index } = sealFixture(summary, owner.deployment_id);
  assert.equal(index.disposition, 'complete', JSON.stringify(index.producers));
  assert.equal(index.linkedArtifacts.length, 3);
  const relocated = await mkdtemp(join(tmpdir(), 'r02b-relocated-'));
  t.after(() => rm(relocated, { recursive: true, force: true }));
  cpSync(join(root, 'trial'), join(relocated, 'trial'), { recursive: true });
  const bytes = verifyRunnerSeal(index, { collection: relocated }, 'trial');
  assert.equal(bytes.get('collection:trial/controller-candidate-nginx.conf').toString(), 'candidate configuration');
  writeFileSync(join(relocated, 'trial/controller-candidate-nginx.conf'), 'substitution');
  assert.throws(() => verifyRunnerSeal(index, { collection: relocated }, 'trial'), /bytes differ/);

  const missing = await fixture(t, { arm: 'C', accountEvidence: true });
  await rm(join(missing.summary.directory, missing.summary.runId, 'requests.csv'));
  const partial = sealFixture(missing.summary, owner.deployment_id).index;
  assert.equal(partial.disposition, 'partial');
  assert.ok(partial.missing.some(path => path.endsWith('/requests.csv')));
});

test('S1 producer evidence distinguishes worker pending and legitimate preflight absence', async t => {
  const hung = await fixture(t, { accountEvidence: true, hungMonitor: true });
  const { root, index: partial } = sealFixture(hung.summary);
  assert.equal(partial.disposition, 'partial');
  assert.ok(Object.entries(partial.producers).some(([id, state]) => id.startsWith('monitor_worker-') && state === 'pending'));
  const eventCopy = partial.snapshotSources.find(({ source }) => source.path === 'trial/events.jsonl');
  writeFileSync(join(root, eventCopy.source.path), 'late raw producer write');
  assert.equal(digest(readFileSync(join(root, eventCopy.snapshot.path))), eventCopy.snapshot.sha256);
  assert.throws(() => verifyRunnerSeal(partial, { collection: root }, 'trial'), /incomplete/);

  const late = await fixture(t, { accountEvidence: true, lateMonitorCallback: true });
  const lateIndex = sealFixture(late.summary).index;
  assert.equal(lateIndex.disposition, 'partial');
  assert.ok(Object.entries(lateIndex.producers).some(([id, state]) => id.startsWith('monitor_worker_ipc-') && state === 'uncertain'));

  const preflight = await fixture(t, { accountEvidence: true, preflightFails: true });
  const complete = sealFixture(preflight.summary).index;
  assert.equal(complete.disposition, 'complete', JSON.stringify(complete.producers));
  assert.equal(complete.producers.driver_child, 'not_started');
  assert.ok(complete.absent.some(path => path.endsWith('/run.json')));
});


test('S1 producer evidence leaves Driver streams unconfirmed on signalled close', async t => {
  const { summary } = await fixture(t, { arm: 'C', accountEvidence: true, unconfirmedDriver: true });
  const { index } = sealFixture(summary);
  assert.equal(index.disposition, 'partial');
  assert.ok(Object.entries(index.producers).some(([id, state]) => id.startsWith('driver_child_streams-') && state === 'uncertain'));
});

test('S1 producer evidence binds terminal commitments and preserves holds after publication interruption', async t => {
  for (const example of ['complete', 'epoch-drift', 'publication-failure', 'pending-driver',
    'pending-observer', 'pending-publication-failure']) {
    const parent = await mkdtemp(join(tmpdir(), 'r02b-seal-'));
    t.after(() => rm(parent, { recursive: true, force: true }));
    const candidate = join(parent, 'candidate');
    const commitments = join(parent, 'store');
    const gitRevision = 'a'.repeat(40);
    const environment = { ...frozen, host: 'fixture', stableConfigSha256: digest('stable configuration'),
      environmentFingerprint: '1'.repeat(64), composeConfigSha256: '2'.repeat(64),
      composeConfigRef: 'fixture:compose', preflightRef: 'fixture:preflight', imageDigests: { app: 'sha256:' + '2'.repeat(64) } };
    const pending = example.startsWith('pending-');
    const failure = example.endsWith('publication-failure');
    const scenario = example === 'pending-observer' ? 'S2' : 'S1';
    const release = Promise.withResolvers();
    let late;
    let postCalls = 0;
    const manifest = pending ? generateRehearsalManifest({ sessionId: 'r02b', gitRevision,
      frozen: { ...environment, project: 'health-aware-workflow-comparison' }, arms: [{ scenario, arm: 'H' }] })
      : generateCollectionManifest({ seed: '01', gitRevision, frozen: environment });
    initializeCollection(candidate, manifest, { mode: 'fixture' });
    const facts = { topology: 'offline' };
    const approval = { mode: 'fixture', collection: 'r02b', environmentSha256: identity('approved-environment', facts),
      manifestSha256: digest(readFileSync(join(candidate, 'manifest.json'))) };
    const approvalId = identity('approval', approval);
    mkdirSync(join(commitments, 'r02b', 'commitments'), { recursive: true });
    publishOnce(commitments, 'r02b/approval.json', canonical(approval));
    const store = openCommitments({ root: commitments, repository: process.cwd(), candidate,
      collection: 'r02b', approvalId });
    let head = store.retain({ approval: approvalId, collection: 'r02b', kind: 'genesis', sequence: 1,
      predecessor: null, prefix: ledgerPrefix([], 0), count: 0, associated: null, producer: 'test',
      retainedAt: '2026-11-28T00:00:00.000Z' }, [], null).id;
    const placement = join(candidate, 'controller-evidence', owner.deployment_id);
    mkdirSync(placement, { recursive: true });
    writeFileSync(join(placement, 'deployment.json'), JSON.stringify({ deployment_id: owner.deployment_id }));
    writeFileSync(join(placement, 'previous-nginx.conf'), 'stable configuration');
    writeFileSync(join(placement, 'candidate-nginx.conf'), 'candidate configuration');
    const options = {
      verifyEnvironment: () => ({ gitRevision, frozen: manifest.frozen }),
      fixtureRunners: { [scenario]: input => {
        late = fixture(t, { input, scenario, release, pending: pending ?
          (scenario === 'S2' ? 'observer' : 'driver') : undefined,
        failure: input.arm === 'H' ? 'PROMOTION_FAILED' : undefined }).then(value => value.summary);
        return late;
      } },
      fixtureProvenance: {
        store, expectedHead: () => head, acceptHead: id => { head = id; },
        observe: (trial, challenge) => ({ ...challenge, facts, trialId: trial.trialId,
          driverRunId: trial.driverRunId, session: 'fixture', boot: 'fixture', clock: 'fixture',
          epoch: deriveEnvironmentEpoch({ boot: 'fixture', facts }, { fixture: true }), earliest: '0', completed: '1' }),
        finalSample: observation => ({ ...observation, at: '2', launchSafe: true }),
        postObserve: before => {
          postCalls++;
          return { ...before, earliest: '3', completed: '4', epoch: example === 'epoch-drift' ? 'changed' : before.epoch };
        }
      }
    };
    const collection = openCollection(candidate, options);
    const original = fs.fsyncSync;
    let triggered = false;
    if (failure) {
      fs.fsyncSync = fd => {
        const directory = fs.readlinkSync('/proc/self/fd/' + fd);
        if (directory === candidate && readdirSync(candidate).some(name => name.startsWith('artifact-index-'))) {
          triggered = true;
          throw Object.assign(new Error('fixture uncertain directory synchronization'), { code: 'EIO' });
        }
        return original(fd);
      };
      syncBuiltinESMExports();
    }
    let event;
    try { event = await collection.runNext(); }
    finally {
      if (failure) {
        fs.fsyncSync = original;
        syncBuiltinESMExports();
      }
    }
    const records = readdirSync(join(candidate, 'ledger')).sort().map(file => readFileSync(join(candidate, 'ledger', file)));
    const terminal = store.resolveHead(records, head).head.record;
    assert.equal(terminal.kind, 'terminal');
    assert.equal(terminal.associated, digest(records.at(-1)));
    if (pending) {
      const path = records.map(record => JSON.parse(record)).find(record => record.type === 'start').evidencePath;
      assert.equal(event.type, 'interrupted', example + ': ' + JSON.stringify(event.outcome?.execution));
      assert.equal(event.producerUnresolved, true);
      assert.equal(event.outcome, undefined);
      assert.equal(fs.existsSync(join(path, 'summary.json')), false);
      assert.equal(postCalls, 0);
      await assert.rejects(openCollection(candidate, options).runNext(), /interrupted_or_unresolved/);
      assert.throws(() => collection.reconcile({ authorizedBy: 'test', reason: 'test', evidenceRef: 'test',
        resetVerified: true, operationsSettled: true }), /Producer finalization is unresolved/);
      if (!failure) {
        assert.equal(event.sealDisposition, 'partial');
        const index = JSON.parse(readFileSync(join(candidate, 'artifact-index-' + event.artifactIndexId + '.json')));
        assert.equal(index.boundary.kind, scenario === 'S2' ? 'operation_settlement' : 'driver_hard_stop');
        assert.ok(index.missing.some(name => name.endsWith('/summary.json')));
        assert.ok(index.missing.some(name => name.endsWith('/classifier.json')));
        assert.equal(index.missing.some(name => name.endsWith('/requests.csv')), scenario === 'S1');
        const role = scenario === 'S2' ? 'external_probe-' : 'driver_child-';
        assert.ok(Object.entries(index.producers).some(([id, status]) => id.startsWith(role) && status === 'pending'));
        const observedEvents = index.snapshotSources.find(item => item.source.path.endsWith('/events.jsonl'));
        const snapshot = readFileSync(join(candidate, observedEvents.snapshot.path));
        assert.ok(snapshot.equals(readFileSync(join(path, 'events.jsonl'))));
        assert.equal(digest(snapshot), observedEvents.source.sha256);
        assert.equal(snapshot.length, observedEvents.snapshot.size);
        release.resolve();
        await late;
        assert.ok(snapshot.equals(readFileSync(join(candidate, observedEvents.snapshot.path))));
        assert.ok(!snapshot.equals(readFileSync(join(path, 'events.jsonl'))));
      } else {
        assert.equal(triggered, true);
        assert.equal(event.artifactIndexId, undefined);
        assert.ok(readdirSync(candidate).some(name => name.startsWith('.pending-')));
        release.resolve();
        await late;
      }
      assert.equal(postCalls, 0);
      assert.equal(readdirSync(join(candidate, 'ledger')).length, records.length);
      assert.ok(readFileSync(join(candidate, 'ledger/000003.json')).equals(records.at(-1)));
      await assert.rejects(openCollection(candidate, options).runNext(), /interrupted_or_unresolved/);
    } else if (failure) {
      assert.equal(triggered, true);
      assert.equal(event.type, 'interrupted');
      assert.ok(readdirSync(candidate).some(name => name.startsWith('.pending-')));
      await assert.rejects(openCollection(candidate, options).runNext(), /interrupted_or_unresolved/);
    } else {
      assert.equal(event.sealDisposition, example === 'complete' ? 'complete' : 'partial');
      const index = JSON.parse(readFileSync(join(candidate, 'artifact-index-' + event.artifactIndexId + '.json')));
      assert.equal(index.disposition, event.sealDisposition);
      if (example === 'epoch-drift') {
        assert.equal(index.producers.post_arm_observer, 'uncertain');
        await assert.rejects(openCollection(candidate, options).runNext(), /reset_blocked/);
      }
    }
  }
});


test('approved runner branch S1 verifies owned deployment and monitor recovery', async t => {
  const { result, outcomes } = await replayRunnerBranch(t, { scenario: 'S1', arms: ['H', 'C'], owner: owner.deployment_id, exerciseMode: 'formal',
    invoke: async input => (await fixture(t, { input, approved: true, regression: input.arm === 'H' })).summary });
  assert.ok(outcomes.every(outcome => outcome.sealDisposition === 'complete'));
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  const started = report.audit.trials;
  assert.equal(started.length, 2);
  assert.ok(started.every(trial => trial.provenance === 'verified_complete' &&
    trial.classifierReplay === 'matched' && trial.issues.length === 0), result.stdout);
  assert.ok(report.pairs[0].acceptedAttemptId, result.stdout);
  assert.equal(report.scenarios[0].acceptedPairs, 1);
  assert.equal(report.provenance.mode, 'synthetic_fixture');
});

test('approved runner branch S1 rejects substituted monitor timing ownership in sealed bytes', async t => {
  const { result, outcomes } = await replayRunnerBranch(t, {
    scenario: 'S1', arms: ['H'], owner: owner.deployment_id,
    invoke: async input => {
      const { summary } = await fixture(t, { input, approved: true, regression: true });
      const path = join(summary.directory, 'events.jsonl');
      const events = readFileSync(path, 'utf8').trimEnd().split('\n').map(line => JSON.parse(line));
      const timings = events.filter(event => event.event === 'monitor_decision_timing' &&
        event.marker?.event === 'locked_degradation_confirmed');
      assert.ok(timings.length > 0);
      for (const event of timings) event.marker.deployment_id = 'substituted';
      writeFileSync(path, events.map(event => JSON.stringify(event)).join('\n') + '\n');
      return summary;
    }
  });
  assert.equal(outcomes[0].sealDisposition, 'complete');
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /s1_monitor_timing_source_required/);
});

test('D6 actual S1 and S3 entries deny missing and counterfeit live authority before creating evidence', async t => {
  const { runFormalPostRolloutDegradation } = await import('./run-formal-post-rollout-degradation.mjs');
  const directory = await mkdtemp(join(tmpdir(), 'd6-runner-denial-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const input = { arm: 'H', trialId: 'd6-denial', evidenceRoot: directory, frozen, accountEvidence: true };
  for (const runner of [runFormalHealthyRelease, runFormalPostRolloutDegradation]) {
    await assert.rejects(runner(input), /Accounted production dispatch is locked/);
    for (const mode of ['formal', 'fixture', 'qualification']) {
      const invocationAuthority = Object.freeze({ mode, trialId: input.trialId, arm: input.arm });
      await assert.rejects(runner({ ...input, invocationAuthority }), /exact live runner invocation/);
      await assert.rejects(runner({ ...input, invocationAuthority, arm: 'C' }), /exact live runner invocation/);
    }
  }
  assert.deepEqual(readdirSync(directory), []);
});

test('D6 settled linkage stages exact controller bytes and preserves partial evidence on unsafe input', async t => {
  for (const problem of [null, 'extra', 'missing', 'alias', 'wrong-id', 'changed-stable', 'conflict', 'unsettled']) {
    const { summary } = await fixture(t, { arm: 'C', accountEvidence: true,
      ...(problem === 'unsettled' && { deploymentTimeout: true }) });
    const root = dirname(summary.directory);
    const linked = join(root, 'linked');
    const target = join(linked, owner.deployment_id);
    mkdirSync(target, { recursive: true });
    writeFileSync(join(target, 'deployment.json'), JSON.stringify({ deployment_id: problem === 'wrong-id' ? 'wrong' : owner.deployment_id }));
    writeFileSync(join(target, 'previous-nginx.conf'), problem === 'changed-stable' ? 'other' : 'stable configuration');
    if (problem !== 'missing') writeFileSync(join(target, 'candidate-nginx.conf'), 'candidate configuration');
    if (problem === 'extra') writeFileSync(join(target, 'unrelated'), 'other');
    if (problem === 'alias') fs.linkSync(join(target, 'previous-nginx.conf'), join(root, 'alias'));
    if (problem === 'conflict') writeFileSync(join(summary.directory, 'controller-deployment.json'), 'occupied');
    const index = sealRunnerEvidence({ result: summary, root, prefix: 'trial', settledControllerSource: true,
      trial: { trialId: summary.trialId, driverRunId: summary.runId, scenario: summary.scenario, arm: summary.arm },
      linked, postArm: { fixture: true } });
    assert.equal(index.disposition, problem ? 'partial' : 'complete', String(problem));
    if (problem === 'conflict') assert.equal(readFileSync(join(summary.directory, 'controller-deployment.json'), 'utf8'), 'occupied');
    if (!problem) {
      await rm(linked, { recursive: true });
      assert.equal(verifyRunnerSeal(index, { collection: root }, 'trial')
        .get('collection:trial/controller-candidate-nginx.conf').toString(), 'candidate configuration');
    }
  }
});

test('post-window reset diagnostics are retained for H and C without changing primary validity', async t => {
  const evidence = { probes: [{ http_status: 200, version: '2.0.0', error_category: null,
    started_ns: '1', completed_ns: '2' }] };
  for (const arm of ['H','C']) {
    const {summary,events,trace}=await fixture(t,{arm,resetDiagnostics:evidence});
    assert.equal(summary.validity.status,'valid');
    assert.equal(summary.nextArmAllowed,false);
    assert.equal(summary.reset.event.after_primary_cutoff,true);
    assert.deepEqual(summary.reset.event.reset_verification,evidence);
    assert.equal(events.filter(e=>e.event==='reset_blocked').length,1);
    assert.equal(trace.filter(([e])=>e==='restore').length,1);
  }
});
