import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync, readFileSync, readSync, realpathSync, writeFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createDatabaseObserver, databaseTarget, validateExecutionUser } from './database-observer-adapter.mjs';
import { ObservationUnresolved, observeDatabase } from './provenance-admission.mjs';
import { parseRecord } from './provenance-records.mjs';

// A separately reviewed D3.3 source, approval and launch are required.
const LIVE_QUALIFICATION_ENABLED = false;
const docker = '/usr/bin/docker';
const repository = '/home/sree_odin/projects/health-aware-workflow-comparison';
const project = 'health-aware-workflow-comparison';
const network = project + '_default';
const dockerDigest = '4965a5e468369284e157b20ef9d9da2c7c1cd772d41d56ed822fb48d3898f382';
const environment = Object.freeze({ HOME: '/home/sree_odin', PATH: '/usr/bin:/bin', LANG: 'C' });
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const hex = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const approvedRoles = Object.freeze({
  db: [databaseTarget.container, databaseTarget.image],
  app: ['d2fe2b9ba7dff782e5f6136f1021d0f25859cff28174e0dfada3bf6d09f14164',
    'sha256:57d1a4526e7ef87c96539cc462e479389595bce38abee1e470f296c7cfa68972'],
  candidate: ['5d6157418a8a50780fb08470879c1cff0035f54dbe01071b824e25f4e097bb0b',
    'sha256:6a7cf0f270d658cddbb3c7caf520c5194be3b600fd8a094cd5e6f345d9cecfad']
});
const format = ['.Id', '.Image', '(index .Config.Labels "com.docker.compose.project")',
  '(index .Config.Labels "com.docker.compose.service")', '.State.Running', '.State.StartedAt',
  '.RestartCount', '.HostConfig.NetworkMode', '(len .NetworkSettings.Networks)',
  '(index .NetworkSettings.Networks "health-aware-workflow-comparison_default").NetworkID',
  '(index .NetworkSettings.Networks "health-aware-workflow-comparison_default").IPAddress',
  '(index .NetworkSettings.Networks "health-aware-workflow-comparison_default").EndpointID']
  .map(field => '{{json ' + field + '}}').concat('{{if .State.Health}}{{json .State.Health.Status}}{{else}}null{{end}}').join('\t');
const keys = (value, expected) => value && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).sort().join(',') === expected.split(' ').sort().join(',');

function check(condition, message) {
  if (!condition) throw new Error(message);
}

function load(path, digest, max) {
  check(isAbsolute(path) && realpathSync(path) === path && hex(digest), 'Unbound input path or digest');
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = fstatSync(fd, { bigint: true });
    check(before.isFile() && before.size <= BigInt(max), 'Input exceeds verified file bounds');
    const buffer = Buffer.alloc(Number(before.size) + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const count = readSync(fd, buffer, offset, buffer.length - offset, null);
      if (!count) break;
      offset += count;
    }
    const bytes = buffer.subarray(0, offset);
    const after = fstatSync(fd, { bigint: true });
    const linked = lstatSync(path, { bigint: true });
    const same = current => ['dev','ino','mtimeNs','ctimeNs','size'].every(key => before[key] === current[key]);
    check(bytes.length === Number(before.size) && same(after) && same(linked) && hash(bytes) === digest,
      'Approved input bytes differ');
    return bytes;
  } finally {
    closeSync(fd);
  }
}

function verifyApproval(path, digest) {
  const approval = parseRecord(load(path, digest, 16384), { exact: false });
  check(keys(approval, 'schema source executionUser expected bootId networkId socketInode socketDevice runtimeSha256 evidenceDirectory') &&
    approval.schema === 'd3.3-database-qualification/v1', 'Invalid qualification approval');
  validateExecutionUser(approval.executionUser);
  check(hex(approval.networkId) && hex(approval.runtimeSha256) &&
    typeof approval.bootId === 'string' && /^[a-f0-9-]{36}$/.test(approval.bootId) &&
    Number.isSafeInteger(approval.socketInode) && approval.socketInode > 0 &&
    Number.isSafeInteger(approval.socketDevice) && approval.socketDevice >= 0 &&
    keys(approval.expected, 'database oid serverVersion postmasterStart systemIdentity serverEncoding maxConnections defaultIsolation') &&
    approval.expected.database === databaseTarget.database && approval.expected.systemIdentity === null,
  'Unapproved database or runtime identity');
  const sources = ['database-observer-qualification.mjs','database-observer-adapter.mjs','provenance-admission.mjs','provenance-records.mjs'];
  check(keys(approval.source, sources.join(' ')), 'Exact qualification source inventory required');
  for (const file of sources) {
    load(fileURLToPath(new URL(file, import.meta.url)), approval.source[file], 256 * 1024);
  }
  load(process.execPath, approval.runtimeSha256, 256 * 1024 * 1024);
  check(isAbsolute(approval.evidenceDirectory) && approval.evidenceDirectory !== '/tmp' &&
    approval.evidenceDirectory.startsWith('/tmp/') && realpathSync(approval.evidenceDirectory) === approval.evidenceDirectory,
  'Evidence directory must be a separately approved private external directory');
  const info = lstatSync(approval.evidenceDirectory);
  check(info.isDirectory() && info.uid === process.getuid() && (info.mode & 0o777) === 0o700,
    'Evidence directory must be operator-owned and private');
  return approval;
}

function retainOnce(directory, name, data) {
  const path = join(directory, name);
  const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    writeFileSync(fd, JSON.stringify(data, null, 2) + '\n');
    fsyncSync(fd);
  } finally { closeSync(fd); }
  const parent = openSync(dirname(path), constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try { fsyncSync(parent); } finally { closeSync(parent); }
}

function localIdentity(approval) {
  const boot = readFileSync('/proc/sys/kernel/random/boot_id', 'ascii').trim();
  check(boot === approval.bootId, 'Host boot identity changed');
  for (const path of ['/run/docker.sock','/var/run/docker.sock']) {
    check(realpathSync(path) === '/run/docker.sock', 'Docker socket endpoint changed');
    const status = lstatSync('/run/docker.sock');
    check(status.isSocket() && status.ino === approval.socketInode && status.dev === approval.socketDevice &&
      status.uid === 0 && status.gid === 989 && (status.mode & 0o777) === 0o660, 'Docker socket identity changed');
  }
  return boot;
}

function dockerMetadata(args, { signal, deadline }) {
  const remainder = (deadline - process.hrtime.bigint()) / 1000000n;
  check(remainder > 0n && !signal.aborted, 'Runtime metadata deadline elapsed');
  return new Promise((resolve, reject) => {
    execFile(docker, ['--context','default', ...args], {
      cwd: repository, env: environment, timeout: Number(remainder), signal, killSignal: 'SIGKILL', maxBuffer: 32768
    }, (error, stdout, stderr) => {
      if (error || stderr || signal.aborted || process.hrtime.bigint() > deadline) {
        reject(new ObservationUnresolved('Runtime metadata completion, diagnostics or deadline unconfirmed'));
      } else resolve(stdout);
    });
  });
}

function selectContainer(line, networkId) {
  const fields = line.split('\t').map(value => JSON.parse(value));
  check(fields.length === 13, 'Malformed runtime projection');
  const [id,image,projectLabel,role,running,started,restarts,networkMode,networkCount,attachedId,address,endpointId,health] = fields;
  const expected = Object.hasOwn(approvedRoles, role) ? approvedRoles[role] : null;
  check(expected && id === expected[0] && image === expected[1] && projectLabel === project && networkMode === network &&
    typeof running === 'boolean' && Number.isFinite(Date.parse(started)) &&
    Number.isSafeInteger(restarts) && restarts >= 0, 'Runtime container registration differs');
  check(health === null || ['healthy','unhealthy','starting'].includes(health), 'Unexpected health state');
  check(networkCount === 1 && attachedId === networkId, 'Runtime network is not the approved bridge');
  check(running ? isIP(address) === 4 && hex(endpointId) : address === '' && endpointId === '',
    'Untrusted network address or endpoint for the observed lifecycle');
  if (role === 'db') check(running && health === 'healthy', 'Registered database is not healthy');
  return { id,image,role,running,started,restarts,health,address,endpointId,networkId };
}

function createRuntime(approval) {
  let endpointChecked = false;
  return async limits => {
    const boot = localIdentity(approval);
    load(docker, dockerDigest, 256 * 1024 * 1024);
    if (!endpointChecked) {
      const endpoint = await dockerMetadata(['context','inspect','default','--format','{{(index .Endpoints "docker").Host}}'], limits);
      check(endpoint === 'unix:///var/run/docker.sock\n', 'Unapproved Docker endpoint');
      endpointChecked = true;
    }
    localIdentity(approval);
    const bridge = await dockerMetadata(['network','inspect','--format',
      '{{json .Id}}\t{{json .Name}}\t{{json .Driver}}\t{{json .Scope}}\t{{json (index .Labels "com.docker.compose.project")}}\t{{json .Containers}}',
      approval.networkId], limits);
    const projection = bridge.trimEnd().split('\t').map(value => JSON.parse(value));
    check(projection.length === 6 &&
      JSON.stringify(projection.slice(0,5)) === JSON.stringify([approval.networkId,network,'bridge','local',project]),
      'Registered Docker bridge identity differs');
    localIdentity(approval);
    const roster = await dockerMetadata(['inspect','--type','container','--format',format,
      ...Object.values(approvedRoles).map(([id]) => id)], limits);
    const containers = roster.trimEnd().split('\n').map(line => selectContainer(line, approval.networkId))
      .sort((a,b) => a.role.localeCompare(b.role));
    check(containers.map(item => item.role).join(',') === 'app,candidate,db', 'Runtime role roster is ambiguous');
    const membership = projection[5];
    check(membership && typeof membership === 'object' && !Array.isArray(membership), 'Bridge endpoint roster unavailable');
    for (const item of containers) {
      const attached = membership[item.id];
      if (item.running) {
        check(attached?.EndpointID === item.endpointId && typeof attached.IPv4Address === 'string' &&
          attached.IPv4Address.split('/')[0] === item.address, 'Bridge cannot corroborate container endpoint');
      } else check(!attached, 'Stopped container unexpectedly owns a bridge endpoint');
    }
    const addresses = containers.filter(item => item.running).map(item => item.address);
    check(new Set(addresses).size === addresses.length, 'Runtime network addresses are ambiguous');
    localIdentity(approval);
    const clients = containers.filter(item => item.running && item.role !== 'db')
      .map(item => ({ role: item.role, address: item.address, containerId: item.id, networkId: item.networkId }));
    return { boot, containers, clients };
  };
}

// The bootstrap retains this context privately. Qualification approvals never
// enter its authority map and cannot obtain the production launch dependency.
export async function verifiedObserverTransport(context, phase = 'pre') {
  const { verifiedExecutionScope } = await import('./verified-collection-bootstrap.mjs');
  const scope = verifiedExecutionScope(context);
  check(['pre', 'post'].includes(phase) && !scope?.substitute && !scope?.syntheticQualification &&
    ((scope?.mode === 'formal' && (scope.formal?.record.observer || (phase === 'pre' && scope.productionObserver))) ||
      (scope?.mode === 'qualification' && scope.qualification?.[phase])),
    'Verified production observer scope required');
  const approval = (scope.qualification?.[phase] ?? scope.formal?.record.observer ?? scope.productionObserver).runtime;
  const guard = () => {
    check(!Object.keys(process.env).some(key => /^(DOCKER_|PG|GIT_|LD_|NODE_)/.test(key) ||
      ['BASH_ENV','ENV'].includes(key)), 'Unapproved observer execution environment');
    localIdentity(approval);
    load(docker, dockerDigest, 256 * 1024 * 1024);
  };
  return {
    runtime: limits => { guard(); return createRuntime(approval)(limits); },
    command: (file, args, { cwd, env, signal, deadline }) => {
      guard();
      check([repository, repository + '/'].includes(cwd) && ['git', 'docker', 'flock'].includes(file), 'Unapproved environment verifier command');
      const path = { git: scope.git, docker, flock: '/usr/bin/flock' }[file];
      const argv = file === 'docker' ? ['--context', 'default', ...args] : args;
      const childEnvironment = { ...environment, COMPOSE_FILE: env.COMPOSE_FILE,
        COMPOSE_PROJECT_NAME: env.COMPOSE_PROJECT_NAME, DEPLOYMENT_PROXY_URL: env.DEPLOYMENT_PROXY_URL };
      const remaining = deadline === undefined ? 15_000 : Number((deadline - process.hrtime.bigint()) / 1_000_000n);
      check(!signal?.aborted && remaining > 0, 'Environment verifier deadline elapsed');
      return new Promise((resolve, reject) => {
        execFile(path, argv, { cwd, env: childEnvironment, signal, timeout: Math.min(15_000, remaining),
          killSignal: 'SIGKILL', maxBuffer: 4 * 1024 * 1024 }, (error, stdout, stderr) => {
          if (error || stderr) reject(new ObservationUnresolved('Environment verifier completion or diagnostics unconfirmed'));
          else resolve(stdout);
        });
      });
    },
    launch: argv => {
      guard();
      return spawn(docker, argv, { cwd: repository, env: environment, stdio: ['pipe','pipe','pipe'] });
    }
  };
}

async function qualify({ expected, executionUser, launch, runtime, retain, now, schedule, unschedule }) {
  const approvedClients = new Set();
  const adapter = createDatabaseObserver({ executionUser, expected, launch, runtime, retain, now, schedule, unschedule });
  const boundAdapter = async limits => {
    const result = await adapter(limits);
    for (const row of result.clients) approvedClients.add(row);
    return result;
  };
  return observeDatabase(boundAdapter, { expected, now, allowedClient: row => approvedClients.has(row) });
}

// This API can drive injected fixtures. It has no built-in path to Docker.
export function qualifySynthetic(dependencies) {
  check(typeof dependencies?.launch === 'function' && typeof dependencies.runtime === 'function' &&
    typeof dependencies.now === 'function', 'Synthetic dependencies must be explicitly supplied');
  return qualify(dependencies);
}

export async function runLiveQualification(args) {
  check(LIVE_QUALIFICATION_ENABLED, 'D3.3 qualification execution is disabled pending separate authorization');
  check(args.length === 2 && process.cwd() === repository && process.execArgv.every(flag => ['--no-warnings'].includes(flag)) &&
    !Object.keys(process.env).some(key => /^(DOCKER_|COMPOSE_|PG|GIT_|LD_|NODE_)/.test(key) || ['BASH_ENV','ENV'].includes(key)),
  'Unapproved qualification invocation or environment');
  const approval = verifyApproval(...args);
  retainOnce(approval.evidenceDirectory, 'attempt.json', { schema: approval.schema, approvalSha256: args[1] });
  const runtime = createRuntime(approval);
  let evidence;
  const retain = value => {
    evidence = value;
    retainOnce(approval.evidenceDirectory, 'observer-transcript.json', value);
  };
  try {
    const summary = await qualify({ expected: approval.expected, executionUser: approval.executionUser,
      launch: argv => {
        localIdentity(approval);
        return spawn(docker, argv, { cwd: repository, env: environment, stdio: ['pipe','pipe','pipe'] });
      }, runtime, retain, now: process.hrtime.bigint });
    retainOnce(approval.evidenceDirectory, 'result.json', {
      status: 'observation_candidate', summary,
      crossRoleRowsObserved: evidence.projectedStdout.find(value => value?.clients)?.clients.length ?? 0,
      independentBackendTermination: 'not assessed'
    });
    const finished = process.hrtime.bigint();
    check(finished <= BigInt(evidence.start) + 5_000_000_000n,
      'Qualification evidence finalization exceeded whole-observation deadline');
    return summary;
  } catch (error) {
    retainOnce(approval.evidenceDirectory, 'hold.json', {
      status: 'HOLD', phase: evidence?.holdPhase ?? null,
      terminationUnresolved: error instanceof ObservationUnresolved
    });
    throw error;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    await runLiveQualification(process.argv.slice(2));
    process.stdout.write('Observation complete; review private evidence.\n');
  } catch (error) {
    process.stderr.write(error instanceof ObservationUnresolved ? 'HOLD: unresolved observation\n' : 'HOLD: qualification rejected\n');
    process.exitCode = 2;
  }
}
