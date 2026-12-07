import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync,
  readdirSync, realpathSync, unlinkSync
} from 'node:fs';
import { checkBatchWindow, checkNextFormalArm, checkSettlementFreshness, checkSettlementRecord, hostBoot, exactFields, formalSuccessor, formalSuccessor03, formalSuccessor04, suffixSuccessor, successorCollection } from './formal-authorization.mjs';
import { noOperationalHolder, verifyFormalRoots, verifyFormalSettlement, verifyFormalSuccessor } from './formal-settlement.mjs';
import { hostname } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual, promisify } from 'node:util';
import { canonical, digest, identity, parseLedgerRecord, parseRecord, publishOnce, readVerified } from './provenance-records.mjs';
import { proposeTransition, retainTransition } from './provenance-receipts.mjs';
import { AdmissionAcknowledgementLost, blockedObservation, checkFreshness, createDispatchPermit, dispatchGate, validateBlockedObservation, validateObservationScope, verifyEnvironmentEpoch } from './provenance-admission.mjs';
import { createProducerHandoff, fixtureArtifactIndex, hasRunnerEvidence, indexIdentity, postArmEvidence, runnerEvidenceQuiescent, sealPendingRunnerEvidence, sealRunnerEvidence } from './provenance-seal.mjs';
import { runFormalHealthyRelease } from './run-formal-healthy-release.mjs';
import { runFormalFaultyCandidate } from './run-formal-faulty-candidate.mjs';
import { runFormalPostRolloutDegradation } from './run-formal-post-rollout-degradation.mjs';

const execute = promisify(execFile);
const repo = fileURLToPath(new URL('../../', import.meta.url));
const runners = { S1: runFormalHealthyRelease, S2: runFormalFaultyCandidate, S3: runFormalPostRolloutDegradation };
const algorithm = 'sha256-fisher-yates-v1';
const sha256 = value => createHash('sha256').update(value).digest('hex');
const hexDigest = /^[a-f0-9]{64}$/;
const gitHash = /^[a-f0-9]{40}$/;
const present = value => typeof value === 'string' && value.trim().length > 0;
const matches = (pattern, value) => typeof value === 'string' && pattern.test(value);
const json = value => JSON.stringify(value);
const copy = value => JSON.parse(json(value));
const read = path => {
  if (!lstatSync(path).isFile()) throw new Error('Expected a regular JSON file: ' + path);
  return JSON.parse(readFileSync(path, 'utf8'));
};
const exists = path => Boolean(lstatSync(path, { throwIfNoEntry: false }));
const active = new Set();

function requireCondition(condition, message) {
  if (!condition) throw new Error(message);
}

function frozenMetadata(environment) {
  const url = typeof environment?.proxyUrl === 'string' ? URL.parse(environment.proxyUrl) : null;
  requireCondition(url?.protocol === 'http:' && url.hostname === '127.0.0.1' && url.port &&
    url.pathname === '/api/work' && url.href === environment.proxyUrl &&
    !url.username && !url.password && !url.search && !url.hash &&
    matches(/^[a-z0-9][a-z0-9_-]*$/, environment.project) &&
    matches(hexDigest, environment.stableConfigSha256) &&
    matches(hexDigest, environment.environmentFingerprint) &&
    matches(hexDigest, environment.composeConfigSha256) && present(environment.host) &&
    present(environment.preflightRef) && present(environment.composeConfigRef) &&
    environment.imageDigests && Object.getPrototypeOf(environment.imageDigests) === Object.prototype &&
    Object.keys(environment.imageDigests).length > 0 &&
    Object.values(environment.imageDigests).every(value => matches(/^sha256:[a-f0-9]{64}$/, value)),
  'Missing or invalid frozen environment metadata');
  const { project, proxyUrl, stableConfigSha256, environmentFingerprint, composeConfigSha256,
    host, preflightRef, composeConfigRef, imageDigests } = environment;
  return { project, proxyUrl, stableConfigSha256, environmentFingerprint, composeConfigSha256,
    host, preflightRef, composeConfigRef, imageDigests: Object.fromEntries(Object.entries(imageDigests).sort()) };
}

function attempt(pair, round) {
  const attemptId = pair.pairId + '-r0' + round;
  return {
    attemptId, round,
    arms: [...pair.plannedOrder].map((arm, index) => {
      const trialId = attemptId + '-' + arm;
      return { scenario: pair.scenario, pairId: pair.pairId, attemptId, round, position: index + 1,
        arm, trialId, driverRunId: trialId + '-driver' };
    })
  };
}

export function generateCollectionManifest({ seed, gitRevision = null, frozen = null, protocolRevision = 'Draft v1.2', successor }) {
  requireCondition(matches(/^(?:[a-f0-9]{2}){1,64}$/, seed), 'Provide an explicit lowercase hex seed (1–64 bytes)');
  requireCondition(gitRevision === null || matches(gitHash, gitRevision), 'Expected a full Git revision');
  const environment = frozen === null ? null : frozenMetadata(frozen);
  requireCondition(['Draft v1.2', 'Controlled v1.3'].includes(protocolRevision), 'Unknown formal protocol revision');
  const provenance = { schemaVersion: 1, protocolRevision, algorithm, seed, gitRevision, frozen: environment };
  if (successor !== undefined) {
    const next = suffixSuccessor(successor);
    requireCondition(exactFields(successor, next ? 'collection dispositionSha256' : 'dispositionSha256') &&
      matches(hexDigest, successor.dispositionSha256) && protocolRevision === 'Controlled v1.3' &&
      seed === formalSuccessor.seed && gitRevision && gitRevision !== formalSuccessor.originalRevision &&
      (!next || gitRevision !== formalSuccessor03.originalRevision) &&
      (successor.collection !== formalSuccessor04.collection || gitRevision !== formalSuccessor04.originalRevision) && environment, 'Invalid exact formal successor scope');
    provenance.successor = next ? { collection: successor.collection, dispositionSha256: successor.dispositionSha256 }
      : { dispositionSha256: successor.dispositionSha256 };
  }
  const scheduleId = 'wc-' + sha256(json(provenance));
  const pairs = Object.keys(runners).flatMap(scenario => {
    const order = ['HC', 'HC', 'HC', 'HC', 'CH', 'CH', 'CH', 'CH'];
    let counter = 0;
    for (let i = order.length - 1; i > 0; i--) {
      const bound = i + 1;
      const limit = 2 ** 32 - (2 ** 32 % bound);
      let word;
      do {
        word = Number.parseInt(sha256(`${algorithm}:${seed}:${scenario}:${counter++}`).slice(0, 8), 16);
      } while (word >= limit);
      const j = word % bound;
      [order[i], order[j]] = [order[j], order[i]];
    }
    return order.map((plannedOrder, index) => {
      const pair = { scenario, pairId: scheduleId + '-' + scenario + '-p0' + (index + 1), plannedOrder };
      return { ...pair, original: attempt(pair, 1) };
    });
  });
  if (successor !== undefined) {
    pairs.splice(0, suffixSuccessor(successor) ? 8 : 1);
    for (const pair of pairs) {
      const originalPairId = formalSuccessor.originalScheduleId + pair.pairId.slice(scheduleId.length);
      pair.originalObligation = { pairId: originalPairId, arms: pair.original.arms.map(({ arm, trialId, driverRunId }) => ({
        trialId, driverRunId, originalTrialId: originalPairId + '-r01-' + arm,
        originalDriverRunId: originalPairId + '-r01-' + arm + '-driver'
      })) };
    }
  }
  return { ...provenance, scheduleId, pairs };
}

export function validateCollectionManifest(manifest) {
  requireCondition(isDeepStrictEqual(manifest, generateCollectionManifest(manifest)),
    'Manifest conflicts with the deterministic schedule or contains invalid identifiers');
}

export function generateRehearsalManifest({ sessionId, gitRevision, frozen, arms }) {
  requireCondition(matches(/^[a-z0-9][a-z0-9-]{0,63}$/, sessionId), 'Provide a unique rehearsal session ID');
  requireCondition(matches(gitHash, gitRevision), 'Expected a full Git revision');
  const environment = frozenMetadata(frozen);
  requireCondition(environment.project === 'health-aware-workflow-comparison' &&
    environment.proxyUrl === 'http://127.0.0.1:18080/api/work', 'Rehearsal requires the comparison project and proxy');
  requireCondition(Array.isArray(arms) && arms.length > 0, 'Select at least one rehearsal arm');
  return { schemaVersion: 1, protocolRevision: 'Draft v1.2', purpose: 'rehearsal', sessionId, gitRevision,
    frozen: environment, arms: arms.map(({ scenario, arm }, index) => {
      requireCondition(Object.hasOwn(runners, scenario) && ['H', 'C'].includes(arm), 'Invalid rehearsal arm');
      const position = index + 1;
      const trialId = `rehearsal-${sessionId}-${position}-${scenario}-${arm}`;
      return { scenario, arm, position, trialId, driverRunId: trialId + '-driver' };
    }) };
}

export function validateCollectionPlan(mode, manifest) {
  if (mode === 'rehearsal' || mode === 'qualification' || (mode === 'fixture' && manifest.purpose === 'rehearsal')) {
    requireCondition(isDeepStrictEqual(manifest, generateRehearsalManifest(manifest)), 'Invalid rehearsal manifest or trial IDs');
  } else {
    requireCondition(['formal', 'fixture'].includes(mode), 'Unknown collection mode');
    validateCollectionManifest(manifest);
  }
}

export function collectionEvidenceDirectory(mode) {
  return { formal: 'trial-evidence', fixture: 'fixture-evidence', qualification: 'qualification-evidence', rehearsal: 'rehearsal-evidence' }[mode];
}

function sync(path) {
  const fd = openSync(path, 'r');
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

function publish(path, value) {
  const target = resolve(path);
  publishOnce(dirname(target), basename(target), Buffer.from(JSON.stringify(value, null, 2) + '\n'));
}

export function initializeCollection(directory, manifest, { mode = 'formal' } = {}) {
  validateCollectionPlan(mode, manifest);
  if (mode === 'formal' && (manifest.successor || [formalSuccessor.collection, formalSuccessor03.collection, formalSuccessor04.collection].includes(basename(directory)))) {
    requireCondition(manifest.successor && resolve(directory) === join(repo, 'experiments/results', successorCollection(manifest.successor)),
      'Incorrect formal successor initialization root');
    verifyFormalSuccessor(manifest.successor, repo, basename(directory));
  }
  mkdirSync(directory, { mode: 0o700 });
  sync(dirname(resolve(directory)));
  mkdirSync(join(directory, 'ledger'), { mode: 0o700 });
  publish(join(directory, 'manifest.json'), { mode, manifest });
}

const eventFile = index => String(index).padStart(6, '0') + '.json';
const validityStatuses = ['valid', 'invalid', 'needs_review'];
const safeOutcome = outcome => outcome.nextArmAllowed === true &&
  (outcome.cleanup?.status === 'completed' ||
    (outcome.scenario === 'S1' && outcome.cleanup?.status === 'not_required')) &&
  outcome.reset?.status === 'verified' && outcome.reset.event?.event === 'reset_verified' &&
  Object.hasOwn(outcome.reset.event, 'evidence') && outcome.reset.event.evidence != null;

function checkOutcome(outcome, trial, path) {
  requireCondition(outcome?.trialId === trial.trialId && outcome.scenario === trial.scenario &&
    outcome.arm === trial.arm && outcome.runId === trial.driverRunId && outcome.directory === path &&
    validityStatuses.includes(outcome.validity?.status) && Array.isArray(outcome.validity.issues) &&
    typeof outcome.nextArmAllowed === 'boolean', 'Missing or conflicting runner evidence');
}

function review(details) {
  requireCondition(present(details?.authorizedBy) && present(details.reason) && present(details.evidenceRef),
    'An explicit authorizer, reason and evidence reference are required');
}

function processAlive(pid) {
  try { process.kill(pid, 0); return true; }
  catch (error) {
    if (error.code === 'ESRCH') return false;
    throw error;
  }
}

function inspectState(state) {
  const trial = state.round?.arms[state.results.length] ?? null;
  if (state.closed) return { status: 'collection_closed' };
  if (state.block) return { status: state.block.status, trial: state.block.trial, reason: state.block.reason };
  if (!state.round) return { status: 'collection_complete' };
  if (trial) return { status: 'planned', trial };
  if (state.rehearsal) return { status: 'collection_complete' };
  if (state.results.every(result => result.outcome?.validity.status === 'valid')) return { status: 'pair_complete' };
  return { status: 'pair_review_required', attemptId: state.round.attemptId };
}

function advance(state, manifest) {
  if (!state.results.every(result => result.outcome?.validity.status === 'valid')) {
    state.shortfalls.push(manifest.pairs[state.pairIndex].pairId);
  } else state.coveredAssignments += state.results.length;
  state.round = manifest.pairs[++state.pairIndex]?.original ?? null;
  state.results = [];
}

function transition(state, event, manifest, evidenceRoot) {
  const current = inspectState(state);
  const trial = state.round?.arms[state.results.length];
  requireCondition(!state.closed, 'Collection ledger is closed');
  switch (event.type) {
    case 'dispatch_intent':
      requireCondition(state.block?.start && !state.block.dispatch && !state.block.error &&
        event.trialId === state.block.start.trial.trialId &&
        event.startedAt === state.block.start.sequence && matches(hexDigest, event.admissionId) &&
        event.qualificationGrantSha256 === state.block.start.qualificationGrantSha256 &&
        event.formalDispatchSha256 === state.block.start.formalDispatchSha256,
      'Conflicting dispatch intent');
      state.block.dispatch = event;
      break;
    case 'final_closure':
      requireCondition(current.status === 'collection_complete' &&
        event.coverage === (state.shortfalls.length ? 'shortfall' : 'complete') &&
        isDeepStrictEqual(event.shortfalls ?? [], state.shortfalls) &&
        event.completedAssignments === (state.rehearsal ? state.completedAssignments : state.coveredAssignments),
      'Final closure does not bind completed collection coverage');
      state.closed = true;
      break;
    case 'start':
    case 'preflight_blocked':
      requireCondition(current.status === 'planned' && isDeepStrictEqual(event.trial, trial) &&
        event.evidencePath === join(evidenceRoot, trial.trialId), 'Conflicting arm start or preflight record');
      requireCondition(event.qualificationGrantSha256 === undefined ||
        (event.mode === 'qualification' && matches(hexDigest, event.qualificationGrantSha256)), 'Invalid qualification grant binding');
      requireCondition(event.formalDispatchSha256 === undefined ||
        (event.mode === 'formal' && matches(hexDigest, event.formalDispatchSha256)), 'Invalid formal dispatch binding');
      if (event.type === 'start') {
        requireCondition(Number.isSafeInteger(event.pid) && event.pid > 0 && present(event.host), 'Invalid start owner');
        state.block = { status: 'interrupted_or_unresolved', trial, start: event,
          reason: 'Durable start exists without a terminal outcome' };
      } else {
        requireCondition(present(event.reason), 'Missing preflight blocking reason');
        if (event.observationAttempt || event.blockedObservation) {
          validateBlockedObservation(event, trial, event.observationAttempt?.observerDigest);
        }
        state.block = { status: 'preflight_blocked', trial, reason: event.reason, observerUnresolved: event.observerUnresolved === true };
      }
      break;
    case 'outcome':
      requireCondition(state.block?.start?.trial.trialId === event.trialId && trial &&
        state.block.start.sequence === event.startedAt && !state.block.error &&
        event.outcomeRef === join(state.block.start.evidencePath, 'summary.json'), 'Conflicting outcome record');
      checkOutcome(event.outcome, trial, state.block.start.evidencePath);
      requireCondition(!state.block.start.observationId || state.block.dispatch,
        'Provenance outcome requires durable dispatch intent');
      state.results.push(event);
      state.completedAssignments++;
      requireCondition(event.sealDisposition === undefined ||
        (['complete', 'partial'].includes(event.sealDisposition) && matches(hexDigest, event.artifactIndexId)),
      'Invalid terminal seal disposition');
      state.block = safeOutcome(event.outcome) && event.sealDisposition !== 'partial' ? null : { status: 'reset_blocked', trial,
        producerUnresolved: event.sealDisposition === 'partial',
        reason: event.sealDisposition === 'partial' ? 'Producer or artifact finalization remains unresolved'
          : 'Runner did not establish safe cleanup and verified reset' };
      break;
    case 'interrupted':
      requireCondition(state.block?.start?.trial.trialId === event.trialId && !state.block.error &&
        present(event.reason), 'Conflicting interruption record');
      requireCondition(event.sealDisposition === undefined || (event.sealDisposition === 'partial' &&
        event.producerUnresolved === true && matches(hexDigest, event.artifactIndexId)), 'Invalid interrupted seal disposition');
      state.block.reason = event.reason;
      state.block.error = true;
      state.block.producerUnresolved = event.producerUnresolved === true;
      break;
    case 'reconcile':
      review(event);
      requireCondition(!state.block?.observerUnresolved, 'Observer termination is unresolved');
      requireCondition(!state.block?.producerUnresolved, 'Producer finalization is unresolved');
      requireCondition(state.block?.trial.trialId === event.trialId && event.resetVerified === true &&
        event.operationsSettled === true, 'Reconciliation must attest settled operations and verified reset');
      if (state.block.start) {
        if (event.outcome) {
          requireCondition(event.outcomeRef === join(state.block.start.evidencePath, 'summary.json') &&
            event.aborted !== true, 'Conflicting recovered outcome reference');
          checkOutcome(event.outcome, state.block.trial, state.block.start.evidencePath);
        } else {
          requireCondition(event.aborted === true, 'Interrupted arm must be recovered or explicitly aborted');
          if (event.unusableSummaryRef !== undefined) {
            requireCondition(event.unusableSummaryRef === join(state.block.start.evidencePath, 'summary.json') &&
              present(event.summaryError), 'Conflicting incomplete summary reference');
          }
        }
        state.results.push(event);
      } else {
        requireCondition(!Object.hasOwn(event, 'outcome') && !Object.hasOwn(event, 'aborted'),
          'Reconciliation conflicts with the existing attempt');
      }
      state.block = null;
      break;
    case 'pair_decision': {
      requireCondition(current.status === 'pair_review_required' && event.attemptId === state.round.attemptId,
        'Pair is not eligible for adjudication');
      review(event);
      if (event.decision === 'replace') {
        const invalid = state.results.find(result => result.trialId === event.invalidTrialId);
        requireCondition(state.round.round < 3, 'Replacement limit reached');
        requireCondition(invalid?.outcome?.validity.status === 'invalid' ||
          ((invalid?.outcome?.validity.status === 'needs_review' || invalid?.aborted === true) &&
            event.adjudicatedValidity === 'invalid'),
        'Replacement requires technical invalidity, not an adverse workflow outcome');
        requireCondition(event.matchingInvalid === true && present(event.technicalReason),
          'Replacement requires a matching-relevant technical justification');
        requireCondition(isDeepStrictEqual(event.rerunOf, state.round.arms.map(arm => arm.trialId)),
          'Replacement must link both arms of the preceding round');
        state.round = attempt(manifest.pairs[state.pairIndex], state.round.round + 1);
        state.results = [];
      } else {
        requireCondition(event.decision === 'retain', 'Unknown pair decision');
        advance(state, manifest);
      }
      break;
    }
    default:
      throw new Error('Unknown collection ledger event: ' + event.type);
  }

  if (inspectState(state).status === 'pair_complete') advance(state, manifest);
}

export function openCollection(directory, options = {}) {
  requireCondition(!options.executionContext, 'Invalid verified execution context');
  return openCollectionInternal(directory, options);
}

const runnerInvocations = new WeakMap();

// Called synchronously at the real runner boundary. Only the verified
// coordinator can insert a live entry, and that entry can be consumed once.
export function consumeQualificationRunnerInvocation(input, scenario) {
  const bound = runnerInvocations.get(input.invocationAuthority);
  requireCondition(['qualification', 'formal'].includes(bound?.mode) && matches(hexDigest, bound.grantSha256) &&
    matches(hexDigest, bound.dispatch.intentId) && bound.dispatch.trialId === bound.trialId &&
    bound.scenario === scenario &&
    bound.arm === input.arm && bound.trialId === input.trialId &&
    bound.driverRunId === input.trialId + '-driver' && bound.evidenceRoot === input.evidenceRoot &&
    bound.handoff === input.producerHandoff && bound.frozen === input.frozen,
  'Accounted production dispatch is locked without an exact live runner invocation');
  runnerInvocations.delete(input.invocationAuthority);
}

export function checkQualificationInvocation({ mode, authority, qualification, trial, intent, start, head, invoked }) {
  requireCondition(mode === 'qualification' && authority?.qualification === qualification &&
    qualification?.trialId === trial.trialId && qualification.driverRunId === trial.driverRunId &&
    intent?.type === 'dispatch_intent' && intent.trialId === trial.trialId &&
    intent.startedAt === start.sequence && intent.admissionId === head && !invoked,
  'Real-runner dispatch is unconditionally locked without exact qualification and live permit');
}

export async function openVerifiedCollection(directory, executionContext) {
  const { verifiedExecutionScope } = await import('./verified-collection-bootstrap.mjs');
  const authority = verifiedExecutionScope(executionContext);
  requireCondition(authority, 'Invalid verified execution context');
  let head = authority.expectedHead;
  const substitute = authority.substitute;
  const fixture = substitute && {
    fixtureRunners: substitute.runners, verifyEnvironment: substitute.verifyEnvironment,
    fixtureProvenance: { store: authority.store, expectedHead: () => head, acceptHead: id => { head = id; },
      observe: substitute.observe, finalSample: substitute.finalSample, acknowledge: substitute.acknowledge,
      postObserve: substitute.postObserve }
  };
  return openCollectionInternal(directory, { ...fixture, expectedMode: authority.mode }, authority, executionContext);
}

function openCollectionInternal(directory, { expectedMode, verifyEnvironment, fixtureRunners,
  now = () => new Date(), verifiedLedger, fixtureProvenance }, authority, executionContext) {
  const root = realpathSync(directory);
  const approvedManifest = authority && readVerified(root, 'manifest.json');
  const { mode, manifest } = approvedManifest ? JSON.parse(approvedManifest)
    : verifiedLedger ? JSON.parse(verifiedLedger.manifest) : read(join(root, 'manifest.json'));
  validateCollectionPlan(mode, manifest);
  requireCondition(expectedMode === undefined || expectedMode === mode, 'Collection mode differs from the expected mode');
  requireCondition(!fixtureRunners || mode === 'fixture', 'Invalid collection mode');
  const manifestHash = sha256(json({ mode, manifest }));
  requireCondition(!fixtureProvenance || (mode === 'fixture' && !verifiedLedger),
    'Fixture provenance cannot authorize production');
  const ledger = join(root, 'ledger');
  const rawLedger = () => readdirSync(ledger).sort().map((file, index) => {
    requireCondition(file === eventFile(index + 1), 'Uncertain ledger publication');
    return readVerified(ledger, file);
  });
  const rehearsal = manifest.purpose === 'rehearsal';
  const verifiedMode = mode === 'formal' || mode === 'qualification';
  requireCondition(!authority || (authority.root === root && authority.mode === mode && !verifiedLedger &&
    authority.manifestSha256 === digest(approvedManifest)), 'Invalid verified execution context');
  let verifiedHead = authority?.expectedHead;
  let batchArm;
  let formalDecision;
  const syntheticFormal = authority?.formal?.synthetic;
  const formalNow = syntheticFormal?.now ?? process.hrtime.bigint;
  const formalBoot = syntheticFormal?.bootIdentity ?? hostBoot;
  const formalBatch = ['formal-batch/v1', 'formal-replacement/v1'].includes(authority?.formal?.record.schema)
    ? authority.formal.record : undefined;
  const authorizedDecision = authority?.formal?.record.schema === 'formal-decision/v1' ? authority.formal.record : undefined;
  function readFormalEvidence(kind, sha256) {
    requireCondition(matches(hexDigest, sha256), 'Formal evidence digest required');
    const bytes = readVerified(authority.observerRecordRoot, kind + '-' + sha256 + '.json');
    requireCondition(digest(bytes) === sha256, 'Formal evidence bytes differ');
    return parseRecord(bytes);
  }

  function verifyFormalSettlementLink(link, record, subject, predecessor) {
    const retained = readFormalEvidence('formal-settlement', link);
    requireCondition(exactFields(retained, 'observed started completed'), 'Invalid retained formal settlement');
    checkSettlementRecord(retained.observed, { authorization: record, trialId: subject, expectedHead: predecessor,
      started: BigInt(retained.started), completed: BigInt(retained.completed), boot: retained.observed.boot });
    return retained;
  }

  function verifyReplacementScope(batch, trial, snapshot, chain) {
    const decision = chain.find(item => item.id === batch.expectedHead);
    const event = decision && snapshot.events[decision.record.count - 1];
    const pair = manifest.pairs.find(entry => entry.pairId === trial.pairId);
    requireCondition(pair && [2, 3].includes(trial.round) && batch.maxStarts === 2 &&
      decision?.record.kind === 'decision' && event?.type === 'pair_decision' && event.decision === 'replace' &&
      decision.record.associated === batch.decisionSha256 &&
      event.attemptId === attempt(pair, trial.round - 1).attemptId &&
      isDeepStrictEqual(batch.assignments, attempt(pair, trial.round).arms.map(arm => arm.trialId)),
    'Replacement scope differs from the authenticated replacement decision');
  }

  function verifyFormalDispatch(event, snapshot, chain) {
    const sha256 = event.formalDispatchSha256;
    const grant = readFormalEvidence('formal-dispatch', sha256);
    const batch = readFormalEvidence('formal-authority', grant.batchSha256);
    const admitted = chain.find(item => item.record.kind === (event.type === 'start' ? 'admission' : 'blocked') &&
      item.record.associated === digest(snapshot.bytes[event.sequence - 1]));
    requireCondition(exactFields(grant, 'schema batchSha256 approvalId expectedHead trial settlementSha256 session pre') &&
      grant.schema === 'formal-dispatch/v1' && grant.approvalId === authority.approvalId &&
      grant.expectedHead === admitted?.record.predecessor && isDeepStrictEqual(JSON.parse(JSON.stringify(grant.trial)), event.trial) &&
      ['formal-batch/v1', 'formal-replacement/v1'].includes(batch.schema) && batch.approvalId === authority.approvalId &&
      batch.collection === authority.collection && batch.candidate === authority.logicalRoot &&
      batch.commitmentRoot === authority.commitmentRoot && batch.environmentSha256 === authority.environmentSha256 &&
      batch.manifestSha256 === authority.manifestSha256 && batch.scheduleId === manifest.scheduleId &&
      batch.revision === manifest.gitRevision && batch.sourceSha256 === authority.sourceSha256 && batch.scenario === event.trial.scenario &&
      grant.pre.environmentSha256 === authority.environmentSha256 && grant.pre.session === grant.session &&
      grant.pre.trialId === event.trial.trialId && grant.pre.driverRunId === event.trial.driverRunId &&
      grant.pre.observerDigest === authority.source['tools/experiments/database-observer-adapter.mjs'] &&
      authority.productionObserver &&
      ['epoch','environmentSha256','observerDigest','placement','runtime','executionUser','expected'].every(key =>
        canonical(grant.pre[key]).equals(canonical(batch.observer[key])) &&
        canonical(grant.pre[key]).equals(canonical(authority.productionObserver[key]))) &&
      (batch.schema === 'formal-replacement/v1' || canonical(batch.assignments).equals(canonical(
        manifest.pairs.filter(p=>p.scenario===batch.scenario).flatMap(p=>p.original.arms.map(t=>t.trialId))))) &&
      chain.some(item => item.id === batch.expectedHead && item.record.count < event.sequence),
    'Formal dispatch evidence differs from the authenticated scope');
    if (batch.schema === 'formal-replacement/v1') verifyReplacementScope(batch, event.trial, snapshot, chain);
    const previous = snapshot.events.slice(0,event.sequence-1).filter(x=>x.type==='start').map(x=>x.trial.trialId);
    checkNextFormalArm(batch, previous, event.trial, BigInt(grant.pre.issued), grant.pre.runtime.bootId);
    const settlement=verifyFormalSettlementLink(grant.settlementSha256,batch,event.trial.trialId,grant.expectedHead);
    checkSettlementFreshness(settlement,BigInt(grant.pre.issued));
    requireCondition(settlement.observed.boot===batch.boot, 'Formal settlement boot differs');
    const intent=snapshot.events.find(x=>x.type==='dispatch_intent'&&x.startedAt===event.sequence);
    if(intent){
      const terminal=snapshot.events.find(x=>x.trialId===event.trial.trialId&&['outcome','interrupted'].includes(x.type));
      if(terminal?.dispatchGate){
        const gate=terminal.dispatchGate;
        checkBatchWindow(batch,BigInt(gate.sample.at),gate.sample.boot);
        checkSettlementFreshness(settlement,BigInt(gate.sample.at));
      }
    }
    return grant;
  }

  function checkAuthority(snapshot) {
    if (!authority) return;
    const retained = authority.store.resolveHead(snapshot.bytes, fixtureProvenance?.expectedHead() ?? verifiedHead);
    requireCondition(!retained.unacknowledged, 'Unacknowledged production ledger prefix');
    const formalBindings = new Map();
    if (authority.exerciseMode || verifiedMode) {
      const attempts = new Set();
      const challenges = new Set();
      for (const event of snapshot.events) {
        let approvedObserver = authority.observerDigest;
        if (['start', 'preflight_blocked'].includes(event.type) && event.qualificationGrantSha256) {
          const grantBytes = readVerified(authority.commitmentRoot,
            authority.collection + '/grant-' + event.qualificationGrantSha256 + '.json');
          const grant = parseRecord(grantBytes);
          const commitment = retained.chain.find(item => item.record.kind === (event.type === 'start' ? 'admission' : 'blocked') &&
            item.record.associated === digest(snapshot.bytes[event.sequence - 1]));
          requireCondition(digest(grantBytes) === event.qualificationGrantSha256 &&
            grant.approvalId === authority.approvalId && grant.collection === authority.logicalRoot &&
            grant.manifestSha256 === authority.manifestSha256 && grant.expectedHead === commitment?.record.predecessor &&
            ['trialId', 'driverRunId', 'scenario', 'arm'].every(key => grant[key] === event.trial[key]),
          'Committed qualification grant association differs');
          approvedObserver = grant.pre.observerDigest;
        }
        if (authority.formalExecution && ['start','preflight_blocked'].includes(event.type)) {
          const grant = verifyFormalDispatch(event,snapshot,retained.chain);
          approvedObserver = grant.pre.observerDigest;
          if(event.type==='start')formalBindings.set(event.trial.trialId,{pre:grant.pre,dispatchSha256:event.formalDispatchSha256});
        }
        if (['pair_decision', 'reconcile'].includes(event.type)) {
          requireCondition(event.reviewSha256 === reviewDigest(event, snapshot), 'Committed review evidence differs');
          if(authority.formalExecution){
            const decision=readFormalEvidence('formal-authority',event.formalDecisionSha256);
            const committed=retained.chain.find(item=>item.record.kind==='decision' &&
              item.record.associated===digest(snapshot.bytes[event.sequence-1]));
            requireCondition(decision.schema==='formal-decision/v1' && decision.approvalId===authority.approvalId &&
              decision.collection===authority.collection && decision.candidate===authority.logicalRoot &&
              decision.commitmentRoot===authority.commitmentRoot && decision.environmentSha256===authority.environmentSha256 &&
              decision.manifestSha256===authority.manifestSha256 && decision.sourceSha256===authority.sourceSha256 &&
              decision.revision===manifest.gitRevision && decision.expectedHead===committed?.record.predecessor &&
              decision.subject===(event.trialId??event.attemptId) && decision.reviewSha256===event.reviewSha256 &&
              decision.operator===event.authorizedBy && decision.action===(event.decision??'reconcile') &&
              (event.type!=='reconcile'||decision.aborted===(event.aborted===true)),
            'Formal decision authority differs from committed review');
            verifyFormalSettlementLink(event.settlementSha256,decision,decision.subject,decision.expectedHead);
          }
        } else if (event.type === 'preflight_blocked') {
          validateBlockedObservation(event, event.trial, approvedObserver);
          const { attemptId, challenge } = event.blockedObservation;
          requireCondition(!attempts.has(attemptId) && !challenges.has(challenge), 'Blocked observation was reused');
          attempts.add(attemptId);
          challenges.add(challenge);
        }
      }
    }
    const assigned = (manifest.arms ?? manifest.pairs.flatMap(pair => pair.original.arms)).map(arm => arm.trialId);
    requireCondition(isDeepStrictEqual(assigned, authority.assignments), 'Approved assignment scope differs');
    const next = inspectState(snapshot.state);
    if (next.status === 'planned') {
      const trial = snapshot.state.round?.arms[snapshot.state.results.length];
      requireCondition(trial?.trialId === next.trial.trialId, 'Unexpected pending assignment');
    }
    return formalBindings;
  }
  const evidenceRoot = join(authority?.logicalRoot ?? verifiedLedger?.logicalRoot ?? root, collectionEvidenceDirectory(mode));
  const load = () => {
    const bytes = verifiedLedger?.records ?? (authority && rawLedger());
    const state = { pairIndex: 0, rehearsal, round: rehearsal ? { arms: manifest.arms } : manifest.pairs[0].original,
      results: [], block: null, completedAssignments: 0, coveredAssignments: 0, shortfalls: [] };
    const files = bytes ? bytes.map((_, i) => eventFile(i + 1))
      : readdirSync(ledger).filter(file => !file.startsWith('.pending-')).sort();
    const events = files.map((file, index) => {
      requireCondition(file === eventFile(index + 1), 'Missing, duplicate or unexpected collection ledger record');
      // Keep replay's ordinary JSON objects after strict ledger validation.
      if (bytes) parseLedgerRecord(bytes[index]);
      const event = bytes ? JSON.parse(bytes[index]) : read(join(ledger, file));
      requireCondition(event.sequence === index + 1 && event.manifestHash === manifestHash &&
        event.mode === mode && present(event.recordedAt), 'Conflicting collection ledger metadata');
      transition(state, event, manifest, evidenceRoot);
      return event;
    });
    return { state, events, bytes };
  };
  const append = ({ state, events }, payload) => {
    const event = { ...payload, sequence: events.length + 1, manifestHash, mode, recordedAt: now().toISOString() };
    transition(state, event, manifest, evidenceRoot);
    publish(join(ledger, eventFile(event.sequence)), event);
    return event;
  };

  function reviewDigest(event, snapshot) {
    requireCondition(authority.reviewers.includes(event.authorizedBy) &&
      /^review-[a-f0-9]{64}\.json$/.test(event.evidenceRef), 'Approved reviewer and review record are required');
    const bytes = readVerified(root, event.evidenceRef);
    const proof = parseRecord(bytes);
    const fields = ['schema', 'type', 'subject', 'authorizedBy', 'reason'];
    if (event.type === 'reconcile') fields.push('sourceSha256', 'observationSha256');
    else {
      fields.push('decision', 'sourceSha256s');
      if (event.decision === 'replace') fields.push('invalidTrialId', 'technicalReason', 'observedValidity', 'observedIssues');
    }
    requireCondition(proof && Object.keys(proof).sort().join(',') === fields.sort().join(',') &&
      event.evidenceRef === 'review-' + digest(bytes) + '.json' &&
      proof.schema === 'operational-review/v1' && proof.type === event.type &&
      proof.subject === (event.trialId ?? event.attemptId) && proof.authorizedBy === event.authorizedBy &&
      proof.reason === event.reason, 'Review evidence does not substantiate the requested transition');
    const prior = snapshot.events.slice(0, event.sequence ? event.sequence - 1 : snapshot.events.length);
    const committedBytes = snapshot.bytes ?? rawLedger();
    if (event.type === 'reconcile') {
      const hold = prior.findLast(record => ['preflight_blocked', 'outcome', 'interrupted'].includes(record.type) &&
        (record.trialId ?? record.trial?.trialId) === event.trialId);
      requireCondition(hold && proof.sourceSha256 === digest(committedBytes[hold.sequence - 1]) &&
        matches(hexDigest, proof.observationSha256), 'Reconciliation does not bind the original committed hold');
      const observationBytes = readVerified(root, 'reset-observation-' + proof.observationSha256 + '.json');
      const observation = parseRecord(observationBytes);
      requireCondition(observation && Object.keys(observation).sort().join(',') ===
        'environmentSha256,observer,observerState,operations,ownership,routing,schema,sourceSha256,trialId' &&
        digest(observationBytes) === proof.observationSha256 &&
        observation.schema === 'reset-observation/v1' && observation.trialId === event.trialId &&
        observation.sourceSha256 === proof.sourceSha256 && observation.observer === authority.observerDigest &&
        observation.environmentSha256 === authority.environmentSha256 &&
        observation.routing === 'stable' && observation.ownership === 'clear' &&
        observation.operations === 'quiescent' && observation.observerState === 'terminated',
      'Reconciliation lacks matching reset and termination observations');
    } else {
      const evidence = prior.filter(record => ['outcome', 'reconcile'].includes(record.type) &&
        (record.trialId === event.attemptId + '-H' || record.trialId === event.attemptId + '-C') &&
        (record.outcome || record.aborted));
      const sources = evidence.map(record => digest(committedBytes[record.sequence - 1]));
      const invalid = evidence.find(record => record.trialId === event.invalidTrialId);
      requireCondition(sources.length === 2 && JSON.stringify(proof.sourceSha256s) === JSON.stringify(sources) &&
        proof.decision === event.decision && (event.decision !== 'replace' ||
          (invalid && proof.invalidTrialId === event.invalidTrialId && proof.technicalReason === event.technicalReason &&
            proof.observedValidity === (invalid.outcome?.validity.status ?? 'aborted') &&
            JSON.stringify(proof.observedIssues) === JSON.stringify(invalid.outcome?.validity.issues ?? []) &&
            (invalid.aborted === true || proof.observedIssues.some(present)))),
      'Pair decision does not corroborate the committed attempt');
    }
    return digest(bytes);
  }

  function appendDecision(snapshot, event) {
    if (formalDecision) {
      checkAuthority(snapshot);
      if (!syntheticFormal) noOperationalHolder(repo.replace(/\/$/, ''));
      checkSettlementFreshness(formalDecision.settlement, formalNow());
      requireCondition((event.trialId ?? event.attemptId) === authorizedDecision.subject &&
        event.evidenceRef === 'review-' + authorizedDecision.reviewSha256 + '.json',
      'Decision subject or review digest differs');
      const retained = authority.store.resolveHead(snapshot.bytes, verifiedHead);
      requireCondition(retained.head.record.kind !== 'admission' && retained.head.record.kind !== 'closure',
        'Decision requires a retained interruption, outcome or eligible blocked head');
      const reviewSha256 = reviewDigest(event, snapshot);
      const decision = append(snapshot, { ...event, reviewSha256, formalDecisionSha256: authority.formal.sha256,
        settlementSha256: formalDecision.settlement.sha256 });
      verifiedHead = retainTransition(authority.store, rawLedger(), verifiedHead, 'decision',
        { producer: authorizedDecision.operator, time: now() }).id;
      return { decision, head: verifiedHead };
    }
    const scope = fixtureProvenance;
    requireCondition(scope || !snapshot.events.some(record => record.observationId || record.observationAttempt),
      'Committed fixture requires its retained provenance context');
    const head = scope?.expectedHead();
    if (scope) requireCondition(!scope.store.resolveHead(rawLedger(), head).unacknowledged,
      'Unacknowledged ledger prefix');
    if (authority?.exerciseMode) event = { ...event, reviewSha256: reviewDigest(event, snapshot) };
    const decision = append(snapshot, event);
    if (scope) scope.acceptHead(retainTransition(scope.store, rawLedger(), head, 'decision',
      { producer: 'fixture', time: now() }).id);
    return decision;
  }

  async function freshSettlement(record, subject) {
    const { verifiedObserverTransport } = await import('./database-observer-qualification.mjs');
    const started = formalNow(), boot = formalBoot(), expectedHead = verifiedHead;
    const scope = { authorization: record, repository: repo.replace(/\/$/, ''), expectedHead, subject, successor: manifest.successor };
    let observed;
    if (syntheticFormal) {
      verifyFormalRoots(authority.formal.profile, { ...record, repository: scope.repository, successor: scope.successor });
      observed = await syntheticFormal.settle(scope);
    } else {
      const transport = await verifiedObserverTransport(executionContext);
      observed = await verifyFormalSettlement(authority.formal.profile, { ...scope, command: transport.command });
    }
    const completed = formalNow();
    checkSettlementRecord(observed, { authorization: record, trialId: subject, expectedHead, started, completed, boot });
    requireCondition(verifiedHead === expectedHead && formalBoot() === boot, 'Formal settlement checkpoint changed');
    const bytes = canonical({ observed, started: started.toString(), completed: completed.toString() });
    const id = digest(bytes);
    publishOnce(authority.observerRecordRoot, 'formal-settlement-' + id + '.json', bytes);
    return { sha256: id, started: started.toString(), completed: completed.toString() };
  }

  function observationPhase(grant, trial) {
    const at = formalNow();
    return { ...formalBatch.observer, schema: 'production-database-observation/v1',
      trialId: trial.trialId, driverRunId: trial.driverRunId, session: grant.session,
      attemptId: randomUUID(), challenge: randomUUID(), issued: at.toString(), expires: (at + 60_000_000_000n).toString() };
  }

  async function formalOperation(callback) {
    const path = join(authority.observerRecordRoot, 'formal-operation.json');
    publishOnce(authority.observerRecordRoot, 'formal-operation.json', canonical({
      authoritySha256: authority.formal.sha256, boot: formalBoot(), pid: process.pid, head: verifiedHead }));
    try { return await callback(); }
    finally {
      // Only this process can reach this release. A killed process leaves its
      // durable claim in place for separately authorized disposition.
      unlinkSync(path);
      sync(authority.observerRecordRoot);
    }
  }

  const api = {
    verificationSnapshot(expectedClosure) {
      requireCondition(authority?.contractSha256 && !authority.substitute,
        'Authenticated read-only replay and approved contract are required');
      const snapshot = load();
      const formalBindings = checkAuthority(snapshot);
      const head = authority.store.resolveHead(snapshot.bytes, verifiedHead,
        { final: expectedClosure !== undefined, expectedClosure }).head;
      const final = expectedClosure !== undefined;
      requireCondition(!final || snapshot.state.closed, 'Expected closure lacks semantic coverage');
      return { verifiedLedger: { manifest: Buffer.from(approvedManifest), records: snapshot.bytes, logicalRoot: authority.logicalRoot },
        events: snapshot.events, mode, exerciseMode: authority.exerciseMode ?? null,
        contractSha256: authority.contractSha256, sourceRevision: authority.sourceRevision,
        observerDigest: authority.observerDigest, environmentSha256: authority.environmentSha256,
        commitmentHead: head.id, final, coverage: final ? snapshot.events.at(-1) : null,
        ...(authority.formalExecution && { formalBindings, observerRecordRoot: authority.observerRecordRoot, observerSource: authority.source }) };
    },
    inspect() {
      const snapshot = load();
      checkAuthority(snapshot);
      const { state, events } = snapshot;
      const status = inspectState(state);
      const start = state.block?.start;
      if (start && !state.block.error && start.host === hostname() &&
          (active.has(join(root, start.trial.trialId)) || (start.pid !== process.pid && processAlive(start.pid)))) {
        status.status = 'started';
        status.reason = 'Starting process may still be active';
      }
      return { mode, manifestHash, ...status, events, ...(authority?.exerciseMode && { exerciseMode: authority.exerciseMode }) };
    },

    async runFormalBatch() {
      requireCondition(formalBatch, 'Explicit formal batch authority required');
      return formalOperation(async () => {
        const terminals = [];
        let stopReason = 'scope_complete';
        while (true) {
          const snapshot = load();
          checkAuthority(snapshot);
          const next = inspectState(snapshot.state);
          if (formalBatch.schema === 'formal-replacement/v1' && verifiedHead === formalBatch.expectedHead) {
            requireCondition(next.status === 'planned' && next.trial.position === 1 &&
              snapshot.state.round.arms.every(arm => !exists(join(evidenceRoot, arm.trialId))),
            'Replacement requires two fresh evidence directories and its first eligible arm');
            verifyReplacementScope(formalBatch, next.trial, snapshot,
              authority.store.resolveHead(snapshot.bytes, verifiedHead).chain);
          }
          if (next.status !== 'planned') { stopReason = next.status; break; }
          const originalStarts = snapshot.events.filter(x => x.type === 'start').map(x => x.trial.trialId);
          const completed = originalStarts.filter(id => formalBatch.assignments.includes(id)).length;
          if (completed >= formalBatch.maxStarts || !formalBatch.assignments.includes(next.trial.trialId)) break;
          const at = formalNow();
          if (at >= BigInt(formalBatch.expires)) { stopReason = 'expired'; break; }
          checkNextFormalArm(formalBatch, originalStarts, next.trial, at, formalBoot());
          // Reserve the remaining measured workload time for both arms when
          // opening a pair; expiry itself never interrupts an admitted arm.
          if (next.trial.position === 1 && BigInt(formalBatch.expires) - at < 240_000_000_000n) {
            stopReason = 'pair_boundary_before_expiry'; break;
          }
          const settlement = await freshSettlement(formalBatch, next.trial.trialId);
          const grant = { schema: 'formal-dispatch/v1', batchSha256: authority.formal.sha256,
            approvalId: authority.approvalId, expectedHead: verifiedHead, trial: next.trial,
            settlementSha256: settlement.sha256, session: randomUUID() };
          grant.pre = observationPhase(grant, next.trial);
          const bytes = canonical(grant), sha256 = digest(bytes);
          publishOnce(authority.observerRecordRoot, 'formal-dispatch-' + sha256 + '.json', bytes);
          batchArm = { grant, sha256, settlement };
          let result;
          try { result = await api.runNext(); } finally { batchArm = undefined; }
          terminals.push(result);
          if (result.type !== 'outcome' || result.sealDisposition !== 'complete' ||
            !safeOutcome(result.outcome) || result.outcome.validity.status !== 'valid') {
            stopReason = 'review_required'; break;
          }
        }
        return { mode: 'formal', head: verifiedHead, stopReason, terminals };
      });
    },

    async publishFormalDecision() {
      requireCondition(authorizedDecision, 'Explicit formal decision authority required');
      return formalOperation(async () => {
        const snapshot = load();
        checkAuthority(snapshot);
        const proof = parseRecord(readVerified(root, 'review-' + authorizedDecision.reviewSha256 + '.json'));
        requireCondition(proof.subject === authorizedDecision.subject && proof.authorizedBy === authorizedDecision.operator &&
          (authorizedDecision.action === 'reconcile' ? proof.type === 'reconcile' :
            proof.type === 'pair_decision' && proof.decision === authorizedDecision.action),
        'Reviewed decision does not match the authorized action and subject');
        const settlement = await freshSettlement(authorizedDecision, proof.subject);
        formalDecision = { settlement };
        try {
          const input = { ...proof, evidenceRef: 'review-' + authorizedDecision.reviewSha256 + '.json',
            resetVerified: true, operationsSettled: true, aborted: authorizedDecision.aborted };
          if (proof.type === 'reconcile') return api.reconcile(input);
          return api.decidePair({ ...input, matchingInvalid: proof.decision === 'replace',
            adjudicatedValidity: proof.decision === 'replace' ? 'invalid' : undefined });
        } finally { formalDecision = undefined; }
      });
    },

    async runNext() {
      requireCondition(!verifiedLedger, 'Verified ledger snapshot is read-only');
      const qualification = authority?.qualification;
      if (verifiedMode) {
        requireCondition(authority, 'Formal execution requires verified provenance admission');
        checkAuthority(load());
        if (!(mode === 'qualification' && qualification) && !(mode === 'formal' && batchArm)) {
          throw new Error('Production dispatch is locked pending separate operational authorization');
        }
      }
      requireCondition(mode !== 'rehearsal' || expectedMode === 'rehearsal', 'Explicit rehearsal execution mode is required');
      const snapshot = load();
      checkAuthority(snapshot);
      const next = inspectState(snapshot.state);
      requireCondition(next.status === 'planned', 'No eligible arm: ' + next.status);
      const { trial } = next;
      let scope = fixtureProvenance;
      let productionBinding;
      let stage = 'environment';
      const completedChecks = [];
      if (verifiedMode) {
        requireCondition((mode === 'qualification' && qualification &&
          qualification.trialId === trial.trialId && qualification.driverRunId === trial.driverRunId) ||
          (mode === 'formal' && batchArm && isDeepStrictEqual(batchArm.grant.trial, trial)),
        'Qualification grant differs from the next assignment');
        productionBinding = batchArm?.grant.pre ?? qualification.pre;
        const { createProductionObservation, productionObservationClaim, productionSample } = await import('./production-database-observation.mjs');
        const { verifiedObserverTransport } = await import('./database-observer-qualification.mjs');
        const { observeRehearsalEnvironment } = await import('./rehearsal-environment.mjs');
        const synthetic = syntheticFormal ?? authority.syntheticQualification;
        const transport = synthetic ?? await verifiedObserverTransport(executionContext);
        const observations = authority.observerRecordRoot;
        const monotonic = synthetic?.now ?? process.hrtime.bigint;
        const bootIdentity = synthetic?.bootIdentity ??
          (() => readFileSync('/proc/sys/kernel/random/boot_id', 'ascii').trim());
        const metadata = synthetic?.metadata ?? (async (options, command = transport.command) => {
          const observed = await observeRehearsalEnvironment({ ...options, command });
          requireCondition(observed.gitRevision === manifest.gitRevision &&
            isDeepStrictEqual(frozenMetadata(observed.frozen), manifest.frozen),
          'Verified environment differs from the manifest');
          return observed;
        });
        let retainedHead = verifiedHead;
        let transcript;
        let preAdmissionSample;
        let continuityVerified = false;
        const verifyContinuity = async (binding, observation, evidence, phaseTransport, boundary) => {
          const localDeadline = monotonic() + 5_000_000_000n;
          const deadline = boundary && boundary.deadline < localDeadline ? boundary.deadline : localDeadline;
          const localSignal = AbortSignal.timeout(5000);
          const signal = boundary ? AbortSignal.any([localSignal, boundary.signal]) : localSignal;
          requireCondition(!signal.aborted && monotonic() < deadline, 'Final runtime budget elapsed');
          const current = await phaseTransport.runtime({ signal, deadline });
          requireCondition(isDeepStrictEqual(current, evidence?.runtime), 'Observer runtime continuity changed');
          return productionSample(binding, observation, bootIdentity(), monotonic);
        };
        const observer = (binding, phaseTransport, pre, boundary) => createProductionObservation(binding, {
          deadline: boundary?.deadline, mark: boundary?.mark,
          ...phaseTransport, now: monotonic, bootIdentity,
          metadata: options => metadata(options, boundary && !synthetic ? (file, args, invocation) =>
            phaseTransport.command(file, args, { ...invocation, signal: boundary.signal, deadline: boundary.deadline })
            : phaseTransport.command),
          finalContinuity: async (observation, evidence) => {
            const sample = await verifyContinuity(binding, observation, evidence, phaseTransport, boundary);
            if (pre) preAdmissionSample = sample;
          },
          onEnvironment: pre ? () => { completedChecks.push('environment'); stage = 'observation'; } : undefined,
          ...productionObservationClaim(observations, binding),
          retain: evidence => {
            if (pre) transcript = evidence;
            publishOnce(observations, 'observer-transcript-' + binding.attemptId + '.json', canonical(evidence));
          }
        });
        scope = {
          producer: mode, store: authority.store,
          expectedHead: () => retainedHead, acceptHead: id => { retainedHead = id; if (mode === 'formal') verifiedHead = id; },
          observe: observer(productionBinding, transport, true),
          preAdmissionSample: () => preAdmissionSample,
          finalSample: async observation => {
            const refreshed = await metadata({ provenance: true }, transport.command);
            requireCondition(identity('approved-environment', refreshed.facts) === authority.environmentSha256,
              'Final environment or ownership differs');
            const sample = await verifyContinuity(productionBinding, observation, transcript, transport);
            continuityVerified = true;
            return sample;
          },
          invocationSample(observation) {
            requireCondition(continuityVerified && !exists(join(observations, 'observer-pending.json')),
              'Final observer continuity or closure is unconfirmed');
            continuityVerified = false;
            return productionSample(productionBinding, observation, bootIdentity(), monotonic);
          },
          retainPostFailure: diagnostic => publishOnce(observations,
            'post-arm-failure-' + trial.trialId + '.json', canonical({ trialId: trial.trialId,
              formalPostSha256: batchArm?.postSha256 ?? null, ...diagnostic })),
          retainLatePostSettlement: diagnostic => publishOnce(observations,
            'post-arm-late-settlement-' + trial.trialId + '.json', canonical({ trialId: trial.trialId,
              formalPostSha256: batchArm?.postSha256 ?? null, ...diagnostic })),
          postObserve: async (_before, signal, budget) => {
            budget.mark('post_binding_publication');
            const post = batchArm ? observationPhase(batchArm.grant, trial) : qualification.post;
            if (batchArm) {
              const bytes = canonical(post);
              batchArm.postSha256 = digest(bytes);
              publishOnce(observations, 'formal-post-' + batchArm.postSha256 + '.json', bytes);
            }
            budget.mark('observer_transport');
            const postTransport = synthetic ?? await verifiedObserverTransport(executionContext, 'post');
            return observer(post, postTransport, false, { ...budget, signal })(trial,
              { attemptId: post.attemptId, challenge: post.challenge, observerDigest: post.observerDigest }, signal);
          }
        };
      }

      requireCondition(scope || !snapshot.events.some(event => event.observationId || event.observationAttempt),
        'Committed fixture requires its retained provenance context');
      let head = scope?.expectedHead();
      let observation;
      const challenge = productionBinding ? { attemptId: productionBinding.attemptId,
        challenge: productionBinding.challenge, observerDigest: authority.observerDigest } :
        scope && { attemptId: randomUUID(), challenge: randomUUID(),
          ...(authority && { observerDigest: authority.observerDigest }) };
      if (scope) {
        const approval = scope.store.loadApproval();
        requireCondition(approval.mode === (verifiedMode ? mode : 'fixture') && approval.manifestSha256 ===
          digest(readVerified(root, 'manifest.json')), 'Scoped approval differs from the exact manifest');
        const retained = scope.store.resolveHead(rawLedger(), head);
        requireCondition(!retained.unacknowledged, 'Unacknowledged ledger prefix');
      }
      const grantLink = batchArm ? { formalDispatchSha256: batchArm.sha256 } : authority?.qualificationGrantSha256 ?
        { qualificationGrantSha256: authority.qualificationGrantSha256 } : {};
      const evidencePath = join(evidenceRoot, trial.trialId);
      requireCondition(!exists(evidencePath), 'Trial evidence path already exists: ' + evidencePath);
      const run = syntheticFormal ? syntheticFormal.run : authority?.syntheticQualification ? authority.syntheticQualification.run :
        (mode === 'fixture' ? fixtureRunners : runners)?.[trial.scenario];
      requireCondition(typeof run === 'function' && (verifiedMode || typeof verifyEnvironment === 'function'),
        'Execution requires a scenario runner and an explicit environment verifier');
      try {
        requireCondition(manifest.gitRevision && manifest.frozen, 'Frozen Git and environment metadata are required');
        if (mode !== 'fixture' && !authority?.syntheticQualification && !syntheticFormal) {
          const git = async (...args) => {
            const result = await execute('git', ['-C', repo, ...args], { encoding: 'utf8' });
            return result.stdout.trim();
          };
          requireCondition(await git('branch', '--show-current') === 'workflow-comparison' &&
            await git('rev-parse', 'HEAD') === manifest.gitRevision && (await git('status', '--porcelain')).length === 0,
          'Frozen Git checkpoint must match a clean workflow-comparison checkout');
          requireCondition(hostname() === manifest.frozen.host &&
            process.env.COMPOSE_PROJECT_NAME === manifest.frozen.project &&
            process.env.DEPLOYMENT_PROXY_URL === manifest.frozen.proxyUrl, 'Frozen process environment mismatch');
          if (rehearsal) {
            const expectedFiles = ['compose.yaml', 'compose.comparison.yaml'].map(file => resolve(repo, file)).join(':');
            requireCondition(process.env.COMPOSE_FILE === expectedFiles && !process.env.COMPOSE_PATH_SEPARATOR,
              'Rehearsal requires the explicit comparison Compose file list');
          }
        }
        if (!verifiedMode) {
          const verified = await verifyEnvironment(copy({ gitRevision: manifest.gitRevision, frozen: manifest.frozen }));
          requireCondition(verified?.gitRevision === manifest.gitRevision &&
            isDeepStrictEqual(frozenMetadata(verified.frozen), manifest.frozen),
          'Verified environment differs from the manifest');
        }
        if (scope) {
          if (!verifiedMode) {
            completedChecks.push('environment');
            stage = 'observation';
          }
          observation = await scope.observe(trial, challenge);
          completedChecks.push('observation');
          stage = 'identity';
          validateObservationScope(observation, trial, challenge);
          verifyEnvironmentEpoch(observation, { fixture: mode === 'fixture' });
          const approval = scope.store.loadApproval();
          requireCondition(approval.environmentSha256 === identity('approved-environment', observation.facts),
            'Actual environment differs from retained expectations');
          completedChecks.push('identity');
          stage = 'freshness';
          checkFreshness(observation, verifiedMode ? scope.preAdmissionSample() : await scope.finalSample(observation));
        }
      } catch (error) {
        const failure = scope && blockedObservation({ trial, challenge,
          observer: authority?.observerDigest ?? 'legacy-synthetic-adapter', stage, completedChecks, error });
        const blocked = append(snapshot, { type: 'preflight_blocked', trial, evidencePath, ...grantLink,
          reason: scope ? (verifiedMode ? 'Production observation failed or unresolved' : 'Fixture observation failed or unresolved') : String(error.message ?? error),
          ...(scope && { observationAttempt: challenge, blockedObservation: failure,
            observerUnresolved: failure.termination === 'unresolved' }) });
        if (scope) scope.acceptHead(retainTransition(scope.store, rawLedger(), head, 'blocked',
          { producer: scope.producer ?? 'fixture', time: now() }).id);
        return blocked;
      }
      if (batchArm) {
        const at = formalNow();
        checkNextFormalArm(formalBatch, snapshot.events.filter(event => event.type === 'start').map(event => event.trial.trialId),
          trial, at, formalBoot());
        checkSettlementFreshness(batchArm.settlement, at);
      }
      if (!exists(evidenceRoot)) {
        mkdirSync(evidenceRoot, { recursive: true, mode: 0o700 });
        sync(root);
      }
      requireCondition(realpathSync(evidenceRoot) === evidenceRoot && !exists(evidencePath),
        'Trial evidence directory conflicts with the planned path');
      let observationId;
      if (scope) {
        observationId = identity('observation', observation);
        publishOnce(root, 'observation-' + observationId + '.json', canonical(observation));
      }
      const start = append(snapshot, { type: 'start', trial, evidencePath, pid: process.pid, host: hostname(),
        ...grantLink, ...(scope && { observationId }) });
      const key = join(root, trial.trialId);
      active.add(key);
      let outcome;
      let artifactIndexId;
      let sealDisposition;
      let admissionRetained = false;
      let pendingProducer = false;
      let gate;
      const accounting = scope && createProducerHandoff(trial);
      try {
        const { project, proxyUrl, stableConfigSha256, environmentFingerprint } = manifest.frozen;
        let permittedIntent;
        let invoked = false;
        const invoke = () => {
          if (verifiedMode) {
            if (batchArm) {
              if (!syntheticFormal) noOperationalHolder(repo.replace(/\/$/, ''));
              checkBatchWindow(formalBatch, formalNow(), formalBoot());
              checkSettlementFreshness(batchArm.settlement, formalNow());
              requireCondition(!invoked && permittedIntent?.formalDispatchSha256 === batchArm.sha256 &&
                permittedIntent.trialId === trial.trialId && permittedIntent.startedAt === start.sequence &&
                permittedIntent.admissionId === head, 'Formal invocation authority differs from durable intent');
            } else checkQualificationInvocation({ mode, authority, qualification, trial, intent: permittedIntent,
              start, head, invoked });
            const bytes = rawLedger();
            requireCondition(bytes.length === start.sequence + 1 &&
              bytes.at(-1).equals(Buffer.from(JSON.stringify(permittedIntent, null, 2) + '\n')),
            'Durable qualification intent differs');
            const retained = scope.store.resolveHead(bytes, head);
            requireCondition(retained.unacknowledged === 1 && retained.head.record.kind === 'admission',
              'Qualification admission differs after intent');
            invoked = true;
            // The final sample and invocation stay in this synchronous frame.
            const sample = scope.invocationSample(observation);
            gate = dispatchGate(observationId, digest(bytes.at(-2)), permittedIntent, sample);
          }
          const settings = Object.freeze({ project, proxyUrl, stableConfigSha256, environmentFingerprint });
          const input = { arm: trial.arm, trialId: trial.trialId, evidenceRoot,
            ...(scope && { accountEvidence: true, producerHandoff: accounting.handoff }), frozen: settings };
          if (verifiedMode && !authority.syntheticQualification && !syntheticFormal) {
            requireCondition(batchArm || authority.qualificationGrantSha256, 'Missing immutable runner grant');
            const token = Object.freeze({});
            runnerInvocations.set(token, { mode, scenario: trial.scenario, arm: trial.arm, trialId: trial.trialId,
              driverRunId: trial.driverRunId, evidenceRoot, handoff: accounting.handoff, frozen: settings,
              grantSha256: batchArm?.sha256 ?? authority.qualificationGrantSha256, dispatch: gate });
            input.invocationAuthority = token;
            // The real runner consumes its token synchronously, before it can create producers.
            try { return run(input); } finally { runnerInvocations.delete(token); }
          }
          return run(input);
        };
        let result;
        if (scope) {
          const records = rawLedger();
          const proposal = proposeTransition(scope.store, records, head, 'admission',
            { producer: scope.producer ?? 'fixture', time: now() });
          const proposedBytes = canonical(proposal);
          const proposedId = identity('commitment', proposal);
          // Only a completed durable retention can enter acknowledgement recovery.
          const admission = scope.store.retain(proposal, records, head);
          requireCondition(admission.id === proposedId && admission.bytes.equals(proposedBytes),
            'Retained admission differs from the exact proposal');
          head = proposedId;
          admissionRetained = true;
          const permit = createDispatchPermit({ observation, start: { rawSha256: digest(records.at(-1)) },
            verifyAdmission: async () => {
              try { await scope.acknowledge?.(proposedId); }
              catch (error) {
                if (!(error instanceof AdmissionAcknowledgementLost)) throw error;
                checkFreshness(observation, await scope.finalSample(observation));
                scope.store.recoverExact(rawLedger(), proposedId, proposedBytes);
              }
              const retained = scope.store.resolveHead(rawLedger(), proposedId);
              requireCondition(!retained.unacknowledged, 'Admission prefix changed during acknowledgement');
              scope.acceptHead(proposedId);
              return retained.head;
            },
            appendIntent: admissionId => append(load(), { type: 'dispatch_intent', trialId: trial.trialId,
              startedAt: start.sequence, admissionId, ...grantLink }),
            finalSample: () => scope.finalSample(observation),
            recordGate: (sample, intent) => {
              if (verifiedMode) permittedIntent = intent;
              else gate = dispatchGate(observationId, digest(records.at(-1)), intent, sample);
            },
            invoke });
          const completion = await Promise.race([
            permit().then(value => ({ value })),
            accounting.pending.then(boundary => ({ boundary }))
          ]);
          if (completion.boundary) {
            pendingProducer = true;
            const index = sealPendingRunnerEvidence({ handoff: accounting.handoff, boundary: completion.boundary,
              root, prefix: join(collectionEvidenceDirectory(mode), trial.trialId), trial });
            artifactIndexId = indexIdentity(index);
            publishOnce(root, 'artifact-index-' + artifactIndexId + '.json', canonical(index));
            sealDisposition = 'partial';
          } else result = completion.value;
        } else result = await invoke();
        if (pendingProducer) throw new Error('Unresolved producer at the approved finalization boundary');
        const summaryPath = join(evidencePath, 'summary.json');
        outcome = read(summaryPath);
        checkOutcome(outcome, trial, evidencePath);
        requireCondition(isDeepStrictEqual(outcome, copy(result)), 'Runner return conflicts with summary.json');
        sync(summaryPath);
        sync(evidencePath);
        sync(evidenceRoot);
        if (scope) {
          const prefix = join(collectionEvidenceDirectory(mode), trial.trialId);
          const accountable = hasRunnerEvidence(result);
          requireCondition(!verifiedMode || accountable, 'Missing accountable qualification producer evidence');
          const stagedLinks = join(root, 'controller-evidence');
          const index = accountable ? sealRunnerEvidence({ result, root, prefix, trial,
            linked: verifiedMode && !authority.syntheticQualification && !syntheticFormal ? join(repo, 'deployments') :
              exists(stagedLinks) ? stagedLinks : undefined,
            settledControllerSource: Boolean(verifiedMode && (batchArm || authority.qualificationGrantSha256)),
            postArm: runnerEvidenceQuiescent(result)
              ? await postArmEvidence(scope.postObserve, observation, { fixture: mode === 'fixture', dispatchAt: gate.sample.at, retainFailure: scope.retainPostFailure, retainLateSettlement: scope.retainLatePostSettlement }) : undefined }) : fixtureArtifactIndex(root, prefix, trial);
          artifactIndexId = indexIdentity(index);
          publishOnce(root, 'artifact-index-' + artifactIndexId + '.json', canonical(index));
          if (accountable) sealDisposition = index.disposition;
        }
      } catch (error) {
        const interrupted = append(load(), { type: 'interrupted', trialId: trial.trialId,
          reason: pendingProducer ? 'Producer remains unresolved at the approved finalization boundary'
            : scope ? 'Fixture execution did not reach a verified terminal outcome' : String(error.message ?? error),
          ...(gate && { dispatchGate: gate }),
          ...(pendingProducer && { producerUnresolved: true }),
          ...(pendingProducer && sealDisposition === 'partial' && { sealDisposition, artifactIndexId }) });
        if (scope && admissionRetained && scope.store.resolveHead(rawLedger(), head).head.record.kind === 'admission') {
          scope.acceptHead(retainTransition(scope.store, rawLedger(), head, 'terminal',
            { producer: scope.producer ?? 'fixture', time: now() }).id);
        }
        return interrupted;
      } finally {
        active.delete(key);
      }
      const terminal = append(load(), { type: 'outcome', trialId: trial.trialId, startedAt: start.sequence,
        outcomeRef: join(evidencePath, 'summary.json'), outcome, ...(scope && { artifactIndexId, dispatchGate: gate }),
        ...(sealDisposition && { sealDisposition }), ...(batchArm?.postSha256 && { formalPostSha256: batchArm.postSha256 }) });
      if (scope) scope.acceptHead(retainTransition(scope.store, rawLedger(), head, 'terminal',
        { producer: scope.producer ?? 'fixture', time: now() }).id);
      return terminal;
    },

    closeVerifiedFixture() {
      requireCondition(fixtureProvenance && !verifiedLedger, 'Automatic closure is restricted to the synthetic fixture');
      const head = fixtureProvenance.expectedHead();
      const prior = fixtureProvenance.store.resolveHead(rawLedger(), head);
      requireCondition(prior.unacknowledged === 0, 'Unacknowledged ledger prefix');
      const snapshot = load();
      const { shortfalls, coveredAssignments } = snapshot.state;
      const closed = append(snapshot, { type: 'final_closure', coverage: shortfalls.length ? 'shortfall' : 'complete',
        completedAssignments: rehearsal ? snapshot.state.completedAssignments : coveredAssignments, shortfalls });
      fixtureProvenance.acceptHead(retainTransition(fixtureProvenance.store, rawLedger(), head, 'closure',
        { producer: 'fixture', time: now() }).id);
      return closed;
    },

    reconcile({ authorizedBy, reason, evidenceRef, resetVerified, operationsSettled, aborted }) {
      requireCondition(!verifiedLedger, 'Verified ledger snapshot is read-only');
      requireCondition(!verifiedMode || formalDecision, 'Formal decisions require verified provenance commitments');
      requireCondition(mode !== 'rehearsal' || expectedMode === 'rehearsal', 'Explicit rehearsal execution mode is required');
      const snapshot = load();
      const block = snapshot.state.block;
      requireCondition(block, 'No safety block to reconcile');
      const event = { type: 'reconcile', trialId: block.trial.trialId, authorizedBy, reason, evidenceRef,
        resetVerified, operationsSettled };
      if (block.start) {
        requireCondition(!active.has(join(root, block.trial.trialId)) &&
          block.start.host === hostname() &&
          (block.start.pid === process.pid || !processAlive(block.start.pid)),
        'Starting process may still own this arm');
        const path = join(block.start.evidencePath, 'summary.json');
        if (exists(path)) {
          let outcome;
          try {
            outcome = read(path);
            checkOutcome(outcome, block.trial, block.start.evidencePath);
          } catch (error) {
            requireCondition(aborted === true, 'Unusable summary requires explicit abort: ' + error.message);
            event.unusableSummaryRef = path;
            event.summaryError = error.message;
          }
          if (outcome && !event.summaryError) {
            requireCondition(aborted !== true, 'Existing outcome must be reconciled from its evidence');
            sync(path);
            sync(block.start.evidencePath);
            sync(evidenceRoot);
            event.outcome = outcome;
            event.outcomeRef = path;
          }
        }
        if (!event.outcome) event.aborted = aborted === true;
      }
      return appendDecision(snapshot, event);
    },

    decidePair({ decision, authorizedBy, reason, evidenceRef, invalidTrialId,
      technicalReason, matchingInvalid, adjudicatedValidity }) {
      requireCondition(!verifiedLedger, 'Verified ledger snapshot is read-only');
      requireCondition(!verifiedMode || formalDecision, 'Formal decisions require verified provenance commitments');
      const snapshot = load();
      const { round } = snapshot.state;
      const event = { type: 'pair_decision', decision, attemptId: round?.attemptId, authorizedBy, reason, evidenceRef };
      if (decision === 'replace') Object.assign(event, { invalidTrialId, technicalReason, matchingInvalid,
        ...(adjudicatedValidity !== undefined && { adjudicatedValidity }), rerunOf: round?.arms.map(arm => arm.trialId) });
      return appendDecision(snapshot, event);
    }
  };
  return api;
}

export function inspectCollectionCommand(command, input) {
  if (command === 'plan') return generateCollectionManifest({ seed: input });
  if (command === 'inspect') return openCollection(input).inspect();
  throw new Error('Unknown offline command: ' + command);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const [command, input, ...extra] = process.argv.slice(2);
    requireCondition(input && !extra.length, 'Usage: formal-collection.mjs plan <hex-seed> | inspect <collection-directory>');
    console.log(JSON.stringify(inspectCollectionCommand(command, input), null, 2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
