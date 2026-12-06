import { closeSync, constants, fsyncSync, lstatSync, openSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { createDatabaseObserver, databaseTarget, validateExecutionUser } from './database-observer-adapter.mjs';
import { checkFreshness, ObservationUnresolved, validateObservationScope, verifyEnvironmentEpoch } from './provenance-admission.mjs';
import { observeProvenanceEnvironment } from './rehearsal-environment.mjs';
import { canonical, identity, insist, isDigest, isId, isNs, publishOnce, readVerified } from './provenance-records.mjs';

export const observerSource = 'tools/experiments/database-observer-adapter.mjs';
export const qualifiedObserverDigest = '6ff2ce49846faa96f9b0ec237d01fea6fb7f2c6504ccb17013092c7b11f29ab3';
const placement = { docker: '/usr/bin/docker', context: 'default', endpoint: 'unix:///var/run/docker.sock',
  psql: '/usr/bin/psql', timeout: '/usr/bin/timeout', socket: '/var/run/postgresql', port: 5432,
  container: databaseTarget.container, image: databaseTarget.image,
  role: databaseTarget.role, observerOid: databaseTarget.observerOid };
const keys = (value, fields) => value && Object.keys(value).sort().join(' ') === fields.split(' ').sort().join(' ');
const windowNs = 60_000_000_000n;

export function validateProductionObserver(binding, { mode, assignments, source, relocated, substitute }) {
  insist(mode === 'formal' && !relocated && !substitute, 'Only an approved formal context may bind a production observer');
  validateObserverBinding(binding, assignments, source);
}

export function validateObserverBinding(binding, assignments, source) {
  insist(keys(binding, 'schema attemptId challenge trialId driverRunId session issued expires epoch environmentSha256 observerDigest placement runtime executionUser expected') &&
    binding.schema === 'production-database-observation/v1' &&
    [binding.attemptId, binding.challenge, binding.trialId, binding.driverRunId, binding.session].every(isId) &&
    assignments.includes(binding.trialId) &&
    binding.observerDigest === qualifiedObserverDigest && source[observerSource] === binding.observerDigest &&
    [binding.epoch, binding.environmentSha256].every(isDigest) && keys(binding.placement, Object.keys(placement).join(' ')) && canonical(binding.placement).equals(canonical(placement)) &&
    [binding.issued, binding.expires].every(isNs) && BigInt(binding.expires) > BigInt(binding.issued) &&
    BigInt(binding.expires) - BigInt(binding.issued) <= windowNs, 'Invalid independently approved observer binding');
  validateExecutionUser(binding.executionUser);
  const { runtime, expected } = binding;
  insist(keys(runtime, 'bootId networkId socketInode socketDevice runtimeSha256') &&
    /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(runtime.bootId) &&
    [runtime.networkId, runtime.runtimeSha256].every(isDigest) &&
    Number.isSafeInteger(runtime.socketInode) && runtime.socketInode > 0 &&
    Number.isSafeInteger(runtime.socketDevice) && runtime.socketDevice >= 0 &&
    keys(expected, 'database oid serverVersion postmasterStart systemIdentity serverEncoding maxConnections defaultIsolation') &&
    expected.database === databaseTarget.database && expected.serverVersion === '170011' &&
    expected.systemIdentity === null && Number.isSafeInteger(expected.oid) && expected.oid > 0 &&
    Number.isSafeInteger(expected.maxConnections) && expected.maxConnections > 0 &&
    Number.isFinite(Date.parse(expected.postmasterStart)) &&
    [expected.serverEncoding, expected.defaultIsolation].every(value => typeof value === 'string' && value.length > 0),
  'Invalid independently approved database/runtime identity');
}

// Use the existing verified exclusive publication primitive on the commitment
// side. An interrupted claim stays blocking; only the owning successful call
// releases it. The permanent attempt record prevents reuse across invocations.
export function productionObservationClaim(root, binding) {
  const pending = 'observer-pending.json';
  insist(isId(binding.attemptId), 'Invalid observer claim identity');
  const attempt = 'observer-attempt-' + binding.attemptId + '.json';
  const bytes = canonical({ schema: binding.schema, attempt: identity('production-observer-binding', binding) });
  const exists = name => lstatSync(join(root, name), { throwIfNoEntry: false }) !== undefined;
  let owned = false;
  return {
    claim() {
      if (exists(pending)) throw new ObservationUnresolved('Prior observation remains unresolved');
      insist(!exists(attempt), 'Observer approval already consumed');
      try {
        publishOnce(root, pending, bytes);
        publishOnce(root, attempt, bytes);
        owned = true;
      } catch (cause) {
        throw new ObservationUnresolved('Observation claim could not be established exclusively', { cause });
      }
    },
    release(progress = () => {}) {
      insist(owned && readVerified(root, pending, { durable: true }).equals(bytes), 'Observation claim changed');
      unlinkSync(join(root, pending));
      progress('claim_unlinked_sync_pending');
      const fd = openSync(root, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      try { fsyncSync(fd); } finally { closeSync(fd); }
      owned = false;
    }
  };
}

export function productionSample(binding, observation, boot, now) {
  const sample = { at: String(now()), boot, clock: 'process.hrtime.bigint', session: binding.session,
    epoch: binding.epoch, launchSafe: true };
  checkFreshness(observation, sample);
  insist(BigInt(sample.at) <= BigInt(binding.expires), 'Observer approval expired');
  return sample;
}

// Injected dependencies are private to the holder of this function. Its output
// carries no verified-bootstrap authority and cannot be submitted to runNext().
export function createProductionObservation(binding, {
  launch, runtime, retain, claim, release, finalContinuity, onEnvironment, metadata, bootIdentity, now, schedule, unschedule, deadline, mark = () => {}
}) {
  let consumed = false;
  return async (trial, challenge, signal) => {
    insist(!consumed, 'Observer approval already consumed');
    consumed = true;
    const { attemptId, observerDigest, session, expected, executionUser, runtime: approvedRuntime } = binding;
    insist(trial.trialId === binding.trialId && trial.driverRunId === binding.driverRunId &&
      challenge.attemptId === attemptId && challenge.challenge === binding.challenge &&
      challenge.observerDigest === observerDigest, 'Observer attempt binding mismatch');
    insist(await bootIdentity() === approvedRuntime.bootId &&
      now() >= BigInt(binding.issued) && now() <= BigInt(binding.expires), 'Observer approval is stale or from another boot');
    const checkWindow = () => {
      insist(!signal?.aborted && (deadline === undefined || now() < deadline), 'Observation phase is closed');
      const current = now();
      insist(current >= BigInt(binding.issued) && current <= BigInt(binding.expires),
        'Observer approval is stale or not yet valid');
    };
    checkWindow();
    mark('claim');
    claim();
    mark('database_observation');
    let transcript;
    const clients = new WeakSet();
    const observe = createDatabaseObserver({ expected, executionUser, launch, now, schedule, unschedule,
      runtime: limits => runtime(deadline !== undefined && deadline < limits.deadline
        ? { ...limits, deadline } : limits),
      retain: evidence => { transcript = structuredClone(evidence); mark('transcript_publication'); retain(transcript); mark('database_validation'); } });
    let environmentFacts;
    let result;
    try {
      result = await observeProvenanceEnvironment({
        trialId: trial.trialId, driverRunId: trial.driverRunId, observerDigest, session,
        attemptId, challenge: binding.challenge, metadata: async options => {
          const observed = await metadata(options);
          insist(identity('approved-environment', observed.facts) === binding.environmentSha256 &&
            observed.facts.network.id === approvedRuntime.networkId, 'Approved material environment differs');
          environmentFacts = observed.facts;
          return observed;
        }, bootIdentity, now, expectedDatabase: expected, allowedClient: row => clients.has(row),
        database: async limits => {
          onEnvironment?.();
          checkWindow();
          const facts = await observe(signal ? { ...limits, signal: AbortSignal.any([limits.signal, signal]) } : limits);
          insist(transcript?.localCompletion === true && transcript.exitStatus === 0 && transcript.signaled === false &&
            transcript.remoteClientCompletion === true && transcript.gracefulInputClosed === true &&
            transcript.rollbackFrame === true && transcript.diagnostic === 'none' && !transcript.holdPhase &&
            transcript.runtime?.boot === approvedRuntime.bootId, 'Complete attributable observer evidence required');
          insist(Array.isArray(transcript.runtime.containers) && transcript.runtime.containers.length === 3 &&
            new Set(transcript.runtime.containers.map(item => item.role)).size === 3 &&
            transcript.runtime.containers.every(item => ['app', 'candidate', 'db'].includes(item.role) &&
              item.running && item.networkId === approvedRuntime.networkId &&
              item.id === environmentFacts.services[item.role].containerId &&
              item.image === environmentFacts.services[item.role].imageId &&
              item.started === environmentFacts.services[item.role].runtime.startedAt &&
              item.restarts === environmentFacts.services[item.role].runtime.restartCount),
          'Attribution runtime does not corroborate the verified environment');
          for (const row of facts.clients) clients.add(row);
          return facts;
        }
      });
    } catch (error) {
      // A failure after claiming can leave an unresolved process or an incomplete
      // record. The claim remains blocking even if writing the ledger fails.
      throw new ObservationUnresolved('Production observation held; retained claim requires reconciliation', { cause: error });
    }
    mark('scope_and_epoch');
    checkWindow();
    validateObservationScope(result, trial, challenge);
    verifyEnvironmentEpoch(result);
    mark('final_runtime_continuity');
    await finalContinuity?.(result, transcript);
    mark('freshness_and_abort');
    productionSample(binding, result, await bootIdentity(), now);
    checkWindow();
    mark('claim_release');
    release(mark);
    mark('claim_release_completed');
    checkWindow();
    return result;
  };
}
