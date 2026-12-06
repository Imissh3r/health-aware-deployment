import { closeSync, constants, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { verifyEnvironmentEpoch } from './provenance-admission.mjs';
import { canonical, digest, identity, insist, isDigest, isId, publishOnce, readVerified,
  safeRelative, verifiedPath } from './provenance-records.mjs';

export function enumerateEvidence(root, directory) {
  safeRelative(directory);
  const paths = [];
  function walk(path) {
    const current = verifiedPath(root, path);
    insist(lstatSync(current).isDirectory(), 'Expected evidence directory');
    for (const name of readdirSync(current).sort()) {
      const child = path + '/' + name;
      const stat = lstatSync(verifiedPath(root, child));
      if (stat.isDirectory()) walk(child);
      else {
        insist(stat.isFile() && stat.nlink === 1, 'Unsafe artifact type or alias');
        paths.push(child);
      }
    }
  }
  walk(directory);
  return paths.sort();
}

export function registerProducers(applicable) {
  const states = new Map(applicable.map(name => [name, 'unaccounted']));
  insist(states.size === applicable.length && applicable.every(isId), 'Invalid producer registration');
  return Object.freeze({
    start(name) {
      insist(states.get(name) === 'unaccounted', 'Unknown or already started producer');
      states.set(name, 'pending');
      return () => {
        insist(states.get(name) === 'pending', 'Producer already finalized');
        states.set(name, 'closed');
      };
    },
    notStarted(name) {
      insist(states.get(name) === 'unaccounted', 'Cannot declare active producer absent');
      states.set(name, 'not_started');
    },
    snapshot() { return Object.fromEntries(states); }
  });
}

export function captureArtifact(roots, refRoot, path, options) {
  insist(Object.hasOwn(roots, refRoot), 'Unknown evidence root');
  const bytes = readVerified(roots[refRoot], path, options);
  return { ref: { root: refRoot, path, size: bytes.length, sha256: digest(bytes) }, bytes };
}

export function snapshotArtifact(roots, source, target) {
  const { bytes } = captureArtifact(roots, source.root, source.path);
  insist(Object.hasOwn(roots, target.root), 'Unknown snapshot root');
  publishOnce(roots[target.root], target.path, bytes);
  return captureArtifact(roots, target.root, target.path).ref;
}

export function buildIndex({ trialId, artifacts, absent, producers, expectedProducers, missing }) {
  insist(isId(trialId) && expectedProducers.length > 0, 'Missing seal scope');
  const complete = missing.length === 0 && expectedProducers.every(name =>
    ['closed', 'not_started'].includes(producers[name]));
  return { trialId, disposition: complete ? 'complete' : 'partial', artifacts, absent, producers, missing };
}

export const indexIdentity = index => identity('artifact-index', index);

export function verifyIndexedBytes(index, roots, expected, enumerate) {
  insist(index.disposition === 'complete' && index.missing.length === 0, 'Artifact seal is incomplete');
  const keyed = new Map();
  for (const ref of index.artifacts) {
    insist(isId(ref.root) && isDigest(ref.sha256) && Number.isSafeInteger(ref.size) && ref.size >= 0,
      'Invalid artifact reference');
    const key = ref.root + ':' + safeRelative(ref.path);
    insist(!keyed.has(key), 'Duplicate indexed artifact');
    const { ref: actual, bytes } = captureArtifact(roots, ref.root, ref.path);
    insist(actual.size === ref.size && actual.sha256 === ref.sha256, 'Artifact bytes differ from index');
    keyed.set(key, bytes);
  }
  insist(expected.every(path => keyed.has(path)) &&
    canonical([...keyed.keys()].sort()).equals(canonical([...enumerate].sort())), 'Incomplete or unexpected artifact inventory');
  return keyed;
}

// Fixture writers return synchronously or through their awaited deterministic
// callback. This is deliberately not sufficient for the real runner families.
export function fixtureArtifactIndex(root, prefix, trial) {
  const paths = enumerateEvidence(root, prefix);
  const required = ['events.jsonl', 'summary.json', 'classifier.json',
    trial.driverRunId + '/run.json', trial.driverRunId + '/requests.csv'];
  insist(required.every(name => paths.includes(prefix + '/' + name)), 'Fixture artifacts are incomplete');
  const roots = { collection: root };
  return buildIndex({ trialId: trial.trialId, artifacts: paths.map(path =>
    captureArtifact(roots, 'collection', path).ref), absent: [],
  producers: { fixture: 'closed' }, expectedProducers: ['fixture'], missing: [] });
}

export function verifyFixtureArtifacts(root, prefix, trial, index) {
  const required = ['events.jsonl', 'summary.json', 'classifier.json',
    trial.driverRunId + '/run.json', trial.driverRunId + '/requests.csv']
    .map(path => 'collection:' + prefix + '/' + path);
  insist(index.trialId === trial.trialId && index.absent.length === 0 &&
    index.producers.fixture === 'closed', 'Invalid fixture seal scope');
  const files = enumerateEvidence(root, prefix).map(path => 'collection:' + path);
  return new Map([...verifyIndexedBytes(index, { collection: root }, required, files)]
    .map(([key, bytes]) => [key.slice('collection:'.length), bytes]));
}

// Registration happens at the runner's call sites, before the underlying
// adapter starts. Completion callbacks observe the original promises without
// changing the promises awaited by treatment or settlement logic.
const runnerReports = new WeakMap();
const trialHandoffs = new WeakMap();

export function createProducerHandoff(trial) {
  const handoff = Object.freeze({});
  const boundary = Promise.withResolvers();
  trialHandoffs.set(handoff, { trial, boundary });
  return { handoff, pending: boundary.promise };
}
const trackedOperations = {
  preflight: 'preflight', deploy: 'controller', restore: 'owned_restore',
  observe: 'external_probe', candidateProbe: 'candidate_probe', faultState: 'fault_inspection',
  writeFault: 'fault_writer', writePostRolloutFault: 'fault_writer',
  clearFault: 'fault_clear', verifyStableForFaultClear: 'stable_probe', reset: 'reset'
};
const owned = new Set(['controller', 'owned_restore', 'fault_writer', 'fault_clear']);

export function accountRunnerEvidence(adapters, scenario, trialId, handoff) {
  const live = handoff && trialHandoffs.get(handoff);
  insist(!handoff || (live && !live.report && live.trial.trialId === trialId && live.trial.scenario === scenario),
    'Producer handoff differs from the admitted trial');
  const producers = [];
  function begin(role) {
    const state = { role, state: 'pending' };
    producers.push(state);
    return state;
  }
  const runner = begin('scenario_runner');
  const events = begin('event_writer');
  const boundaryTimers = new Map();
  let finished = false;
  if (live) live.report = { scenario, trialId, producers };
  function watch(kind, deadline, roles) {
    if (!live || finished || typeof deadline !== 'bigint') return;
    insist(!boundaryTimers.has(kind), 'Duplicate producer boundary');
    const controller = new AbortController();
    boundaryTimers.set(kind, controller);
    void Promise.resolve().then(() => adapters.waitUntil(deadline, controller.signal)).then(() => {
      if (live.observedBoundary || controller.signal.aborted || finished || adapters.now() < deadline ||
          !producers.some(producer => roles.includes(producer.role) && producer.state === 'pending')) return;
      live.observedBoundary = Object.freeze({ kind, deadlineNs: String(deadline),
        report: Object.freeze({ scenario, trialId,
          producers: Object.freeze(producers.map(producer => Object.freeze({ ...producer }))) }) });
      live.boundary.resolve(live.observedBoundary);
    }).catch(() => {
      // A failed timer is not evidence that the approved boundary elapsed.
    });
  }
  function task(role, invoke, owning = owned.has(role), observedReturn) {
    const state = begin(role);
    try {
      const result = invoke();
      const definite = value => value && Number.isInteger(value.exitCode) && !value.timedOut && !value.signal && !value.error;
      const finish = value => {
        const raw = observedReturn?.();
        const accounted = raw ? definite(raw) : role === 'owned_restore'
          ? typeof value?.status === 'string' : definite(value);
        state.state = owning && !accounted ? 'uncertain' : 'closed';
      };
      const fail = () => {
        state.state = (owning && !definite(observedReturn?.())) || role.endsWith('_probe') ? 'uncertain' : 'closed';
      };
      if (result?.then) result.then(finish, fail);
      else finish(result);
      return result;
    } catch (error) {
      state.state = owning || role.endsWith('_probe') ? 'uncertain' : 'closed';
      throw error;
    }
  }
  const ops = Object.create(adapters);
  for (const [name, role] of Object.entries(trackedOperations)) {
    if (typeof adapters[name] !== 'function') continue;
    ops[name] = (...args) => {
      let captured;
      if (name === 'restore' && typeof args[2] === 'function') {
        const listener = args[2];
        args[2] = (...fields) => {
          captured = fields[0];
          return task('restore_callback', () => listener(...fields), false);
        };
      }
      return task(role, () => adapters[name](...args), owned.has(role), () => captured);
    };
  }
  for (const [name, role] of [['startDriver', 'driver_child'], ['startMonitor', 'monitor_worker']]) {
    ops[name] = (...args) => {
      const child = begin(role);
      const outputs = begin(role + '_streams');
      const callbacks = begin(role + '_ipc');
      const listener = args.at(-1);
      let callbackFault = false;
      args[args.length - 1] = (...fields) => {
        if (child.state !== 'pending') callbackFault = true;
        if (callbackFault) callbacks.state = 'uncertain';
        try { return task(role + '_callback', () => listener(...fields), false); }
        catch (error) {
          callbackFault = true;
          callbacks.state = 'uncertain';
          throw error;
        }
      };
      try {
        const operation = adapters[name](...args);
        operation.finished.then(result => {
          child.state = Number.isInteger(result?.exitCode) && !result?.signal && !result?.error
            ? 'closed' : 'uncertain';
          // The live adapter resolves finished on close, after stdio closure.
          outputs.state = child.state;
          if (role === 'driver_child') boundaryTimers.get('driver_hard_stop')?.abort();
          callbacks.state = !callbackFault && child.state === 'closed' ? 'closed' : 'uncertain';
        }, () => {
          child.state = outputs.state = callbacks.state = 'uncertain';
        });
        return operation;
      } catch (error) {
        child.state = outputs.state = callbacks.state = 'uncertain';
        throw error;
      }
    };
  }
  return {
    ops,
    observe: run => task('observer', run),
    admission: run => task('admission_callback', run),
    driverBoundary: deadline => watch('driver_hard_stop', deadline, ['driver_child', 'driver_child_streams', 'driver_child_ipc']),
    observerBoundary: deadline => watch('operation_settlement', deadline, ['observer', 'external_probe', 'candidate_probe']),
    finish(result, settled) {
      finished = true;
      for (const timer of boundaryTimers.values()) timer.abort();
      runner.state = 'closed';
      events.state = settled && producers.every(state => state === events || state.state === 'closed')
        ? 'closed' : 'uncertain';
      runnerReports.set(result, { scenario, trialId, producers, settled: settled === true });
    }
  };
}

export function hasRunnerEvidence(result) {
  return runnerReports.has(result);
}

export function runnerEvidenceQuiescent(result) {
  const report = runnerReports.get(result);
  return report?.settled === true && report.producers.every(producer => producer.state === 'closed');
}

function syncScope(root, relative, directory = false) {
  const path = verifiedPath(root, relative);
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW |
    (directory ? constants.O_DIRECTORY : constants.O_NONBLOCK));
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

export function sealRunnerEvidence({ result, root, prefix, trial, linked, postArm, settledControllerSource = false }) {
  const report = runnerReports.get(result);
  insist(report && report.trialId === trial.trialId && report.scenario === trial.scenario &&
    result.arm === trial.arm, 'Missing accountable runner evidence');
  const required = ['summary.json', 'classifier.json', 'events.jsonl'];
  const missing = [];
  const absent = [];
  const linkedArtifacts = [];
  const scoped = path => prefix + '/' + path;
  const files = enumerateEvidence(root, prefix);
  const byRole = role => report.producers.filter(producer => producer.role === role);
  const states = Object.fromEntries(report.producers.map((producer, index) =>
    [producer.role + '-' + (index + 1), producer.state]));
  states.settlement = report.settled ? 'closed' : 'uncertain';
  const { bytes: eventBytes } = captureArtifact({ collection: root }, 'collection', scoped('events.jsonl'));
  const events = eventBytes.toString('utf8').trimEnd().split('\n').map(line => JSON.parse(line));
  insist(events[0]?.event === 'trial_started' && events[0]?.trialId === trial.trialId &&
    events[0]?.runId === trial.driverRunId, 'Runner event identity differs');
  const occurred = event => events.some(record => record.event === event);
  function obligation(role, reached, names, mayBeAbsent) {
    if (reached || byRole(role).length) {
      required.push(...names);
      if (byRole(role).length === 0) states[role] = 'uncertain';
    } else if (mayBeAbsent) {
      states[role] = 'not_started';
      absent.push(...names);
    } else states[role] = 'uncertain';
  }
  const preflightStopped = occurred('runner_error') && !occurred('preflight_passed');
  const driverReached = occurred('driver_spawned') || occurred('driver_finished');
  const noDeployment = !occurred('deployment_invoked') && !byRole('controller').length;
  obligation('driver_child', driverReached, ['driver.stdout.log', 'driver.stderr.log',
    trial.driverRunId + '/run.json', trial.driverRunId + '/requests.csv'], preflightStopped);
  obligation('controller', occurred('deployment_invoked'), ['deployment.stdout.log', 'deployment.stderr.log'],
    noDeployment && (preflightStopped || occurred('runner_error')));
  obligation('monitor_worker', occurred('monitor_invoked'), ['monitor.stdout.log', 'monitor.stderr.log'],
    trial.arm === 'C' || noDeployment || events.some(event => event.event === 'deployment_returned' &&
      event.outcome?.status && event.outcome.status !== 'PROMOTED'));
  if (occurred('monitor_invoked') && !occurred('monitor_worker_status')) states.monitor_status = 'uncertain';
  obligation('observer', occurred('observer_finished'), [], noDeployment);
  if (!byRole('fault_writer').length && occurred('fault_write_started')) states.fault_writer = 'uncertain';
  for (const [event, names] of [
    ['fault_command_returned', ['fault-write.stdout.log', 'fault-write.stderr.log']],
    ['cleanup_fault_clear_returned', ['fault-clear.stdout.log', 'fault-clear.stderr.log']],
    ['cleanup_restore_execution', ['cleanup-restore.stdout.log', 'cleanup-restore.stderr.log']],
    ['cleanup_controller_returned', ['cleanup-controller.stdout.log', 'cleanup-controller.stderr.log']]
  ]) if (occurred(event)) required.push(...names);
  if (events.some(event => event.event === 'operator_restore_returned' && event.execution)) {
    required.push('operator-restore.stdout.log', 'operator-restore.stderr.log');
  }
  obligation('reset', occurred('reset_verified'), [], preflightStopped);
  if (!preflightStopped && result.reset?.status !== 'verified') states.ownership_settlement = 'uncertain';
  const deployments = events.filter(event => event.event === 'deployment_returned');
  const deployment = deployments[0]?.outcome;
  if (settledControllerSource && deployments.length > 1) {
    states.linked_controller_writer = 'uncertain';
  } else if (deployment?.deployment_id) {
    if (!linked || !report.settled || Object.values(states).some(state => state === 'pending' || state === 'uncertain')) {
      states.linked_controller_writer = 'uncertain';
    } else {
      const id = deployment.deployment_id;
      const names = ['deployment.json', 'previous-nginx.conf', 'candidate-nginx.conf'];
      const copyLinked = () => {
        insist(/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(id), 'Unsafe linked deployment identity');
        const checkInventory = () => insist(canonical(readdirSync(verifiedPath(linked, id)).sort()).equals(
          canonical([...names].sort())), 'Unexpected linked controller inventory');
        if (settledControllerSource) {
          insist(deployments.length === 1 && runnerEvidenceQuiescent(result) &&
            byRole('controller').length === 1, 'Controller evidence lacks a unique settled producer');
          checkInventory();
        }
        const originals = [];
        for (const name of names) {
          try {
            originals.push([name, captureArtifact({ controller: linked }, 'controller', id + '/' + name)]);
          } catch (error) {
            if (error.code !== 'ENOENT') throw error;
            missing.push('controller:' + id + '/' + name);
          }
        }
        if (missing.length) return false;
        for (const [name, original] of originals) {
          if (name === 'deployment.json') insist(JSON.parse(original.bytes).deployment_id === id, 'Linked deployment differs');
          if (name === 'previous-nginx.conf') insist(digest(original.bytes) === events[0].frozen.stableConfigSha256,
            'Linked stable configuration differs');
          if (settledControllerSource) {
            insist(readVerified(linked, id + '/' + name).equals(original.bytes), 'Settled controller source changed');
          }
        }
        if (settledControllerSource) checkInventory();
        for (const [name, original] of originals) {
          const target = scoped('controller-' + name);
          publishOnce(root, target, original.bytes);
          files.push(target);
          const copy = captureArtifact({ collection: root }, 'collection', target).ref;
          insist(copy.size === original.ref.size && copy.sha256 === original.ref.sha256, 'Linked controller copy differs');
          linkedArtifacts.push({ source: original.ref, snapshot: copy });
        }
        return true;
      };
      if (settledControllerSource) {
        try {
          states.linked_controller_writer = copyLinked() ? 'closed' : 'uncertain';
        } catch {
          states.linked_controller_writer = 'uncertain';
        }
      } else states.linked_controller_writer = copyLinked() ? 'closed' : 'uncertain';
    }
  } else if (noDeployment || deployment?.status) states.linked_controller_writer = 'not_started';
  else states.linked_controller_writer = 'uncertain';
  for (const path of required) if (!files.includes(scoped(path))) missing.push(scoped(path));
  for (const path of absent) if (files.includes(scoped(path))) states.contradictory_absence = 'uncertain';
  states.post_arm_observer = postArm ? 'closed' : 'uncertain';
  if (postArm) {
    const target = scoped('post-arm-observation.json');
    publishOnce(root, target, canonical(postArm));
    files.push(target);
  }
  const artifacts = files.sort().map(path => {
    const ref = captureArtifact({ collection: root }, 'collection', path, { durable: true }).ref;
    if (path === scoped('events.jsonl')) insist(ref.sha256 === digest(eventBytes), 'Events changed during finalization');
    return ref;
  });
  for (const directory of new Set(files.map(dirname))) syncScope(root, directory, true);
  syncScope(root, prefix, true);
  syncScope(root, dirname(prefix) === '.' ? undefined : dirname(prefix), true);
  const expectedProducers = Object.keys(states);
  const index = buildIndex({ trialId: trial.trialId, artifacts, absent: absent.map(scoped),
    producers: states, expectedProducers, missing });
  if (index.disposition === 'complete') return { ...index, linkedArtifacts };

  const captured = artifacts.map(artifact => captureArtifact({ collection: root }, 'collection', artifact.path));
  return publishPartialCopies({ root, prefix, trialId: trial.trialId, index, linkedArtifacts, captured });
}

function publishPartialCopies({ root, prefix, trialId, index, linkedArtifacts = [], captured }) {
  const snapshotRoot = 'partial-evidence-' + trialId;
  mkdirSync(verifiedPath(root, snapshotRoot, { absent: true }), { mode: 0o700 });
  const directories = new Set([snapshotRoot]);
  const snapshots = [];
  const snapshotSources = [];
  for (const current of captured) {
    const target = snapshotRoot + '/' + current.ref.path.slice(prefix.length + 1);
    const parts = dirname(target).split('/');
    for (let depth = 2; depth <= parts.length; depth++) {
      const directory = parts.slice(0, depth).join('/');
      if (!directories.has(directory)) {
        mkdirSync(verifiedPath(root, directory, { absent: true }), { mode: 0o700 });
        directories.add(directory);
      }
    }
    publishOnce(root, target, current.bytes);
    const copy = captureArtifact({ collection: root }, 'collection', target).ref;
    snapshots.push(copy);
    snapshotSources.push({ source: current.ref, snapshot: copy });
  }
  for (const directory of [...directories].reverse()) syncScope(root, directory, true);
  syncScope(root, undefined, true);
  return { ...index, artifacts: snapshots, linkedArtifacts, snapshotSources };

}

export function sealPendingRunnerEvidence({ handoff, boundary, root, prefix, trial }) {
  const live = trialHandoffs.get(handoff);
  const { report } = boundary;
  insist(live && live.trial === trial && live.observedBoundary === boundary && !live.captured &&
    report.trialId === trial.trialId && report.scenario === trial.scenario, 'Unbound pending producer evidence');
  live.captured = true;
  const required = ['events.jsonl', 'summary.json', 'classifier.json', 'post-arm-observation.json'];
  if (report.producers.some(producer => producer.role === 'driver_child')) {
    required.push('driver.stdout.log', 'driver.stderr.log', trial.driverRunId + '/run.json',
      trial.driverRunId + '/requests.csv');
  }
  if (report.producers.some(producer => producer.role === 'controller')) {
    required.push('deployment.stdout.log', 'deployment.stderr.log');
  }
  if (report.producers.some(producer => producer.role === 'monitor_worker')) {
    required.push('monitor.stdout.log', 'monitor.stderr.log');
  }
  const captured = enumerateEvidence(root, prefix).map(path => captureArtifact({ collection: root }, 'collection', path));
  const paths = new Set(captured.map(file => file.ref.path));
  const states = Object.fromEntries(report.producers.map((producer, index) =>
    [producer.role + '-' + (index + 1), producer.state]));
  const eventFile = captured.find(file => file.ref.path === prefix + '/events.jsonl');
  if (eventFile) {
    const lines = eventFile.bytes.toString('utf8').split('\n');
    // Preserve an unfinished trailing line in the snapshot without using it as evidence.
    lines.pop();
    const records = lines.map(line => JSON.parse(line));
    const [start] = records;
    insist(start?.event === 'trial_started' && start.trialId === trial.trialId &&
      start.runId === trial.driverRunId && start.scenario === trial.scenario, 'Pending runner event identity differs');
    if (records.some(event => event.event === 'deployment_returned' && event.outcome?.deployment_id)) {
      required.push('controller-deployment.json', 'controller-previous-nginx.conf', 'controller-candidate-nginx.conf');
      states.linked_controller_writer = 'uncertain';
    }
  }
  states.post_arm_observer = 'not_started';
  const index = { trialId: trial.trialId, disposition: 'partial', absent: [],
    boundary: { kind: boundary.kind, deadlineNs: boundary.deadlineNs }, producers: states,
    missing: required.map(name => prefix + '/' + name).filter(path => !paths.has(path)) };
  return publishPartialCopies({ root, prefix, trialId: trial.trialId, index, captured });
}

export async function postArmEvidence(observe, before, options) {
  if (!observe || !before) return undefined;
  const controller = new AbortController();
  const now = options?.monotonic ?? process.hrtime.bigint;
  const started = now();
  const deadline = started + 5_000_000_000n;
  let stage = 'observation';
  let diagnostic;
  let operationSettled = false;
  let timeout;
  const mark = next => { stage = next; };
  const finish = category => {
    diagnostic ??= { stage, category, started: String(started), deadline: String(deadline),
      detectedAt: String(now()), aborted: controller.signal.aborted, operationSettled };
  };
  const operation = Promise.resolve().then(() => observe(before, controller.signal, { deadline, mark }))
    .finally(() => { operationSettled = true; });
  try {
    const after = await Promise.race([
      operation,
      new Promise(resolve => {
        timeout = setTimeout(() => {
          controller.abort();
          finish('outer_timeout');
          resolve(undefined);
        }, 5000);
      })
    ]);
    if (diagnostic) return undefined;
    if (now() >= deadline) {
      controller.abort();
      finish('late_completion');
      return undefined;
    }
    mark('post_result_validation');
    if (!after || !['trialId', 'driverRunId', 'boot', 'clock', 'session', 'epoch']
      .every(key => typeof before[key] === 'string' && before[key] === after[key]) ||
        (before.facts && (!after.facts || identity('approved-environment', before.facts) !==
          identity('approved-environment', after.facts))) ||
        !/^(0|[1-9][0-9]*)$/.test(after.earliest ?? '') || !/^(0|[1-9][0-9]*)$/.test(after.completed ?? '') ||
        BigInt(after.earliest) < BigInt(options?.dispatchAt ?? before.completed) || BigInt(after.completed) < BigInt(after.earliest)) {
      finish('invalid_observation');
      return undefined;
    }
    verifyEnvironmentEpoch(before, options);
    verifyEnvironmentEpoch(after, options);
    if (now() >= deadline) {
      controller.abort();
      finish('late_validation');
      return undefined;
    }
    return after;
  } catch {
    finish(controller.signal.aborted ? 'aborted' : 'stage_failed');
    return undefined;
  } finally {
    clearTimeout(timeout);
    // A retention failure propagates, leaving the surrounding arm fail-closed.
    if (diagnostic) {
      options?.retainFailure?.(Object.freeze(diagnostic));
      // A deadline return is not evidence that the losing operation stopped.
      // The terminal stays partial even if the operation settles later.
      if (!operationSettled && options?.retainLateSettlement) {
        void operation.then(() => 'returned', () => 'rejected').then(result =>
          options.retainLateSettlement({ stage, result, settledAt: String(now()), deadline: String(deadline),
            aborted: controller.signal.aborted })).catch(() => { /* Initial unresolved diagnostic remains authoritative. */ });
      }
    }
  }
}

// Offline relocation is explicit: the caller supplies the approved root for
// the preserved collection, and no alternate path is searched.
export function verifyRunnerSeal(index, roots, prefix) {
  insist(Object.hasOwn(roots, 'collection'), 'Approved collection root is required');
  const enumerated = enumerateEvidence(roots.collection, prefix).map(path => 'collection:' + path);
  const expected = ['summary.json', 'classifier.json', 'events.jsonl'].map(name => 'collection:' + prefix + '/' + name);
  const bytes = verifyIndexedBytes(index, roots, expected, enumerated);
  for (const { source, snapshot } of index.linkedArtifacts) {
    const value = bytes.get('collection:' + snapshot.path);
    insist(source.root === 'controller' && snapshot.root === 'collection' &&
      source.sha256 === snapshot.sha256 && source.size === snapshot.size && value &&
      digest(value) === source.sha256 && value.length === source.size, 'Linked controller snapshot differs');
  }
  return bytes;
}

// A partial seal addresses immutable copies. Never re-open the live trial
// subtree to verify a partial commitment after a producer writes again.
export function verifyPartialRunnerSeal(index, roots, prefix, trialId) {
  insist(index.disposition === 'partial' && index.trialId === trialId &&
    !('fixture' in index.producers), 'Invalid committed partial seal');
  const separation = 'partial-evidence-' + trialId;
  const paths = enumerateEvidence(roots.collection, separation);
  insist(Array.isArray(index.snapshotSources) && paths.length === index.artifacts.length &&
    paths.length === index.snapshotSources.length, 'Partial snapshot inventory differs');
  const indexed = new Map(index.artifacts.map(ref => [ref.path, ref]));
  const bytes = new Map();
  for (const { source, snapshot } of index.snapshotSources) {
    insist(source.root === 'collection' && snapshot.root === 'collection' &&
      safeRelative(source.path).startsWith(prefix + '/') &&
      snapshot.path === separation + source.path.slice(prefix.length) &&
      paths.includes(snapshot.path) && !bytes.has(source.path) &&
      source.size === snapshot.size && source.sha256 === snapshot.sha256 &&
      canonical(snapshot).equals(canonical(indexed.get(snapshot.path))), 'Partial snapshot linkage differs');
    const actual = captureArtifact(roots, 'collection', snapshot.path);
    insist(actual.ref.sha256 === snapshot.sha256 && actual.ref.size === snapshot.size,
      'Partial snapshot bytes differ');
    bytes.set(source.path, actual.bytes);
  }
  return bytes;
}
