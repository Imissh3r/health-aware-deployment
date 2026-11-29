import { identity, insist, isDigest, isId, isNs } from './provenance-records.mjs';

const freshnessNs = 60_000_000_000n;

export function validateObservationScope(observation, trial, challenge) {
  insist(observation && ['attemptId', 'challenge', 'session'].every(key => isId(observation[key])) &&
    (!challenge || (observation.attemptId === challenge.attemptId && observation.challenge === challenge.challenge &&
      (challenge.observerDigest === undefined || observation.observerDigest === challenge.observerDigest))) &&
    observation.trialId === trial.trialId && observation.driverRunId === trial.driverRunId &&
    typeof observation.boot === 'string' && observation.boot.length > 0 &&
    typeof observation.clock === 'string' && observation.clock.length > 0 &&
    typeof observation.epoch === 'string' && observation.epoch.length > 0 &&
    [observation.earliest, observation.completed].every(isNs) &&
    BigInt(observation.completed) >= BigInt(observation.earliest), 'Observation scope or clock bracket mismatch');
}

export function checkFreshness(observation, sample) {
  const { earliest, completed, boot, clock, session, epoch } = observation;
  insist([earliest, completed, sample.at].every(isNs) && boot && clock && session && epoch &&
    boot === sample.boot && clock === sample.clock && session === sample.session &&
    epoch === sample.epoch && sample.launchSafe === true, 'Observation clock, epoch or launch context mismatch');
  const start = BigInt(earliest);
  const end = BigInt(completed);
  const dispatch = BigInt(sample.at);
  insist(start <= end && end <= dispatch && dispatch - start <= freshnessNs, 'Observation is stale or unordered');
}

// A permit lives in the original call frame. Durable records are not executable permits.
const issued = new WeakSet();
export class ObservationUnresolved extends Error {}
export class AdmissionAcknowledgementLost extends Error {}
export function createDispatchPermit({ observation, start, verifyAdmission, appendIntent, finalSample, recordGate, invoke }) {
  insist(!issued.has(start), 'Admission permit already issued for this live start');
  issued.add(start);
  let used = false;
  return async () => {
    insist(!used, 'Admission permit was already used');
    used = true;
    const retained = await verifyAdmission(start);
    insist(retained?.record.kind === 'admission' && retained.record.associated === start.rawSha256,
      'Exact admission commitment is required');
    const intent = await appendIntent(retained.id);
    const { at, boot, clock, session, epoch, launchSafe } = await finalSample();
    const sample = { at, boot, clock, session, epoch, launchSafe };
    checkFreshness(observation, sample);
    recordGate(sample, intent);
    return invoke();
  };
}

export function dispatchGate(observationId, startSha256, intent, sample) {
  return { schema: 'dispatch-gate/v1', observationId, startSha256, trialId: intent.trialId,
    admissionId: intent.admissionId, intentId: identity('dispatch-intent', intent), sample };
}

export function verifyDispatchGate(gate, observation, observationId, startSha256, intent) {
  insist(intent && gate?.sample && Object.keys(gate.sample).sort().join(',') ===
    'at,boot,clock,epoch,launchSafe,session', 'Missing or malformed final dispatch gate');
  insist(identity('dispatch-gate', gate) === identity('dispatch-gate',
    dispatchGate(observationId, startSha256, intent, gate.sample)), 'Final dispatch gate binding differs');
  checkFreshness(observation, gate.sample);
}

const nonempty = value => typeof value === 'string' && value.trim().length > 0;
const positiveInteger = value => Number.isSafeInteger(value) && value > 0;
const date = value => typeof value === 'string' && Number.isFinite(Date.parse(value));

export function deriveEnvironmentEpoch({ boot, hostRuntime, facts, database }, { fixture = false } = {}) {
  insist(nonempty(boot) && facts && typeof facts === 'object' && !Array.isArray(facts) &&
    Object.keys(facts).length > 0, 'Missing environment epoch inputs');
  if (fixture) return identity('fixture-environment-epoch', { boot, facts });
  insist(/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(boot) &&
    hostRuntime && Object.keys(hostRuntime).sort().join(',') === 'architecture,os' &&
    [hostRuntime.os, hostRuntime.architecture].every(nonempty) &&
    facts.schema === 's1-rehearsal-environment/v1' &&
    [facts.host, facts.kernel, facts.project, facts.proxyUrl].every(nonempty) &&
    /^[a-f0-9]{40}$/.test(facts.gitRevision) &&
    [facts.composeConfigSha256, facts.stableConfigSha256, facts.network?.id].every(isDigest) &&
    ['node', 'docker', 'compose', 'flock'].every(key => nonempty(facts.tools?.[key])) &&
    Array.isArray(facts.composeFiles) && facts.composeFiles.length === 2 && facts.composeFiles.every(nonempty) &&
    [facts.network?.name, facts.network?.driver, facts.volume?.name, facts.volume?.driver,
      facts.volume?.mountpoint].every(nonempty) && date(facts.volume?.createdAt) &&
    facts.services && Object.keys(facts.services).sort().join(',') === 'app,candidate,db,nginx',
  'Malformed material environment epoch inputs');
  for (const { containerId, imageId, runtime } of Object.values(facts.services)) {
    insist(isDigest(containerId) && /^sha256:[a-f0-9]{64}$/.test(imageId) && runtime &&
      [runtime.os, runtime.architecture].every(nonempty) && date(runtime.startedAt) &&
      Number.isSafeInteger(runtime.restartCount) && runtime.restartCount >= 0 &&
      Array.isArray(runtime.mounts) && runtime.mounts.every(mount => mount &&
        [mount.type, mount.source, mount.target].every(nonempty) && typeof mount.readOnly === 'boolean') &&
      Array.isArray(runtime.ports) && runtime.ports.every(port => port &&
        [port.host, port.port, port.protocol].every(nonempty) && positiveInteger(port.target)),
    'Malformed service identity for environment epoch');
  }
  insist(database && Object.keys(database).sort().join(',') ===
    'allowedIdleClients,database,defaultIsolation,inRecovery,maxConnections,oid,postmasterStart,readOnly,serverEncoding,serverVersion,systemIdentity' &&
    [database.database, database.defaultIsolation, database.serverEncoding].every(nonempty) &&
    [database.oid, database.maxConnections].every(value => positiveInteger(value) || (isNs(value) && value !== '0')) &&
    (positiveInteger(database.serverVersion) || nonempty(database.serverVersion)) &&
    date(database.postmasterStart) && (database.systemIdentity === null || isNs(database.systemIdentity)) &&
    database.readOnly === true && database.inRecovery === false && Number.isSafeInteger(database.allowedIdleClients) &&
    database.allowedIdleClients >= 0 && database.allowedIdleClients <= 256, 'Malformed database environment epoch inputs');
  const { allowedIdleClients, ...databaseIdentity } = database;
  return identity('environment-epoch', { boot, hostRuntime, facts, database: databaseIdentity });
}

export function verifyEnvironmentEpoch(observation, options) {
  insist(options?.fixture || observation.clock === 'process.hrtime.bigint', 'Unapproved environment observation clock');
  insist(observation.epoch === deriveEnvironmentEpoch(observation, options), 'Environment epoch differs from retained facts');
}

export const databaseLimits = Object.freeze({ connectionMs: 1500, statementMs: 1500,
  observationMs: 5000, requestedActivityRows: 257 });

export async function observeDatabase(adapter, { expected, allowedClient, now,
  deadline = (ms, expire) => { const timer = setTimeout(expire, ms); return () => clearTimeout(timer); } }) {
  const earliest = now();
  const controller = new AbortController();
  const { signal } = controller;
  let abort;
  const cutoff = new Promise((_, reject) => {
    abort = () => reject(new ObservationUnresolved('Database adapter termination is unconfirmed'));
    signal.addEventListener('abort', abort, { once: true });
  });
  const cancelDeadline = deadline(databaseLimits.observationMs, () => controller.abort());
  let result;
  try {
    result = await Promise.race([Promise.resolve().then(() => adapter({ ...databaseLimits, signal })), cutoff]);
  } finally {
    cancelDeadline();
    signal.removeEventListener('abort', abort);
  }
  const age = now() - earliest;
  insist(!signal.aborted && age >= 0n && age <= 5_000_000_000n, 'Database observation timed out');
  insist(result?.reachable === 1 && result.visibilityComplete === true && result.rolledBack === true &&
    result.transactionReadOnly === true && result.inRecovery === false, 'Incomplete read-only baseline');
  for (const key of ['database', 'oid', 'serverVersion', 'postmasterStart', 'systemIdentity', 'serverEncoding',
    'maxConnections', 'defaultIsolation']) {
    if (key === 'systemIdentity' && expected[key] == null) continue;
    insist(expected[key] != null && result[key] === expected[key], 'Database baseline mismatch: ' + key);
  }
  insist(Array.isArray(result.clients) && result.clients.length <= 256, 'Database activity visibility overflow');
  insist(result.clients.every(client => client.hasTransaction === false &&
    client.state === 'idle' && allowedClient(client)), 'Unknown or active database client');
  return { ...Object.fromEntries(['database', 'oid', 'serverVersion', 'postmasterStart', 'systemIdentity',
    'serverEncoding', 'maxConnections', 'defaultIsolation'].map(key => [key, result[key] ?? null])),
  readOnly: true, inRecovery: false, allowedIdleClients: result.clients.length };
}


const observationChecks = ['environment', 'observation', 'identity', 'freshness'];

export function validateBlockedObservation(event, trial, approvedObserver) {
  const record = event.blockedObservation;
  const attempt = event.observationAttempt;
  const stage = observationChecks.indexOf(record?.stage);
  const expectedFields = ['schema', 'trialId', 'driverRunId', 'attemptId', 'challenge', 'observer',
    'stage', 'safePartialFacts', 'unavailableFacts', 'reason', 'termination'];
  insist(record && Object.keys(record).sort().join(',') === expectedFields.sort().join(',') &&
    attempt && Object.keys(attempt).sort().join(',') === (approvedObserver
      ? 'attemptId,challenge,observerDigest' : 'attemptId,challenge') &&
    record.schema === 'blocked-observation/v1' && record.trialId === trial.trialId &&
    record.driverRunId === trial.driverRunId && isId(record.attemptId) && isId(record.challenge) &&
    record.attemptId === attempt.attemptId && record.challenge === attempt.challenge &&
    (approvedObserver ? isDigest(approvedObserver) && record.observer === approvedObserver &&
      attempt.observerDigest === approvedObserver : record.observer === 'legacy-synthetic-adapter') &&
    stage >= 0 && ['returned', 'unresolved'].includes(record.termination) &&
    event.observerUnresolved === (record.termination === 'unresolved') &&
    record.reason === (event.observerUnresolved ? 'observer_termination_unconfirmed' : 'pre_start_check_failed'),
  'Blocked observation identity or termination differs');
  const passed = observationChecks.slice(0, stage);
  insist(record.safePartialFacts && !Array.isArray(record.safePartialFacts) && Object.keys(record.safePartialFacts).sort().join(',') === passed.sort().join(',') &&
    Object.values(record.safePartialFacts).every(value => value === 'passed') &&
    Array.isArray(record.unavailableFacts) &&
    JSON.stringify(record.unavailableFacts) === JSON.stringify(observationChecks.slice(stage)),
  'Blocked observation stage and facts differ');
}

// Keep the blocked record safe by retaining outcomes of named checks only.
export function blockedObservation({ trial, challenge, observer, stage, completedChecks, error }) {
  const checks = observationChecks;
  insist(checks.includes(stage) && completedChecks.every(check => checks.includes(check)) &&
    [challenge.attemptId, challenge.challenge, trial.trialId, trial.driverRunId].every(isId) &&
    (observer === 'legacy-synthetic-adapter' || isDigest(observer)), 'Invalid blocked observation identity');
  const unresolved = error instanceof ObservationUnresolved;
  return {
    schema: 'blocked-observation/v1', trialId: trial.trialId, driverRunId: trial.driverRunId,
    attemptId: challenge.attemptId, challenge: challenge.challenge, observer, stage, safePartialFacts: Object.fromEntries(completedChecks.map(check => [check, 'passed'])),
    unavailableFacts: checks.filter(check => !completedChecks.includes(check)),
    reason: unresolved ? 'observer_termination_unconfirmed' : 'pre_start_check_failed',
    termination: unresolved ? 'unresolved' : 'returned'
  };
}
