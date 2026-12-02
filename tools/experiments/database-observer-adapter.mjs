import { isIP } from 'node:net';
import { ObservationUnresolved, databaseLimits } from './provenance-admission.mjs';
import { parseRecord } from './provenance-records.mjs';

export const databaseTarget = Object.freeze({
  container: '71cf2c588145dc6bdea973f47c404e86f718f2dd5dc2eb7d7ab4f93485eb5c08',
  image: 'sha256:ff87138949ad9a46f32ff23bd6852b52ce024a13dffe9b4087be98292cdd3b4f',
  database: 'workflow_comparison', role: 'workflow_observer', observerOid: 16389, applicationOid: 10
});

const ready = 'D3_OBSERVER_READY';
const rollback = 'D3_OBSERVER_ROLLBACK';
const transcriptLimit = 256 * 1024;
const diagnosticLimit = 4096;
const ns = 1_000_000n;
const clientKillAfterMs = 500;
const libpqConnectSeconds = 2; // libpq's minimum effective nonzero integer timeout.
const maxClientLifetimeMs = databaseLimits.observationMs - databaseLimits.connectionMs - clientKillAfterMs;
const utc = value => typeof value === 'string' &&
  /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value) && Number.isFinite(Date.parse(value));

export const observerSql = String.raw`BEGIN READ ONLY;
SET LOCAL statement_timeout = '1500ms';
WITH db AS (
  SELECT oid, datname FROM pg_catalog.pg_database WHERE datname = current_database()
), own AS (
  SELECT pid, datid, usesysid, backend_start, client_addr, client_port, backend_type, state, xact_start
  FROM pg_catalog.pg_stat_activity WHERE pid = pg_backend_pid()
), clients AS (
  SELECT pid, datid, usesysid, host(client_addr) AS address, client_port,
         backend_start, state, wait_event_type, xact_start IS NOT NULL AS has_transaction
  FROM pg_catalog.pg_stat_activity WHERE backend_type = 'client backend'
    AND pid <> pg_backend_pid() ORDER BY pid LIMIT 257
)
SELECT json_build_object(
  'database', db.datname, 'oid', db.oid, 'serverVersion', current_setting('server_version_num'),
  'postmasterStart', to_char(pg_postmaster_start_time() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
  'serverEncoding', current_setting('server_encoding'), 'maxConnections', current_setting('max_connections'),
  'defaultIsolation', current_setting('default_transaction_isolation'),
  'transactionReadOnly', current_setting('transaction_read_only') = 'on',
  'statementMs', CASE WHEN current_setting('statement_timeout') = '1500ms' THEN 1500 ELSE NULL END,
  'inRecovery', pg_is_in_recovery(), 'reachable', 1, 'sessionRole', session_user, 'effectiveRole', current_user,
  'statisticsPrivilege', pg_has_role(current_user, 'pg_read_all_stats', 'USAGE'),
  'self', (SELECT json_build_object('pid', pid, 'datid', datid, 'usesysid', usesysid,
    'backendStart', to_char(backend_start AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'address', host(client_addr), 'port', client_port, 'backendType', backend_type, 'state', state,
    'hasTransaction', xact_start IS NOT NULL) FROM own WHERE pid = pg_backend_pid()),
  'clients', (SELECT coalesce(json_agg(json_build_object('pid', pid, 'datid', datid, 'usesysid', usesysid,
    'address', address, 'port', client_port, 'state', state, 'waitEventType', wait_event_type,
    'backendStart', to_char(backend_start AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'hasTransaction', has_transaction) ORDER BY pid), '[]'::json) FROM clients),
  'unclassifiedBackends', (SELECT count(*) FROM pg_catalog.pg_stat_activity
    WHERE backend_type IS NULL OR backend_type NOT IN ('client backend','autovacuum launcher',
      'logical replication launcher','checkpointer','background writer','walwriter','archiver')))
FROM db;
ROLLBACK;
\warn D3_OBSERVER_ROLLBACK
`;

function check(condition, message) {
  if (!condition) throw new Error(message);
}

function number(value, max = 0xffffffff) {
  const parsed = typeof value === 'string' && /^(0|[1-9][0-9]{0,9})$/.test(value) ? Number(value) : value;
  return Number.isSafeInteger(parsed) && parsed > 0 && parsed <= max ? parsed : undefined;
}

export function validateExecutionUser(executionUser) {
  check(typeof executionUser === 'string' && /^(0|[1-9][0-9]{0,9}):(0|[1-9][0-9]{0,9})$/.test(executionUser) &&
    executionUser.split(':').every(value => Number(value) < 0xffffffff), 'Unapproved numeric execution identity');
}

export function observerArguments(executionUser, clientLifetimeMs) {
  validateExecutionUser(executionUser);
  check(Number.isSafeInteger(clientLifetimeMs) && clientLifetimeMs > 0 &&
    clientLifetimeMs <= maxClientLifetimeMs, 'Invalid container client lifetime');
  const seconds = Math.floor(clientLifetimeMs / 1000) + '.' +
    String(clientLifetimeMs % 1000).padStart(3, '0') + 's';
  return ['--context', 'default', 'container', 'exec', '-i', '--user', executionUser, databaseTarget.container,
    '/usr/bin/env', '-i', 'PATH=/usr/bin:/bin', 'LANG=C', 'HOME=/nonexistent', 'PGPASSFILE=/dev/null/pgpass',
    'PGCONNECT_TIMEOUT=' + libpqConnectSeconds,
    'PGOPTIONS=-c default_transaction_read_only=on -c statement_timeout=1500 -c transaction_timeout=4000 -c idle_in_transaction_session_timeout=3000',
    '/usr/bin/timeout', '--signal=TERM', '--kill-after=0.500s', seconds,
    '/usr/bin/psql', '-X', '-w', '-At', '-v', 'ON_ERROR_STOP=1', '-h', '/var/run/postgresql',
    '-p', '5432', '-U', databaseTarget.role, '-d', databaseTarget.database,
    '-c', '\\warn ' + ready, '-f', '-'];
}

const tags = new Set(['BEGIN', 'SET', 'ROLLBACK']);
const names = new Set(['database','oid','serverVersion','postmasterStart','serverEncoding','maxConnections',
  'defaultIsolation','transactionReadOnly','statementMs','inRecovery','reachable','sessionRole','effectiveRole',
  'statisticsPrivilege','self','clients','unclassifiedBackends','pid','datid','usesysid','backendStart',
  'address','port','backendType','state','hasTransaction','waitEventType']);
const values = new Set([databaseTarget.database, databaseTarget.role, 'UTF8', 'SQL_ASCII', 'LATIN1',
  'read committed', 'read uncommitted', 'repeatable read', 'serializable', 'client backend', 'idle',
  'active', 'idle in transaction', 'idle in transaction (aborted)', 'disabled', 'fastpath function call',
  'Activity','Client','Extension','IO','IPC','Lock','LWLock','Timeout','BufferPin','InjectionPoint']);

function safe(value, depth = 0) {
  if (depth > 4) return false;
  if (value === null || typeof value === 'boolean' || Number.isSafeInteger(value)) return true;
  if (typeof value === 'string') return values.has(value) || number(value) !== undefined || utc(value) || isIP(value) !== 0;
  if (Array.isArray(value)) return value.length <= 257 && value.every(item => safe(item, depth + 1));
  return value && typeof value === 'object' && Object.entries(value)
    .every(([key, item]) => names.has(key) && safe(item, depth + 1));
}

function projectLine(line) {
  if (tags.has(line)) return line;
  try {
    const value = parseRecord(Buffer.from(line, 'latin1'), { exact: false });
    return value && typeof value === 'object' && !Array.isArray(value) && safe(value) ? value : null;
  } catch {
    return null;
  }
}

function diagnostic(bytes) {
  if (!bytes.length) return 'none';
  const text = bytes.toString();
  if (text.includes('canceling statement due to statement timeout')) return 'statement_timeout';
  if (text.includes('permission denied') || text.includes('authentication failed')) return 'access_failure';
  return 'unclassified_stderr';
}

function exactKeys(value, keys) {
  return value && !Array.isArray(value) && typeof value === 'object' &&
    Object.keys(value).sort().join(',') === keys.split(' ').sort().join(',');
}

function validateObservation(record, runtime, expected) {
  check(exactKeys(record, 'database oid serverVersion postmasterStart serverEncoding maxConnections defaultIsolation transactionReadOnly statementMs inRecovery reachable sessionRole effectiveRole statisticsPrivilege self clients unclassifiedBackends'),
    'Malformed database metadata');
  check(record.database === databaseTarget.database && record.serverVersion === '170011' &&
    record.sessionRole === databaseTarget.role && record.effectiveRole === databaseTarget.role &&
    record.statisticsPrivilege === true && record.statementMs === 1500 &&
    record.transactionReadOnly === true && record.inRecovery === false && record.reachable === 1 &&
    record.unclassifiedBackends === 0 && utc(record.postmasterStart), 'Database or visibility policy differs');
  const { self } = record;
  const oid = number(record.oid);
  check(oid && exactKeys(self, 'pid datid usesysid backendStart address port backendType state hasTransaction') &&
    number(self.pid, 0x7fffffff) && number(self.usesysid) === databaseTarget.observerOid &&
    number(self.datid) === oid && self.address === null && self.port === -1 &&
    self.backendType === 'client backend' && self.state === 'active' && self.hasTransaction === true &&
    utc(self.backendStart), 'Own observer backend is masked or not correctly bound');
  check(Array.isArray(record.clients) && record.clients.length <= 256, 'Database activity overflow');
  const pids = new Set([number(self.pid)]);
  const clients = record.clients.map(row => {
    check(exactKeys(row, 'pid datid usesysid address port state waitEventType backendStart hasTransaction'), 'Malformed activity row');
    const pid = number(row.pid, 0x7fffffff);
    const datid = number(row.datid);
    const usesysid = number(row.usesysid);
    const port = number(row.port, 65535);
    check(pid && !pids.has(pid) && datid === oid && usesysid === databaseTarget.applicationOid &&
      port && typeof row.address === 'string' && isIP(row.address) === 4 &&
      row.state === 'idle' && row.hasTransaction === false && row.waitEventType === 'Client' &&
      utc(row.backendStart), 'Unexpected, masked, active or transactional client');
    pids.add(pid);
    const routes = runtime.clients.filter(item => item.address === row.address);
    check(routes.length === 1, 'Client lacks fresh unambiguous container/network attribution');
    return { ...row, pid, datid, usesysid, port, ...routes[0] };
  });
  // The optional control-system query is outside this approved executable scope.
  const facts = { database: record.database, oid, serverVersion: record.serverVersion,
    postmasterStart: record.postmasterStart, serverEncoding: record.serverEncoding,
    maxConnections: number(record.maxConnections), defaultIsolation: record.defaultIsolation, systemIdentity: null };
  for (const [key, value] of Object.entries(facts)) {
    check(value !== undefined && (key === 'systemIdentity' && expected[key] == null || value === expected[key]),
      'Database identity differs: ' + key);
  }
  return { ...facts, reachable: 1, visibilityComplete: true, rolledBack: true,
    transactionReadOnly: true, inRecovery: false, clients };
}

// The harness supplies only a fixed spawn and independently checked runtime facts.
export function createDatabaseObserver({ executionUser, expected, launch, runtime, retain,
  now = process.hrtime.bigint, schedule = setTimeout, unschedule = clearTimeout }) {
  validateExecutionUser(executionUser);
  check(typeof retain === 'function', 'Evidence sink required');
  let consumed = false;
  return async limits => {
    check(!consumed, 'Observer attempt consumed');
    consumed = true;
    const start = now();
    const hard = start + 5000n * ns;
    const cleanup = hard - BigInt(clientKillAfterMs) * ns;
    const signal = limits.signal;
    const evidence = { start: String(start), projectedStdout: [], controlFrames: [], discardedLines: 0, diagnostic: 'none',
      localCompletion: false, rollbackFrame: false, gracefulInputClosed: false, remoteClientCompletion: false };
    let child;
    let remoteComplete = false;
    let timer;
    let failure;
    let facts;
    let written = false;
    let stopPhase;
    const ensureTime = (limit, message) => check(!signal.aborted && now() >= start && now() <= limit, message);
    const persist = () => {
      if (!written) {
        written = true;
        retain(evidence);
      }
    };
    const snapshot = deadline => new Promise((resolve, reject) => {
      const expired = () => finish(new ObservationUnresolved('Runtime identity observation unresolved at deadline'));
      const wait = schedule(expired, Math.max(0, Number((deadline - now() + ns - 1n) / ns)));
      const finish = (error, result) => {
        unschedule(wait);
        signal.removeEventListener('abort', expired);
        if (error) reject(error);
        else resolve(result);
      };
      signal.addEventListener('abort', expired, { once: true });
      if (signal.aborted) expired();
      else Promise.resolve().then(() => runtime({ signal, deadline })).then(
        result => finish(null, result), error => finish(error));
    });
    try {
      check(Object.entries(databaseLimits).every(([key,value]) => limits[key] === value), 'Observer limits differ');
      ensureTime(cleanup, 'Observation work budget elapsed');
      stopPhase = 'runtime_preflight';
      const before = await snapshot(cleanup);
      ensureTime(cleanup, 'Observation work budget elapsed');
      const connectionStart = now();
      const acceptanceLimit = connectionStart + 1500n * ns;
      const connectionDeadline = acceptanceLimit < cleanup ? acceptanceLimit : cleanup;
      check(connectionStart < connectionDeadline, 'No connection budget remains');
      // timeout's clock begins in the container. Reserve the full permitted
      // launch/readiness delay so an attributable start leaves the TERM/KILL
      // interval inside the host's remaining budget. A lost start has no bound
      // relative to the host clock that we can prove from the CLI result.
      const clientLifetimeMs = Number((cleanup - acceptanceLimit) / ns);
      check(clientLifetimeMs > 0, 'Insufficient budget for container client deadline');
      const argv = observerArguments(executionUser, clientLifetimeMs);
      evidence.connectionStarted = String(connectionStart);
      evidence.containerDeadline = { clientLifetimeMs, killAfterMs: clientKillAfterMs, libpqConnectSeconds };
      stopPhase = 'psql';
      await new Promise((resolve, reject) => {
        let buffer = '';
        let bytes = 0;
        let diagnosticBytes = Buffer.alloc(0);
        let control = '';
        let stderrBytes = 0;
        let readySeen = false;
        let sent = false;
        let ending = false;
        let stopped;
        let settled = false;
        const detach = () => {
          unschedule(timer);
          signal.removeEventListener('abort', abort);
        };
        const finish = error => {
          if (settled) return;
          settled = true;
          detach();
          if (error) reject(error);
          else resolve();
        };
        const arm = (deadline, fn) => {
          unschedule(timer);
          const remaining = deadline - now();
          timer = schedule(fn, Math.max(0, Number((remaining + ns - 1n) / ns)));
        };
        const closeAbnormalInput = () => {
          if (!child || child.stdin.destroyed || child.stdin.writableEnded || evidence.abnormalInputCloseRequested) return;
          evidence.abnormalInputCloseRequested = true;
          try { child.stdin.destroy(); } catch { /* A request is not proof of remote closure. */ }
        };
        const stop = reason => {
          if (stopped || settled) return;
          stopped = reason;
          evidence.failure = reason;
          closeAbnormalInput();
          try { child?.kill('SIGKILL'); } catch { /* Unresolved without positive completion. */ }
          arm(hard, () => finish(new ObservationUnresolved(reason + '; client termination unresolved')));
        };
        const abort = () => stop('Database observation aborted');
        child = launch(argv);
        signal.addEventListener('abort', abort, { once: true });
        arm(connectionDeadline, () => stop('Connection readiness deadline elapsed'));
        if (signal.aborted) abort();
        child.stdin.on('error', () => stop('Observer input failed'));
        child.stdout.on('error', () => stop('Observer output failed'));
        child.stderr.on('error', () => stop('Observer diagnostics failed'));
        child.on('error', () => stop('Observer launch or local process failed'));
        // psql's fixed \warn markers use stderr so connection readiness and
        // graceful EOF do not depend on buffered stdout (which is drained at close).
        child.stderr.on('data', chunk => {
          if (settled || evidence.diagnostic === 'stderr_overflow') return;
          stderrBytes += chunk.length;
          if (!Buffer.isBuffer(chunk) || stderrBytes > diagnosticLimit) {
            evidence.diagnostic = 'stderr_overflow';
            return stop('Diagnostic bound exceeded');
          }
          control += chunk.toString('latin1');
          let newline;
          while ((newline = control.indexOf('\n')) !== -1) {
            const line = control.slice(0, newline);
            control = control.slice(newline + 1);
            if (line === ready && !stopped) {
              const accepted = now();
              if (readySeen || accepted < connectionStart || accepted > connectionDeadline) {
                return stop('Invalid or late connection readiness');
              }
              evidence.controlFrames.push(ready);
              evidence.connectionAccepted = String(accepted);
              evidence.connectionElapsedNs = String(accepted - connectionStart);
              readySeen = true;
              arm(cleanup, () => stop('Observer graceful cleanup reserve exhausted'));
              try {
                child.stdin.write(observerSql, error => {
                  if (error) stop('Observer SQL write failed');
                  else if (!settled) sent = true;
                });
              } catch { stop('Observer SQL write failed'); }
            } else if (line === rollback && !stopped) {
              if (!readySeen || !sent || ending) return stop('Invalid rollback acknowledgement');
              evidence.controlFrames.push(rollback);
              evidence.rollbackFrame = true;
              ending = true;
              try {
                child.stdin.end(() => {
                  if (!settled) evidence.gracefulInputClosed = true;
                });
              } catch { stop('Observer graceful input closure failed'); }
            } else {
              diagnosticBytes = Buffer.concat([diagnosticBytes, Buffer.from(line + '\n', 'latin1')]);
              evidence.diagnostic = diagnostic(diagnosticBytes);
              if (!readySeen) return stop('Unexpected diagnostics before readiness');
            }
          }
        });
        child.stdout.on('data', chunk => {
          if (stopped || settled) return;
          bytes += chunk.length;
          if (!Buffer.isBuffer(chunk) || bytes > transcriptLimit) return stop('Observer output bound exceeded');
          if (!readySeen) return stop('Unexpected SQL output before readiness');
          buffer += chunk.toString('latin1');
          let newline;
          while ((newline = buffer.indexOf('\n')) !== -1) {
            const line = buffer.slice(0, newline);
            buffer = buffer.slice(newline + 1);
            const projected = projectLine(line);
            if (projected === null) evidence.discardedLines++;
            else evidence.projectedStdout.push(projected);
            if (projected === null) return stop('Malformed or unsafe observer output');
            if (evidence.projectedStdout.length > 4) return stop('Unexpected observer output');
          }
        });
        child.on('close', (code, localSignal) => {
          if (settled) return;
          evidence.localCompletion = true;
          evidence.exitStatus = Number.isInteger(code) ? code : null;
          evidence.signaled = localSignal != null;
          if (control && evidence.diagnostic !== 'stderr_overflow') {
            evidence.diagnostic = diagnostic(Buffer.concat([diagnosticBytes, Buffer.from(control, 'latin1')]));
          }
          const complete = !stopped && code === 0 && localSignal == null && readySeen && sent &&
            ending && evidence.gracefulInputClosed && buffer === '' && now() >= start && now() <= cleanup;
          if (!complete) {
            closeAbnormalInput();
            if (code === 124) evidence.containerDeadlineResult = 'timeout_exit_reported';
            else if (code === 137) evidence.containerDeadlineResult = 'kill_or_exit_137_unattributed';
            return finish(new ObservationUnresolved(stopped || (code === 124
              ? 'Container client timeout reported; attributable client completion missing'
              : 'Attributable client completion missing')));
          }
          remoteComplete = true;
          evidence.remoteClientCompletion = true;
          evidence.clientCompleted = String(now());
          finish();
        });
      });
      stopPhase = 'runtime_postflight';
      const after = await snapshot(cleanup);
      ensureTime(cleanup, 'Final runtime continuity exceeded work budget');
      check(JSON.stringify(before) === JSON.stringify(after), 'Database runtime or network attribution epoch changed');
      evidence.runtime = before;
      stopPhase = 'evidence';
      // Persist reviewed projections and diagnostic classification before interpreting the transcript.
      persist();
      const [begin, set, record, rolledBack, ...extra] = evidence.projectedStdout;
      check(begin === 'BEGIN' && set === 'SET' && rolledBack === 'ROLLBACK' &&
        evidence.controlFrames.join(',') === [ready, rollback].join(',') &&
        extra.length === 0 && evidence.discardedLines === 0, 'Incomplete SQL transcript');
      check(evidence.diagnostic === 'none', 'Observer diagnostic requires HOLD: ' + evidence.diagnostic);
      facts = validateObservation(record, before, expected);
      ensureTime(hard, 'Observation evidence validation exceeded total deadline');
    } catch (error) {
      failure = error;
      evidence.holdPhase = stopPhase;
      if (child && !remoteComplete && !(failure instanceof ObservationUnresolved)) {
        failure = new ObservationUnresolved('Observer completion unresolved');
      }
    } finally {
      unschedule(timer);
      try { persist(); } catch { failure ??= new Error('Observer evidence retention failed'); }
    }
    if (failure) throw failure;
    ensureTime(hard, 'Observation evidence retention exceeded total deadline');
    return facts;
  };
}
