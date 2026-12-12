import React, { useEffect, useRef, useState } from 'react';

const requestTimeout = 8000;
const text = value => typeof value === 'string' && value.trim().length > 0;

async function readMetadata() {
  try {
    const response = await fetch('/', {
      cache: 'no-store',
      signal: AbortSignal.timeout(requestTimeout)
    });
    if (!response.ok) throw new Error('Metadata response unsuccessful');
    const data = await response.json();
    if (!text(data?.message) || !text(data?.version)) throw new Error('Invalid metadata');
    return { name: data.message, version: data.version };
  } catch {
    return { error: 'Application metadata is unavailable.' };
  }
}

function classify(status, data) {
  if (text(data?.version) &&
      (data.request === undefined || (Number.isInteger(data.request) && data.request > 0))) {
    if (status === 200 && data.status === 'ok') return ['success', 'Workload succeeded'];
    if (status === 500 && data.status === 'error' && text(data.message)) return ['error', 'Workload failed'];
    if (status === 503 && data.status === 'error' && data.reason === 'database_unavailable') {
      return ['error', 'Database unavailable'];
    }
  }
  return ['error', 'Unexpected or malformed response'];
}

async function requestWorkload(onInitiated) {
  const started = performance.now();
  const signal = AbortSignal.timeout(requestTimeout);
  let response;
  try {
    const request = fetch('/api/work', { cache: 'no-store', signal });
    onInitiated();
    response = await request;
    const raw = await response.text();
    const duration = performance.now() - started;
    let data;
    try {
      data = JSON.parse(raw);
    } catch {
      // Retain the actual response text for unexpected non-JSON responses.
    }
    const [kind, summary] = classify(response.status, data);
    return {
      kind, summary, duration, httpStatus: response.status,
      outcome: text(data?.status) ? data.status : undefined,
      version: text(data?.version) ? data.version : undefined,
      counter: Number.isInteger(data?.request) && data.request > 0 ? data.request : undefined,
      body: data === undefined ? raw : JSON.stringify(data, null, 2)
    };
  } catch (error) {
    let summary = 'Network request failed';
    if (error?.name === 'TimeoutError' || signal.reason?.name === 'TimeoutError') {
      summary = 'Request timed out';
    } else if (error?.name === 'AbortError' || signal.aborted) {
      summary = 'Request aborted';
    }
    return { kind: 'error', summary, httpStatus: response?.status };
  }
}

function WorkloadResult({ result }) {
  if (!result) return null;

  const details = [
    ['HTTP status', result.httpStatus],
    ['Application outcome', result.outcome],
    ['Browser-observed request duration', result.duration === undefined ? undefined : `${result.duration.toFixed(1)} ms`]
  ];

  return (
    <div className="result">
      <div className="result-heading">
        <h3>Last workload result</h3>
        <p className={`status ${result.kind}`} role="status">{result.summary}</p>
      </div>
      <dl className="response-fields">
        {result.version !== undefined && (
          <div className="version"><dt>Workload version</dt><dd>{result.version}</dd></div>
        )}
        {details.filter(([, value]) => value !== undefined).map(([label, value]) => (
          <div key={label}><dt>{label}</dt><dd>{value}</dd></div>
        ))}
      </dl>
    </div>
  );
}

export function App() {
  const [metadata, setMetadata] = useState(null);
  const [pending, setPending] = useState(false);
  const [browserRequests, setBrowserRequests] = useState(0);
  const [result, setResult] = useState(null);
  const busy = useRef(false);
  const metadataRequest = useRef(0);

  async function refreshMetadata() {
    const request = ++metadataRequest.current;
    const observed = await readMetadata();
    if (request === metadataRequest.current) setMetadata(observed);
  }

  useEffect(() => {
    void refreshMetadata();
    return () => { metadataRequest.current++; };
  }, []);

  async function runWorkload() {
    if (busy.current) return;
    busy.current = true;
    setPending(true);
    setResult(null);
    try {
      const response = await requestWorkload(() => setBrowserRequests(count => count + 1));
      setResult(response);
      await refreshMetadata();
    } finally {
      busy.current = false;
      setPending(false);
    }
  }

  return (
    <main className="shell">
      <header>
        <h1>Workload check</h1>
        <p>Run a database-backed workload to see which application version handles the request.</p>
      </header>

      <section className="card identity" aria-labelledby="identity">
        <h2 id="identity">Application identity</h2>
        <div aria-live="polite">
          {metadata?.name ? (
            <dl className="details">
              <div><dt>Application</dt><dd>{metadata.name}</dd></div>
              <div><dt>Observed metadata version</dt><dd>{metadata.version}</dd></div>
            </dl>
          ) : <p>{metadata?.error ?? 'Loading application metadata…'}</p>}
        </div>
      </section>

      <section className="card" aria-labelledby="workload">
        <div className="action">
          <h2 id="workload">Application workload</h2>
          <button type="button" onClick={runWorkload} disabled={pending}>
            {pending ? 'Running workload…' : 'Run workload'}
          </button>
        </div>
        <WorkloadResult result={result} />
        <dl className="counters" aria-live="polite">
          <div><dt>Browser requests initiated</dt><dd>{browserRequests}</dd></div>
          {result?.counter !== undefined && (
            <div><dt>Application workload counter</dt><dd>{result.counter}</dd></div>
          )}
        </dl>
        <p className="counter-note">
          This page counts workload attempts, even if they never reach the server.
          Each application instance counts all workload requests it handles, including
          deployment validation and recovery monitoring. Its counter can advance between
          clicks, change when routing switches instances and reset when the process restarts.
        </p>
        {result?.body !== undefined && (
          <details open><summary>Response body</summary><pre>{result.body || '(empty)'}</pre></details>
        )}
      </section>
    </main>
  );
}
