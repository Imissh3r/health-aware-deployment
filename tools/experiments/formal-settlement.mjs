import { readdirSync, readFileSync, realpathSync, statSync, lstatSync, readlinkSync, openSync, closeSync, fstatSync, constants } from 'node:fs';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { identity, digest, insist, isDigest, parseRecord, readVerified } from './provenance-records.mjs';
import { openCommitments } from './provenance-receipts.mjs';
import { observeRehearsalEnvironment } from './rehearsal-environment.mjs';
import { exactFields, hostBoot, formalSuccessor, formalSuccessor03, formalSuccessor04, suffixSuccessor } from './formal-authorization.mjs';

function exactDirectory(path) {
  insist(isAbsolute(path) && realpathSync(path) === path && statSync(path).isDirectory(), 'Unverified registered root');
}

function verifyRegistrations(roots) {
  const paths = new Set();
  for (const root of roots) {
    insist(exactFields(root, 'path device inode uid gid mode') && !paths.has(root.path), 'Conflicting root registration');
    exactDirectory(root.path);
    const s = statSync(root.path);
    insist(s.dev === root.device && s.ino === root.inode && s.uid === root.uid && s.gid === root.gid &&
      (s.mode & 0o777).toString(8).padStart(4, '0') === root.mode, 'Registered root identity changed');
    paths.add(root.path);
  }
  return paths;
}

const historicalFixtureRoot = '/home/sree_odin/projects/health-aware-workflow-comparison/experiments/results/.d4-disposable-01';
const historicalLinkEntry = 'unsafe/symlink';

export function matchesHistoricalFixtureLink(root, entry, isLink, linkText, expected) {
  return root === historicalFixtureRoot && entry === historicalLinkEntry && isLink &&
    linkText === 'original' && exactFields(expected, 'symlink') && expected.symlink === 'original';
}

const historicalHardLinks = ['unsafe/original', 'unsafe/hard-alias'];
const historicalHardLinkDigest = 'f76710213dd93587e5817101c85142ce16c20273586e1661397b134bf292327d';

export function matchesHistoricalFixtureFile(root, entry, stat, expected) {
  return root === historicalFixtureRoot && historicalHardLinks.includes(entry) &&
    stat.isFile() && stat.dev === 2096n && stat.ino === 426589n && stat.nlink === 2n &&
    expected === historicalHardLinkDigest;
}

function verifyHistoricalHardLinks(root, inventory) {
  exactDirectory(join(root, 'unsafe'));
  const paths = historicalHardLinks.map(entry => join(root, entry));
  const before = paths.map(path => lstatSync(path, { bigint: true }));
  insist(before.every((stat, index) => matchesHistoricalFixtureFile(root, historicalHardLinks[index],
    stat, inventory[historicalHardLinks[index]])), 'Approved historical hard links differ');
  const same = (a, b) => ['dev', 'ino', 'mode', 'nlink', 'size', 'mtimeNs', 'ctimeNs']
    .every(key => a[key] === b[key]);
  const fd = openSync(paths[0], constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    insist(before.every(stat => same(stat, fstatSync(fd, { bigint: true }))),
      'Historical hard-link identity changed before read');
    const bytes = readFileSync(fd);
    exactDirectory(join(root, 'unsafe'));
    insist(digest(bytes) === historicalHardLinkDigest && same(before[0], fstatSync(fd, { bigint: true })) &&
      paths.every((path, index) => same(before[index], lstatSync(path, { bigint: true }))),
    'Historical hard-link content or identity changed during read');
  } finally {
    closeSync(fd);
  }
}

function verifyHistoricalInventory(inventory, path, prefix = '') {
  for (const item of readdirSync(join(path, prefix), { withFileTypes: true })) {
    const relative = prefix ? prefix + '/' + item.name : item.name;
    if (path === historicalFixtureRoot && historicalHardLinks.includes(relative)) {
      insist(matchesHistoricalFixtureFile(path, relative, lstatSync(join(path, relative), { bigint: true }),
        inventory[relative]), 'Approved historical hard-link entry differs');
      delete inventory[relative];
    } else if (path === historicalFixtureRoot && relative === historicalLinkEntry) {
      const link = join(path, relative);
      exactDirectory(dirname(link));
      const isLink = lstatSync(link).isSymbolicLink();
      insist(matchesHistoricalFixtureLink(path, relative, isLink, isLink ? readlinkSync(link) : null,
        inventory[relative]), 'Approved historical symlink differs');
      delete inventory[relative];
    } else if (item.isDirectory()) {
      insist(Object.hasOwn(inventory, relative) && inventory[relative] === null, 'Unexpected historical directory');
      delete inventory[relative];
      verifyHistoricalInventory(inventory, path, relative);
    } else {
      insist(item.isFile() && isDigest(inventory[relative]) &&
        digest(readVerified(path, relative)) === inventory[relative], 'Historical evidence bytes or inventory differ');
      delete inventory[relative];
    }
  }
}

function rejectActiveLinks(path) {
  for (const entry of readdirSync(path, { withFileTypes: true })) {
    insist(!entry.isSymbolicLink(), 'Symbolic link in active formal evidence');
    const child = join(path, entry.name);
    if (entry.isDirectory()) rejectActiveLinks(child);
    if (entry.isFile()) insist(lstatSync(child).nlink === 1, 'Aliased file in active formal evidence');
  }
}

export function validateFormalSuccessorDisposition(disposition) {
  const original = formalSuccessor;
  insist(exactFields(disposition, 'schema status originalCollection originalRevision originalManifestSha256 originalHead originalHeadSha256 successorCollection plannedPairs originalStarts provenanceShortfalls pairedCredit originalExecutionProhibited retainsFailedReset retainsPartialSeal retainsHistoricalHold settlementEvidenceSha256') &&
    disposition.schema === 'formal-successor-disposition/v1' && disposition.status === 'permanently_discontinued' &&
    ['originalCollection','originalRevision','originalManifestSha256','originalHead','originalHeadSha256']
      .every(key => disposition[key] === original[key]) &&
    disposition.successorCollection === original.collection && disposition.plannedPairs === 24 &&
    disposition.originalStarts === 2 && disposition.provenanceShortfalls === 1 && disposition.pairedCredit === 0 &&
    ['originalExecutionProhibited','retainsFailedReset','retainsPartialSeal','retainsHistoricalHold']
      .every(key => disposition[key] === true) && isDigest(disposition.settlementEvidenceSha256),
  'Unapproved original formal collection disposition');
}

// Exact historical exception for collection 02. The pending file must remain
// byte-identical and is never eligible as an active observer claim.
export function validateSecondSuccessorDisposition(disposition, support) {
  const prior = formalSuccessor03;
  insist(exactFields(disposition, 'schema status originalCollection originalRevision originalManifestSha256 originalHead originalHeadSha256 successorCollection plannedPairs originalStarts historicalStarts authenticatedPairs provenanceShortfalls transferredOutcomes originalExecutionProhibited retainsPartialSeal retainsHistoricalHold settlementEvidenceSha256') &&
    disposition.schema === 'formal-successor-disposition/v2' && disposition.status === 'permanently_discontinued' &&
    ['originalCollection','originalRevision','originalManifestSha256','originalHead','originalHeadSha256']
      .every(key => disposition[key] === prior[key]) && disposition.successorCollection === prior.collection &&
    disposition.plannedPairs === 24 && disposition.originalStarts === 14 && disposition.historicalStarts === 16 &&
    disposition.authenticatedPairs === 6 && disposition.provenanceShortfalls === 2 && disposition.transferredOutcomes === 0 &&
    disposition.originalExecutionProhibited === true && disposition.retainsPartialSeal === true &&
    disposition.retainsHistoricalHold === true && isDigest(disposition.settlementEvidenceSha256),
  'Unapproved second formal succession');
  insist(exactFields(support, 'schema stoppedHead claimSha256 bindingSha256 transcriptSha256 terminalSha256 partialIndexId epoch diagnosticAcceptanceSha256 passiveEvidenceSha256 observerState currentOperations independentBackendTermination') &&
    support.schema === 'formal-02-observer-disposition-support/v1' && support.stoppedHead === prior.originalHead &&
    ['claimSha256','bindingSha256','transcriptSha256','terminalSha256','partialIndexId','epoch']
      .every(key => support[key] === prior[key]) &&
    isDigest(support.diagnosticAcceptanceSha256) && isDigest(support.passiveEvidenceSha256) &&
    support.observerState === 'historical_claim_preserved_current_backend_clear' &&
    support.currentOperations === 'settled' && support.independentBackendTermination === 'not_assessed',
  'Unapproved exact observer HOLD disposition');
}

const secondEvidence = dirname(formalSuccessor.dispositionPath);
const secondObserverRoot = join(secondEvidence, formalSuccessor03.originalCollection + '-commitments', formalSuccessor03.originalCollection);
const secondCandidate = repository => join(repository, 'experiments/results', formalSuccessor03.originalCollection);

function verifySecondSuccessor(scope, repository, collection) {
  const prior = formalSuccessor03;
  insist(scope.collection === prior.collection && collection === prior.collection, 'Incorrect second successor scope');
  const bytes = readVerified(secondEvidence, prior.disposition);
  insist(digest(bytes) === scope.dispositionSha256, 'Second successor disposition differs');
  const disposition = parseRecord(bytes), supportBytes = readVerified(secondEvidence, prior.support);
  insist(digest(supportBytes) === disposition.settlementEvidenceSha256, 'Second successor settlement evidence differs');
  const support = parseRecord(supportBytes);
  validateSecondSuccessorDisposition(disposition, support);
  const accepted = readVerified(secondEvidence, 'gate-f-formal-02-observer-diagnostic-acceptance.json');
  const passive = readVerified(secondEvidence, 'gate-f-formal-02-observer-passive-evidence.json');
  insist(digest(accepted) === support.diagnosticAcceptanceSha256 && digest(passive) === support.passiveEvidenceSha256,
    'Current observer settlement review evidence differs');
  const diagnostic = parseRecord(accepted);
  insist(diagnostic.schema === 'formal-02-observer-diagnostic-acceptance/v1' && diagnostic.status === 'accepted' &&
    diagnostic.head === prior.originalHead && diagnostic.claimSha256 === prior.claimSha256 &&
    diagnostic.unclassifiedBackends === 0 && diagnostic.readOnly === true &&
    diagnostic.rollbackAcknowledged === true && diagnostic.clientCompletionAttributable === true &&
    diagnostic.independentBackendTermination === 'not_assessed',
    'Current observer diagnostic acceptance is insufficient');
  insist(digest(readVerified(secondEvidence, basename(formalSuccessor.dispositionPath))) === prior.originalDispositionSha256 &&
    digest(readVerified(secondEvidence, basename(formalSuccessor.settlementEvidencePath))) === prior.originalSupportSha256,
  'Prior permanent disposition evidence differs');
  insist(digest(readVerified(secondCandidate(repository), 'manifest.json')) === prior.originalManifestSha256 &&
    digest(readVerified(secondCandidate(repository), 'ledger/000042.json')) === prior.terminalSha256 &&
    digest(readVerified(secondObserverRoot, 'commitments/000000000029.json')) === prior.originalHeadSha256,
  'Stopped formal checkpoint changed');
  const claim = readVerified(secondObserverRoot, 'observer-pending.json');
  const binding = readVerified(secondObserverRoot, 'formal-post-' + prior.bindingSha256 + '.json');
  const index = parseRecord(readVerified(secondCandidate(repository), 'artifact-index-' + prior.partialIndexId + '.json'));
  insist(digest(claim) === prior.claimSha256 &&
    digest(readVerified(secondObserverRoot, 'observer-attempt-' + prior.attemptId + '.json')) === prior.claimSha256 &&
    digest(binding) === prior.bindingSha256 && parseRecord(binding).attemptId === prior.attemptId &&
    parseRecord(claim).attempt === identity('production-observer-binding', parseRecord(binding)) &&
    digest(readVerified(secondObserverRoot, 'observer-transcript-' + prior.attemptId + '.json')) === prior.transcriptSha256 &&
    identity('artifact-index', index) === prior.partialIndexId && index.disposition === 'partial' &&
    index.producers.post_arm_observer === 'uncertain', 'Historical observer or partial seal differs');
}

export function validateUnusedGenesisDisposition(record) {
  const prior = formalSuccessor04;
  insist(exactFields(record, 'schema status collection successorCollection freezeSha256 manifestSha256 approvalSha256 genesis genesisSha256 custodySha256 restorationSha256 previousBoot currentBoot starts grants dispatchIntents outcomes currentClaims authenticatedPairs plannedStudyPairs historicalStarts historicalAuthenticatedPairs provenanceShortfalls transferredOutcomes dispatchProhibited lostNamespaces') &&
    record.schema === 'formal-unused-genesis-disposition/v1' && record.status === 'permanently_discontinued_unused_genesis' &&
    record.collection === prior.originalCollection && record.successorCollection === prior.collection &&
    ['freezeSha256','manifestSha256','approvalSha256','genesis','genesisSha256','custodySha256'].every(key => record[key] === prior[key]) &&
    isDigest(record.restorationSha256) && record.previousBoot === 'ec9ec8f1-6517-49ee-8e32-62c2a9112c7e' &&
    record.currentBoot === '32e43222-5442-45b3-b0b3-7e61285a5f8c' && record.dispatchProhibited === true &&
    ['starts','grants','dispatchIntents','outcomes','currentClaims','authenticatedPairs','transferredOutcomes'].every(key => record[key] === 0) &&
    record.plannedStudyPairs === 24 && record.historicalStarts === 16 && record.historicalAuthenticatedPairs === 6 &&
    record.provenanceShortfalls === 2 && JSON.stringify(record.lostNamespaces) === JSON.stringify([
      '/tmp/workflow-comparison-formal-02-reports','/tmp/workflow-comparison-formal-03-reports','/tmp/gate-f-formal-03-observer-timing-01']),
  'Unapproved unused-genesis disposition');
}

const restartCustody = join(secondEvidence, 'gate-f-03-postrestart-historical-custody');
const original03Candidate = repository => join(repository,'experiments/results',formalSuccessor04.originalCollection);
const original03Root = join(secondEvidence,formalSuccessor04.originalCollection + '-commitments');
const original03Observer = join(original03Root,formalSuccessor04.originalCollection);

function verifyRestartSuccessor(scope, repository, collection) {
  const prior = formalSuccessor04;
  insist(scope.collection === prior.collection && collection === prior.collection, 'Incorrect restart successor scope');
  verifySecondSuccessor({collection:formalSuccessor03.collection,dispositionSha256:prior.disposition02Sha256},
    repository,formalSuccessor03.collection);
  const bytes=readVerified(secondEvidence,prior.disposition);
  insist(digest(bytes)===scope.dispositionSha256, 'Unused-genesis disposition bytes differ');
  const record=parseRecord(bytes);
  validateUnusedGenesisDisposition(record);
  insist(digest(readVerified(secondEvidence,'gate-f-formal-03-freeze.json'))===prior.freezeSha256 &&
    digest(readVerified(secondEvidence,prior.restoration))===record.restorationSha256, 'Historical freeze or restoration evidence differs');
  const restoration=parseRecord(readVerified(secondEvidence,prior.restoration),{exact:false});
  insist(restoration.boot===record.currentBoot,'Restoration boot evidence differs');
  const custody=readVerified(restartCustody,'historical-relocation-inventory.json');
  insist(digest(custody)===prior.custodySha256,'Historical relocation record differs');
  for(const entry of JSON.parse(custody).payloads) {
    insist(dirname(entry.recoveredPath)===restartCustody &&
      digest(readVerified(restartCustody,basename(entry.recoveredPath)))===entry.sha256,'Recovered historical payload differs');
  }
  const candidate=original03Candidate(repository);
  const approval=readVerified(original03Observer,'approval.json');
  insist(digest(readVerified(candidate,'manifest.json'))===prior.manifestSha256 && digest(approval)===prior.approvalSha256 &&
    readdirSync(candidate).sort().join(',')==='ledger,manifest.json' && readdirSync(join(candidate,'ledger')).length===0 &&
    readdirSync(original03Observer).sort().join(',')==='approval.json,commitments',
  'Discontinued collection 03 is no longer an unused genesis');
  const store=openCommitments({root:original03Root,repository,candidate,collection:prior.originalCollection,
    approvalId:identity('approval',parseRecord(approval))});
  const reopened=store.resolveHead([],prior.genesis);
  insist(reopened.chain.length===1 && reopened.unacknowledged===0 && digest(reopened.head.bytes)===prior.genesisSha256,
    'Unused genesis commitment differs');
}

export function verifyFormalSuccessor(scope, repository, collection) {
  if (scope.collection === formalSuccessor04.collection) return verifyRestartSuccessor(scope, repository, collection);
  if (scope.collection === formalSuccessor03.collection) return verifySecondSuccessor(scope, repository, collection);
  insist(collection === formalSuccessor.collection, 'Incorrect formal successor collection');
  const path = formalSuccessor.dispositionPath;
  const bytes = readVerified(dirname(path), basename(path));
  insist(digest(bytes) === scope.dispositionSha256, 'Formal successor disposition bytes differ');
  const disposition = parseRecord(bytes);
  validateFormalSuccessorDisposition(disposition);
  const support = formalSuccessor.settlementEvidencePath;
  insist(digest(readVerified(dirname(support), basename(support))) === disposition.settlementEvidenceSha256,
    'Formal successor disposition support bytes differ');
  const original = join(repository, 'experiments/results', formalSuccessor.originalCollection);
  insist(digest(readVerified(original, 'manifest.json')) === formalSuccessor.originalManifestSha256,
    'Original frozen formal manifest bytes differ');
}

export function verifySuccessorSettlementScope(profile, repository, scope) {
  if (scope.collection === formalSuccessor04.collection) {
    const prior=formalSuccessor04;
    verifySuccessorSettlementScope(profile,repository,{collection:formalSuccessor03.collection,dispositionSha256:prior.disposition02Sha256});
    insist(profile.records[join(secondEvidence,prior.disposition)]===scope.dispositionSha256 &&
      profile.records[join(restartCustody,'historical-relocation-inventory.json')]===prior.custodySha256 &&
      [original03Candidate(repository),original03Root,join(secondEvidence,prior.originalCollection+'-backup'),restartCustody]
        .every(path=>Object.hasOwn(profile.historical,path)&&profile.roots.some(item=>item.path===path)) &&
      profile.observerRoots.includes(original03Observer) &&
      ['/tmp/workflow-comparison-formal-02-reports','/tmp/workflow-comparison-formal-03-reports','/tmp/gate-f-formal-03-observer-timing-01']
        .every(path=>profile.absent.includes(path)), 'Restart succession lacks exact historical custody anchors');
    return;
  }
  if (scope.collection === formalSuccessor03.collection) {
    const prior = formalSuccessor03;
    const previous = formalSuccessor.originalCollection;
    const fullPriorRoots = [secondCandidate(repository), dirname(secondObserverRoot),
      join(secondEvidence, prior.originalCollection + '-backup'),
      join(repository, 'experiments/results', previous), join(secondEvidence, previous + '-commitments'),
      join(secondEvidence, previous + '-backup')];
    insist(profile.records[join(secondEvidence, prior.disposition)] === scope.dispositionSha256 &&
      profile.records[formalSuccessor.dispositionPath] === prior.originalDispositionSha256 &&
      profile.records[formalSuccessor.settlementEvidencePath] === prior.originalSupportSha256 &&
      profile.records[join(secondObserverRoot, 'commitments/000000000029.json')] === prior.originalHeadSha256 &&
      profile.historical[dirname(secondObserverRoot)]?.[prior.originalCollection + '/observer-pending.json'] === prior.claimSha256 &&
      fullPriorRoots.every(path => Object.hasOwn(profile.historical, path) && profile.roots.some(item => item.path === path)) &&
      [secondObserverRoot, join(secondEvidence, previous + '-commitments', previous)].every(path => profile.observerRoots.includes(path)) &&
      ['/tmp/workflow-comparison-formal-01-reports', '/tmp/workflow-comparison-formal-02-reports'].every(path =>
        (Object.hasOwn(profile.historical, path) && profile.roots.some(item => item.path === path)) || profile.absent.includes(path)),
    'Second succession lacks exact historical anchors');
    return;
  }
  const original = formalSuccessor.originalCollection;
  const evidence = dirname(formalSuccessor.dispositionPath);
  const candidate = join(repository, 'experiments/results', original);
  const commitmentRoot = join(evidence, original + '-commitments');
  const observerRoot = join(commitmentRoot, original);
  const terminal = join(observerRoot, 'commitments/000000000005.json');
  insist(profile.records[formalSuccessor.dispositionPath] === scope.dispositionSha256 &&
    profile.records[terminal] === formalSuccessor.originalHeadSha256 &&
    [candidate, commitmentRoot, join(evidence, original + '-backup')].every(path =>
      Object.hasOwn(profile.historical, path) && profile.roots.some(root => root.path === path)) &&
    (profile.roots.some(root => root.path === '/tmp/workflow-comparison-formal-01-reports') ||
      profile.absent.includes('/tmp/workflow-comparison-formal-01-reports')) &&
    profile.observerRoots.includes(observerRoot),
  'Formal successor settlement lacks exact preserved history, observer scope or disposition');
}

function verifyProfile(profile, { repository, candidate, commitmentRoot, collection, successor }, pendingRegistration) {
  insist(exactFields(profile, 'schema roots active historical records absent observerRoots') && profile.schema === 'formal-settlement-profile/v1' &&
    Array.isArray(profile.roots) && profile.historical && profile.records && Array.isArray(profile.absent) && Array.isArray(profile.observerRoots),
  'Unapproved formal settlement profile');
  if (successor) {
    verifySuccessorSettlementScope(profile, repository, successor);
    verifyFormalSuccessor(successor, repository, collection);
  }
  const registered = verifyRegistrations(profile.roots);
  insist(exactFields(profile.active, 'candidate commitmentRoot backup reports') && profile.active.candidate === candidate &&
    profile.active.commitmentRoot === commitmentRoot && new Set(Object.values(profile.active)).size === 4,
  'Unregistered formal collection or commitment root');
  for (const path of Object.values(profile.active)) {
    if (pendingRegistration) {
      insist(isAbsolute(path) && !registered.has(path) && !lstatSync(path, { throwIfNoEntry: false }),
        'Formal root already present before registration');
      exactDirectory(dirname(path));
    } else {
      insist(registered.has(path), 'Unregistered formal collection or commitment root');
      rejectActiveLinks(path);
    }
  }
  for(const p of profile.absent) {
    insist(isAbsolute(p) && realpathSync(dirname(p))===dirname(p) &&
      !registered.has(p) && !lstatSync(p,{throwIfNoEntry:false}), 'Historical absent path changed');
  }
  for(const [p,h] of Object.entries(profile.records)) {
    insist(isAbsolute(p) && isDigest(h) && digest(readVerified(dirname(p),basename(p)))===h,
      'Historical disposition or archival anchor differs');
  }
  const parent = join(repository, 'experiments/results');
  const possible = [...registered].filter(path => dirname(path) === parent).sort();
  const actual = readdirSync(parent).map(name => join(parent, name)).sort();
  insist(possible.length === actual.length && possible.every((path, i) => path === actual[i]), 'Unknown comparison evidence root');
  for (const path of possible) {
    if (path !== candidate) insist(Object.hasOwn(profile.historical, path), 'Historical collection lacks an approved inventory');
  }
  for (const [path, expected] of Object.entries(profile.historical)) {
    insist(registered.has(path) && path !== candidate && path !== commitmentRoot && expected &&
      typeof expected === 'object' && !Array.isArray(expected), 'Historical inventory scope differs');
    const pending = { ...expected };
    if (path === historicalFixtureRoot) verifyHistoricalHardLinks(path, pending);
    verifyHistoricalInventory(pending, path);
    insist(Object.keys(pending).length === 0, 'Historical evidence missing');
  }
  const activeObserverRoot = join(commitmentRoot, collection);
  insist(profile.observerRoots.includes(activeObserverRoot), 'Missing active observer inventory');
  for (const path of profile.observerRoots) {
    if (pendingRegistration && path === activeObserverRoot) continue;
    exactDirectory(path);
    insist(registered.has(path) || registered.has(dirname(path)), 'Unknown observer root');
    if (suffixSuccessor(successor) && path === secondObserverRoot) continue;
    insist(!lstatSync(join(path, 'observer-pending.json'), { throwIfNoEntry: false }), 'Unresolved observer work');
  }
}

export function verifyFormalRoots(profile, scope) {
  verifyProfile(profile, scope, false);
}

export function verifyHistoricalFormalRoots(profile, scope) {
  verifyProfile(profile, scope, true);
}

export function noOperationalHolder(repository) {
  const s = statSync(join(repository, 'deployments/routing.lock'), { bigint: true });
  // Linux major()/minor() decoding of dev_t, as in the accepted settlement check.
  const major = ((s.dev >> 8n) & 0xfffn) | ((s.dev >> 32n) & ~0xfffn);
  const minor = (s.dev & 0xffn) | ((s.dev >> 12n) & ~0xffn);
  for (const line of readFileSync('/proc/locks', 'utf8').split('\n')) {
    for (const field of line.split(/\s+/)) {
      if (!/^[0-9a-f]+:[0-9a-f]+:[0-9]+$/i.test(field)) continue;
      const [a, b, inode] = field.split(':');
      insist(BigInt('0x' + a) !== major || BigInt('0x' + b) !== minor || BigInt(inode) !== s.ino,
        'Comparison routing lock is held');
    }
  }
  const watched = new Set(['driver.js', 'promote.mjs', 'rollback.mjs', 'monitor.mjs', 'conventional-release.mjs',
    'run-formal-healthy-release.mjs', 'run-formal-faulty-candidate.mjs', 'run-formal-post-rollout-degradation.mjs',
    'verified-collection-bootstrap.mjs', 'baseline.mjs']);
  for (const pid of readdirSync('/proc').filter(s => /^[0-9]+$/.test(s) && Number(s) !== process.pid)) {
    try {
      if (readFileSync('/proc/' + pid + '/comm', 'utf8').trim() !== 'node') continue;
      const args = readFileSync('/proc/' + pid + '/cmdline', 'utf8').split('\0');
      if (!args.some(arg => watched.has(basename(arg)))) continue;
      insist(realpathSync('/proc/' + pid + '/cwd') !== repository, 'Another comparison process is active');
    } catch (error) {
      if (error.code !== 'ENOENT' && error.code !== 'ESRCH') throw error;
    }
  }
}

export async function verifyFormalSettlement(profile, { authorization, repository, expectedHead, subject, command, successor }) {
  const boot = hostBoot();
  verifyFormalRoots(profile, { repository, ...authorization, successor });
  noOperationalHolder(repository);
  const metadata = await observeRehearsalEnvironment({ command, provenance: true });
  insist(identity('approved-environment', metadata.facts) === authorization.environmentSha256 && boot === hostBoot(),
    'Live environment differs from approved formal scope');
  const response = await fetch(metadata.facts.proxyUrl, { signal: AbortSignal.timeout(1500), redirect: 'manual' });
  insist(response.status === 200 && (await response.json()).version === '1.0.0', 'Stable public routing is unconfirmed');
  const scope = { cwd: repository, env: process.env };
  const check = (args) => command('docker', ['container', 'exec', metadata.facts.services.candidate.containerId, ...args], scope);
  await check(['sh', '-eu', '-c', 'test "$WORKLOAD_FAULT_FILE" = /tmp/health-aware-workload-fault && test ! -e "$WORKLOAD_FAULT_FILE"']);
  const ready = JSON.parse(await check(['node', '-e',
    'const r=await fetch("http://127.0.0.1:3000/ready",{signal:AbortSignal.timeout(1500),redirect:"manual"});if(r.status!==200)process.exit(1);console.log(JSON.stringify(await r.json()));']));
  insist(ready.status === 'ready', 'Candidate readiness is unconfirmed');
  noOperationalHolder(repository);
  insist(boot === hostBoot(), 'Host boot changed during settlement');
  return { schema: 'formal-settlement/v1', status: 'clear', collection: authorization.collection,
    candidate: authorization.candidate, commitmentRoot: authorization.commitmentRoot, approvalId: authorization.approvalId,
    environmentSha256: authorization.environmentSha256, expectedHead, subject, boot,
    historicalVerified: true, rootsVerified: true, ownershipClear: true, observerClear: true, workSettled: true };
}
