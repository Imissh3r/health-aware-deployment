// Before launching this module the operator must authenticate Node and this file
// against separately retained expectations. This module cannot authenticate itself.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants, openSync, closeSync, readFileSync, lstatSync, fstatSync, realpathSync } from 'node:fs';
import { resolve, isAbsolute, join, relative, sep, dirname as dirnameOf } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';

function requireCondition(condition, message) {
  if (!condition) throw new Error(message);
}

// Tests, reports, mutable runtime artifacts and secrets are not executable
// source. Effective runtime configuration requires separate observed identity.
export const executablePaths = Object.freeze([
  '.nvmrc', 'compose.yaml', 'compose.comparison.yaml', 'infra/nginx/conf.d/default.conf',
  ...['.dockerignore', 'Dockerfile', 'db.js', 'package-lock.json', 'package.json', 'server.js']
    .map(file => 'apps/sample-app/' + file),
  ...['driver.js', 'package.json'].map(file => 'tools/driver/' + file),
  ...['conventional-release', 'deployment-state', 'init-nginx-runtime', 'monitor', 'nginx-routing',
    'observe-proxy', 'probe', 'promote', 'rollback', 'validate'].map(file => 'tools/controller/' + file + '.mjs'),
  ...['analyze-workflow-collection.mjs', 'database-observer-adapter.mjs', 'database-observer-qualification.mjs',
    'production-database-observation.mjs', 'formal-authorization.mjs', 'formal-settlement.mjs', 'formal-collection.mjs', 'formal-evidence-contract.json',
    'provenance-admission.mjs', 'provenance-contract.mjs', 'provenance-receipts.mjs', 'provenance-records.mjs',
    'provenance-seal.mjs', 'rehearsal-environment.mjs', 'run-formal-faulty-candidate.mjs',
    'run-formal-healthy-release.mjs', 'run-formal-post-rollout-degradation.mjs',
    'verified-collection-bootstrap.mjs', 'workflow-client-classifier.mjs', 'workflow-evidence-audit.mjs']
    .map(file => 'tools/experiments/' + file)
].sort());

const authority = new WeakMap();
const comparison = '/home/sree_odin/projects/health-aware-workflow-comparison';
const exactKeys = (object, keys) => object && Object.keys(object).sort().join(' ') === keys.split(' ').sort().join(' ');
const scopeId = value => typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(value);

const bootstrapFile = fileURLToPath(import.meta.url);
const bootstrapPath = 'tools/experiments/verified-collection-bootstrap.mjs';
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const isDigest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);

function readPinned(file) {
  requireCondition(realpathSync(file) === file, 'Symlink or ambiguous bootstrap input');
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = fstatSync(fd, { bigint: true });
    requireCondition(before.isFile() && before.nlink === 1n, 'Pinned bootstrap input is not a unique regular file');
    const bytes = readFileSync(fd);
    const same = stat => ['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs', 'nlink'].every(key => stat[key] === before[key]);
    requireCondition(same(fstatSync(fd, { bigint: true })) && same(lstatSync(file, { bigint: true })) &&
      BigInt(bytes.length) === before.size, 'Pinned bootstrap input changed during read');
    return bytes;
  } finally { closeSync(fd); }
}

export function verifiedExecutionScope(context) {
  return authority.get(context);
}

export function verifyExecutableClosure({ root, source, requiredPaths, revision, git, runtime, launch, fixture = false }) {
  requireCondition(process.execArgv.length === 0 &&
    ['NODE_OPTIONS', 'NODE_PATH', 'LD_PRELOAD', 'LD_LIBRARY_PATH', 'GIT_DIR', 'GIT_WORK_TREE',
      'GIT_INDEX_FILE', 'GIT_CONFIG_COUNT', 'GIT_CONFIG_PARAMETERS'].every(key => !process.env[key]),
  'Unsafe launch environment');
  requireCondition(runtime.node === process.version && runtime.execPath === process.execPath &&
    isDigest(runtime.sha256) && sha256(readPinned(process.execPath)) === runtime.sha256 &&
    launch.cwd === process.cwd() && launch.cwd === root && realpathSync(root) === root &&
    isAbsolute(git) && realpathSync(git) === git, 'Runtime or invocation mismatch');
  requireCondition(Array.isArray(requiredPaths) && JSON.stringify([...requiredPaths].sort()) === JSON.stringify(executablePaths) &&
    Object.keys(source).length === requiredPaths.length, 'Invalid executable closure scope');
  const gitRead = args => execFileSync(git, ['--no-optional-locks', '-C', root, ...args],
    { encoding: 'utf8', env: { PATH: '/usr/bin:/bin', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' } }).trim();
  requireCondition(/^[a-f0-9]{40}$/.test(revision) && (fixture ||
    (gitRead(['rev-parse', 'HEAD']) === revision &&
    gitRead(['status', '--porcelain=v1', '--untracked-files=all']) === '')), 'Approved clean revision required');
  for (const path of requiredPaths) {
    requireCondition(typeof path === 'string' && !isAbsolute(path) && !path.includes('\\') &&
      path.split('/').every(part => part && part !== '.' && part !== '..') &&
      Object.hasOwn(source, path) && /^[a-f0-9]{64}$/.test(source[path]), 'Missing or unsafe executable path');
    requireCondition(sha256(readPinned(join(root, path))) === source[path],
      'Executable bytes differ from approved closure');
  }
}


// The separately selected approval file is authenticated by its raw digest
// before decoding. The operator verifies the Node and bootstrap bytes first.
export async function openApprovedCollection({ approvalPath, approvalSha256, bootstrapSha256, candidate, root, substitute, relocatedCandidate, executeQualification = false, syntheticQualification, grantPath, grantSha256, formalPath, formalSha256, formalSchema, syntheticFormal }) {
  requireCondition(isDigest(bootstrapSha256) && sha256(readPinned(bootstrapFile)) === bootstrapSha256 &&
    join(root, bootstrapPath) === bootstrapFile, 'Separately expected bootstrap bytes or location differ');
  const readRoot = relocatedCandidate ?? candidate;
  requireCondition(isAbsolute(approvalPath) && realpathSync(approvalPath) === approvalPath &&
    isAbsolute(candidate) && resolve(candidate) === candidate &&
    isAbsolute(readRoot) && realpathSync(readRoot) === readRoot, 'Unsafe approval or collection root');
  const approvalBytes = readPinned(approvalPath);
  requireCondition(sha256(approvalBytes) === approvalSha256, 'Separately expected approval bytes do not match');
  const decode = bytes => JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  const approval = decode(approvalBytes);
  requireCondition(approval.schema === 'execution-approval/v1' && approval.candidate === candidate &&
    ['formal', 'qualification', 'fixture'].includes(approval.mode) && isDigest(approval.manifestSha256) &&
    isDigest(approval.environmentSha256) && isDigest(approval.expectedHead) &&
    isDigest(approval.approvalId) && typeof approval.collection === 'string' &&
    typeof approval.commitmentRoot === 'string' && Array.isArray(approval.assignments) &&
    approval.assignments.length > 0 && new Set(approval.assignments).size === approval.assignments.length,
  'Unapproved collection scope');
  const insideTemporary = path => {
    const rel = relative(realpathSync(tmpdir()), path);
    return rel && !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep);
  };
  if (substitute) {
    requireCondition(approval.mode === 'fixture' && ['formal', 'qualification'].includes(approval.exerciseMode) &&
      [root, candidate, approvalPath, approval.commitmentRoot].every(insideTemporary),
    'Substitute admission requires an authenticated isolated fixture scope');
  }
  if (approval.mode !== 'fixture' || approval.exerciseMode !== undefined) {
    const exactFields = (record, expected) =>
      record && Object.keys(record).sort().join(',') === expected;
    const execution = approval.execution;
    requireCondition(exactFields(execution, 'git,gitSha256,launch,revision,runtime,source') &&
      exactFields(execution.runtime, 'execPath,node,sha256') && exactFields(execution.launch, 'cwd') &&
      isAbsolute(execution.git) && isDigest(execution.gitSha256) &&
      sha256(readPinned(execution.git)) === execution.gitSha256, 'Unapproved execution tool or launch schema');
  }
  verifyExecutableClosure({ ...approval.execution, requiredPaths: executablePaths, root,
    fixture: approval.mode === 'fixture' });
  const manifest = readPinned(join(readRoot, 'manifest.json'));
  requireCondition(sha256(manifest) === approval.manifestSha256, 'Unapproved manifest bytes');
  const wrapper = decode(manifest);
  requireCondition(wrapper.mode === approval.mode && wrapper.manifest.gitRevision === approval.execution.revision,
    'Unapproved manifest mode or revision');
  const { parseRecord } = await import('./provenance-records.mjs');
  const strict = parseRecord(approvalBytes);
  const fields = ['approvalId', 'assignments', 'candidate', 'collection', 'commitmentRoot', 'environmentSha256',
    'execution', 'expectedHead', 'manifestSha256', 'mode', 'schema'];
  if (strict.mode !== 'fixture' || strict.exerciseMode !== undefined) {
    fields.push('contractSha256', 'configuration', 'reviewers');
    requireCondition(Array.isArray(strict.reviewers) && strict.reviewers.length > 0 &&
      new Set(strict.reviewers).size === strict.reviewers.length &&
      strict.reviewers.every(id => typeof id === 'string' && /^[a-zA-Z0-9._-]{1,128}$/.test(id)),
    'Invalid approved reviewer identities');
    const configuration = strict.configuration;
    const frozen = wrapper.manifest.frozen;
    requireCondition(isDigest(strict.contractSha256) &&
      strict.contractSha256 === approval.execution.source['tools/experiments/formal-evidence-contract.json'] &&
      configuration && Object.keys(configuration).sort().join(',') ===
        'composeConfigSha256,project,proxyUrl,stableConfigSha256' &&
      isDigest(configuration.composeConfigSha256) && isDigest(configuration.stableConfigSha256) &&
      Object.entries(configuration).every(([key, value]) => frozen?.[key] === value),
    'Invalid approval-bound configuration or evidence contract');
  }
  if (relocatedCandidate !== undefined) {
    requireCondition(!substitute && strict.relocation?.collection === readRoot &&
      Object.keys(strict.relocation).join(',') === 'collection', 'Unapproved evidence relocation');
    fields.push('relocation');
  }
  if (strict.exerciseMode !== undefined) {
    requireCondition(strict.mode === 'fixture' && ['formal', 'qualification'].includes(strict.exerciseMode) &&
      ((wrapper.manifest.purpose === 'rehearsal') === (strict.exerciseMode === 'qualification')),
    'Synthetic assignment scope differs');
    fields.push('exerciseMode');
  }
  let qualification;
  let selectedGrant;
  const detachedGrant = grantPath !== undefined || grantSha256 !== undefined;
  if (detachedGrant) {
    requireCondition(executeQualification && strict.qualificationExecution === undefined && scopeId(strict.collection) &&
      isDigest(grantSha256) && grantPath === join(strict.commitmentRoot, strict.collection, 'grant-' + grantSha256 + '.json'),
    'Expected independently selected retained grant path and digest');
    const { parseRecord, readVerified } = await import('./provenance-records.mjs');
    const bytes = readVerified(strict.commitmentRoot, strict.collection + '/grant-' + grantSha256 + '.json');
    requireCondition(sha256(bytes) === grantSha256, 'Retained qualification grant bytes differ');
    selectedGrant = parseRecord(bytes);
  }
  if (selectedGrant || strict.qualificationExecution !== undefined) {
    const { canonical, verifiedPath } = await import('./provenance-records.mjs');
    const { validateObserverBinding } = await import('./production-database-observation.mjs');
    const grant = selectedGrant ?? strict.qualificationExecution;
    const isolated = Boolean(syntheticQualification);
    requireCondition(strict.mode === 'qualification' && !substitute && relocatedCandidate === undefined &&
      exactKeys(grant, 'schema kind operator repository project collection commitmentRoot sourceSha256 manifestSha256 trialId driverRunId e5 pre post' +
        (detachedGrant ? ' approvalId expectedHead scenario arm' : '')) &&
      grant.schema === (detachedGrant ? 'qualification-execution/v2' : 'qualification-execution/v1') &&
      (detachedGrant ? (grant.approvalId === strict.approvalId && grant.expectedHead === strict.expectedHead) :
        (!executeQualification || isolated)) && scopeId(grant.operator) &&
      grant.kind === (isolated ? 'isolated-test' : 'operator') &&
      (isolated ? [root, candidate, approvalPath, strict.commitmentRoot].every(insideTemporary) : root === comparison) &&
      grant.repository === root && grant.collection === candidate && grant.commitmentRoot === strict.commitmentRoot &&
      dirnameOf(candidate) === join(root, 'experiments/results') &&
      grant.project === strict.configuration.project && grant.project === 'health-aware-workflow-comparison' &&
      grant.manifestSha256 === strict.manifestSha256 &&
      grant.sourceSha256 === sha256(canonical(strict.execution.source)), 'Unapproved qualification execution scope');
    verifiedPath(root, 'experiments/results');
    verifiedPath(candidate);
    verifiedPath(strict.commitmentRoot);
    const arms = wrapper.manifest.arms;
    requireCondition(Array.isArray(arms) && arms.some(arm => arm.trialId === grant.trialId && arm.driverRunId === grant.driverRunId &&
      (!detachedGrant || (grant.scenario === arm.scenario && grant.arm === arm.arm))),
      'Qualification assignment differs from manifest');
    const e5 = grant.e5;
    requireCondition(exactKeys(e5, 'schema operator status repository project registeredRoots recordSha256 trialId') &&
      e5.schema === 'e5-no-hold/v1' && e5.status === 'clear' && e5.operator === grant.operator &&
      e5.repository === root && e5.project === grant.project && e5.trialId === grant.trialId &&
      Array.isArray(e5.registeredRoots) && e5.registeredRoots.includes(candidate) &&
      new Set(e5.registeredRoots).size === e5.registeredRoots.length &&
      e5.registeredRoots.every(path => typeof path === 'string' && dirnameOf(path) === join(root, 'experiments/results') &&
        realpathSync(path) === path && lstatSync(path).isDirectory()) &&
      isDigest(e5.recordSha256), 'Missing or inconsistent E5 no-hold evidence');
    requireCondition(scopeId(strict.collection), 'Invalid retained collection identity');
    const e5File = join(strict.commitmentRoot, strict.collection, 'e5-' + e5.recordSha256 + '.json');
    const record = readPinned(e5File);
    const { recordSha256, ...e5Scope } = e5;
    requireCondition(sha256(record) === recordSha256 && record.equals(canonical(e5Scope)),
      'Separately retained E5 evidence differs');
    for (const phase of [grant.pre, grant.post]) {
      validateObserverBinding(phase, [grant.trialId], strict.execution.source);
      requireCondition(phase.trialId === grant.trialId && phase.driverRunId === grant.driverRunId &&
        phase.environmentSha256 === strict.environmentSha256 &&
        phase.runtime.runtimeSha256 === strict.execution.runtime.sha256, 'Qualification observer phase differs');
    }
    requireCondition(grant.pre.session === grant.post.session && grant.pre.epoch === grant.post.epoch &&
      grant.pre.attemptId !== grant.post.attemptId && grant.pre.challenge !== grant.post.challenge &&
      BigInt(grant.post.issued) >= BigInt(grant.pre.expires) &&
      canonical(grant.pre.runtime).equals(canonical(grant.post.runtime)) &&
      canonical(grant.pre.expected).equals(canonical(grant.post.expected)) &&
      grant.pre.executionUser === grant.post.executionUser, 'Qualification observation phases overlap or disagree');
    if (executeQualification) qualification = grant;
    if (!detachedGrant) fields.push('qualificationExecution');
  }
  requireCondition(!executeQualification || qualification, 'Explicit qualification execution authorization required');
  const fixtureKeys = ['run', 'launch', 'runtime', 'now', 'bootIdentity', 'metadata'];
  const synthetic = syntheticQualification && Object.freeze(Object.fromEntries(
    fixtureKeys.map(key => [key, syntheticQualification[key]])));
  requireCondition(!synthetic || (executeQualification && qualification &&
    fixtureKeys.every(key => typeof synthetic[key] === 'function')), 'Unapproved synthetic execution scope');
  if (strict.formalExecution !== undefined) {
    requireCondition(strict.mode === 'formal' && strict.formalExecution === 'bounded-batch/v1',
      'Invalid formal execution policy');
    fields.push('formalExecution');
  }
  if (strict.productionObserver !== undefined) {
    const { validateProductionObserver } = await import('./production-database-observation.mjs');
    validateProductionObserver(strict.productionObserver, { mode: strict.mode, assignments: strict.assignments,
      source: strict.execution.source, relocated: relocatedCandidate !== undefined, substitute });
    requireCondition(strict.productionObserver.environmentSha256 === strict.environmentSha256 &&
      strict.productionObserver.runtime.runtimeSha256 === strict.execution.runtime.sha256,
    'Production observer execution or environment scope differs');
    fields.push('productionObserver');
  }
  requireCondition(Object.keys(strict).sort().join(',') === fields.sort().join(',') &&
    strict.assignments.every(id => typeof id === 'string' && /^[a-zA-Z0-9._-]{1,128}$/.test(id)),
  'Invalid execution approval schema');
  parseRecord(manifest, { exact: false });
  const { openCommitments } = await import('./provenance-receipts.mjs');
  const store = openCommitments({ root: approval.commitmentRoot, repository: root, candidate: readRoot,
    collection: approval.collection, approvalId: approval.approvalId });
  const retained = store.loadApproval();
  requireCondition(retained.mode === approval.mode && retained.manifestSha256 === approval.manifestSha256 &&
    retained.environmentSha256 === approval.environmentSha256 && retained.exerciseMode === approval.exerciseMode &&
    retained.contractSha256 === strict.contractSha256 && retained.formalExecution === strict.formalExecution &&
    JSON.stringify(retained.reviewers) === JSON.stringify(strict.reviewers) &&
    JSON.stringify(retained.qualificationExecution) === JSON.stringify(strict.qualificationExecution) &&
    JSON.stringify(retained.productionObserver) === JSON.stringify(strict.productionObserver) &&
    JSON.stringify(retained.configuration) === JSON.stringify(strict.configuration), 'Retained approval differs from execution scope');
  const { formalSuccessor, formalSuccessor03, formalSuccessor04, successorCollection } = await import('./formal-authorization.mjs');
  const successor = wrapper.manifest.successor;
  if (successor || [formalSuccessor.collection, formalSuccessor03.collection, formalSuccessor04.collection].includes(strict.collection)) {
    const { verifyFormalSuccessor } = await import('./formal-settlement.mjs');
    requireCondition(strict.mode === 'formal' && successor && strict.collection === successorCollection(successor) && candidate === join(root, 'experiments/results', successorCollection(successor)),
      'Incorrect formal successor execution scope');
    verifyFormalSuccessor(successor, root, strict.collection);
  }
  let formal;
  if (formalPath !== undefined || formalSha256 !== undefined) {
    requireCondition(![formalSuccessor03.originalCollection, formalSuccessor04.originalCollection].includes(strict.collection),
      'The second successor revision cannot execute the preceding collection');
    requireCondition(strict.formalExecution === 'bounded-batch/v1', 'Missing immutable formal execution policy');
    const isolated = syntheticFormal && [root, candidate, approvalPath, strict.commitmentRoot].every(insideTemporary) &&
      ['run','launch','runtime','now','bootIdentity','metadata','settle'].every(key=>typeof syntheticFormal[key]==='function');
    requireCondition((syntheticFormal ? isolated : root === comparison) && strict.mode === 'formal' && !substitute && relocatedCandidate === undefined &&
      !executeQualification && !syntheticQualification && scopeId(strict.collection) && isDigest(formalSha256) &&
      formalPath === join(strict.commitmentRoot, strict.collection, 'formal-authority-' + formalSha256 + '.json'),
    'Expected separately selected retained formal authority');
    const bytes = readPinned(formalPath);
    requireCondition(sha256(bytes) === formalSha256, 'Formal authority bytes differ');
    const record = parseRecord(bytes);
    requireCondition(formalSchema === undefined || record.schema === formalSchema, 'Incorrect formal authority entry');
    const { validateFormalBatch, validateFormalDecision, hostBoot } = await import('./formal-authorization.mjs');
    const { validateObserverBinding } = await import('./production-database-observation.mjs');
    const { canonical } = await import('./provenance-records.mjs');
    if (['formal-batch/v1', 'formal-replacement/v1'].includes(record.schema)) {
      const at = syntheticFormal?.now() ?? process.hrtime.bigint();
      validateFormalBatch(record, strict, wrapper.manifest, at, syntheticFormal?.bootIdentity() ?? hostBoot());
      const template = record.observer;
      const observerFields = 'epoch environmentSha256 observerDigest placement runtime executionUser expected';
      requireCondition(strict.productionObserver && template && template.runtime?.bootId === record.boot &&
        template.runtime.runtimeSha256 === strict.execution.runtime.sha256 &&
        template.environmentSha256 === strict.environmentSha256 &&
        exactKeys(template, observerFields) && observerFields.split(' ').every(key =>
          canonical(template[key]).equals(canonical(strict.productionObserver[key]))),
      'Unapproved formal observation template');
      validateObserverBinding({ ...template, schema: 'production-database-observation/v1',
        attemptId: 'template', challenge: 'template', trialId: record.assignments[0],
        driverRunId: record.assignments[0] + '-driver', session: 'template', issued: at.toString(),
        expires: (at + 1n).toString() }, record.assignments, strict.execution.source);
    } else {
      validateFormalDecision(record, strict);
      requireCondition(strict.productionObserver, 'Decision requires an approved runtime identity');
    }
    requireCondition(isDigest(record.settlement), 'Missing exact formal settlement profile');
    const profile = readPinned(join(strict.commitmentRoot, strict.collection, 'settlement-' + record.settlement + '.json'));
    requireCondition(sha256(profile) === record.settlement, 'Formal settlement profile bytes differ');
    const settlement = parseRecord(profile);
    if (successor) {
      const { verifySuccessorSettlementScope } = await import('./formal-settlement.mjs');
      verifySuccessorSettlementScope(settlement, root, successor);
    }
    formal = { record, sha256: formalSha256, profile: settlement, synthetic: syntheticFormal };
  }
  requireCondition(!syntheticFormal || formal, 'Synthetic formal dependencies require the isolated formal authority');
  const freeze = value => {
    if (value && typeof value === 'object') {
      for (const child of Object.values(value)) freeze(child);
      Object.freeze(value);
    }
    return value;
  };
  const context = Object.freeze({});
  authority.set(context, Object.freeze({ root: readRoot, logicalRoot: candidate, mode: approval.mode,
    manifestSha256: approval.manifestSha256, assignments: Object.freeze([...approval.assignments]),
    store, expectedHead: approval.expectedHead, environmentSha256: approval.environmentSha256,
    exerciseMode: approval.exerciseMode, reviewers: Object.freeze(strict.reviewers ?? []), observerDigest: (formal?.record.observer ?? qualification?.pre ?? strict.qualificationExecution?.pre ?? strict.productionObserver)?.observerDigest ??
      approval.execution.source['tools/experiments/rehearsal-environment.mjs'], git: strict.execution.git,
    contractSha256: strict.contractSha256, sourceRevision: approval.execution.revision, source: freeze(strict.execution.source),
    sourceSha256: sha256((await import('./provenance-records.mjs')).canonical(strict.execution.source)),
    formal: freeze(formal), formalExecution: strict.formalExecution, productionObserver: freeze(strict.productionObserver), qualification: freeze(qualification), qualificationGrantSha256: detachedGrant ? grantSha256 : undefined,
    approvalId: strict.approvalId, commitmentRoot: strict.commitmentRoot, collection: strict.collection,
    syntheticQualification: synthetic,
    observerRecordRoot: join(strict.commitmentRoot, strict.collection), substitute }));
  const { openVerifiedCollection } = await import('./formal-collection.mjs');
  const collection = await openVerifiedCollection(readRoot, context);
  if (qualification || formal) collection.inspect();
  return collection;
}

export async function inspectApprovedCollection(input) {
  return (await openApprovedCollection(input)).inspect();
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [approvalPath, approvalSha256, candidate, bootstrapSha256, ...extra] = process.argv.slice(2);
  const executeQualification = extra.length === 3 && extra[0] === '--qualification';
  const executeFormal = extra.length === 3 && extra[0] === '--formal-batch';
  const publishFormalDecision = extra.length === 3 && extra[0] === '--formal-decision';
  const [, path, expected] = extra;
  const executeReplacement = extra.length === 3 && extra[0] === '--formal-replacement';
  const formal = executeFormal || executeReplacement || publishFormalDecision;
  const action = (executeFormal || executeReplacement) ? 'runFormalBatch' : 'publishFormalDecision';
  if (!approvalPath || !approvalSha256 || !candidate || !bootstrapSha256 || (extra.length && !executeQualification && !formal)) {
    throw new Error('Usage: verified-collection-bootstrap.mjs APPROVAL_FILE APPROVAL_SHA256 CANDIDATE BOOTSTRAP_SHA256 [--qualification GRANT_FILE GRANT_SHA256 | --formal-batch AUTHORITY SHA256 | --formal-replacement AUTHORITY SHA256 | --formal-decision AUTHORITY SHA256]');
  }
  // Finish bootstrap module evaluation before loading its coordinator consumer.
  setImmediate(async () => {
    try {
      const collection = await openApprovedCollection({
        approvalPath, approvalSha256, candidate, bootstrapSha256, root: process.cwd(), executeQualification,
        ...(formal ? { formalPath: path, formalSha256: expected, formalSchema: executeReplacement ?
            'formal-replacement/v1' : executeFormal ? 'formal-batch/v1' : 'formal-decision/v1' } :
          executeQualification ? { grantPath: path, grantSha256: expected } : {})
      });
      const result = formal ? await collection[action]() : executeQualification ? await collection.runNext() : collection.inspect();
      console.log(JSON.stringify(result));
    } catch (error) {
      console.error(error.message);
      process.exitCode = 1;
    }
  });
}
