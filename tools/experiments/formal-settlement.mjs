import { readdirSync, readFileSync, realpathSync, statSync, lstatSync, readlinkSync } from 'node:fs';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { identity, digest, insist, isDigest, readVerified } from './provenance-records.mjs';
import { observeRehearsalEnvironment } from './rehearsal-environment.mjs';
import { exactFields, hostBoot } from './formal-authorization.mjs';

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

function verifyHistoricalInventory(inventory, path, prefix = '') {
  for (const item of readdirSync(join(path, prefix), { withFileTypes: true })) {
    const relative = prefix ? prefix + '/' + item.name : item.name;
    if (path === historicalFixtureRoot && relative === historicalLinkEntry) {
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
    if (entry.isDirectory()) rejectActiveLinks(join(path, entry.name));
  }
}

export function verifyFormalRoots(profile, { repository, candidate, commitmentRoot, collection }) {
  insist(exactFields(profile, 'schema roots active historical records absent observerRoots') && profile.schema === 'formal-settlement-profile/v1' &&
    Array.isArray(profile.roots) && profile.historical && profile.records && Array.isArray(profile.absent) && Array.isArray(profile.observerRoots),
  'Unapproved formal settlement profile');
  const registered = verifyRegistrations(profile.roots);
  insist(exactFields(profile.active, 'candidate commitmentRoot backup reports') && profile.active.candidate===candidate &&
    profile.active.commitmentRoot===commitmentRoot && new Set(Object.values(profile.active)).size===4 &&
    Object.values(profile.active).every(path=>registered.has(path)), 'Unregistered formal collection or commitment root');
  for (const path of Object.values(profile.active)) rejectActiveLinks(path);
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
    verifyHistoricalInventory(pending, path);
    insist(Object.keys(pending).length === 0, 'Historical evidence missing');
  }
  const activeObserverRoot = join(commitmentRoot, collection);
  insist(profile.observerRoots.includes(activeObserverRoot), 'Missing active observer inventory');
  for (const path of profile.observerRoots) {
    exactDirectory(path);
    insist(registered.has(path) || registered.has(dirname(path)), 'Unknown observer root');
    insist(!lstatSync(join(path, 'observer-pending.json'), { throwIfNoEntry: false }), 'Unresolved observer work');
  }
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

export async function verifyFormalSettlement(profile, { authorization, repository, expectedHead, subject, command }) {
  const boot = hostBoot();
  verifyFormalRoots(profile, { repository, ...authorization });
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
