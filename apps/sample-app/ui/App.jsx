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

async function requestWorkload() {
  const started = performance.now();
  const signal = AbortSignal.timeout(requestTimeout);
  let response;
  try {
    response = await fetch('/api/work', { cache: 'no-store', signal });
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
      number: Number.isInteger(data?.request) && data.request > 0 ? data.request : undefined,
      body: data === undefined ? raw : JSON.stringify(data, null, 2)
    };
  } catch {
    return {
      kind: 'error',
      summary: signal.aborted ? 'Request timed out' : 'Network request failed',
      httpStatus: response?.status
    };
  }
}

function WorkloadResult({ result }) {
  if (!result) return null;

  const details = [
    ['HTTP status', result.httpStatus],
    ['Application outcome', result.outcome],
    ['Request number', result.number],
    ['Workload version', result.version],
    ['Browser duration', result.duration === undefined ? undefined : `${result.duration.toFixed(1)} ms`]
  ];

  return (
    <div className="result">
      <h3>Last workload response</h3>
      <p className={`status ${result.kind}`} role="status">{result.summary}</p>
      <dl className="details">
        {details.filter(([, value]) => value !== undefined).map(([label, value]) => (
          <div key={label}><dt>{label}</dt><dd>{value}</dd></div>
        ))}
      </dl>
      {result.body !== undefined && (
        <details open><summary>Response body</summary><pre>{result.body || '(empty)'}</pre></details>
      )}
    </div>
  );
}

export function App() {
  const [metadata, setMetadata] = useState(null);
  const [pending, setPending] = useState(false);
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
    try {
      setResult(await requestWorkload());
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
        <p>Send one request through the current application route and inspect its response.</p>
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
          <div>
            <h2 id="workload">Application workload</h2>
            <p>Runs a database-backed operation and reports the version that handled it.</p>
          </div>
          <button type="button" onClick={runWorkload} disabled={pending}>
            {pending ? 'Running workload…' : 'Run workload'}
          </button>
        </div>
        <WorkloadResult result={result} />
      </section>
    </main>
  );
}
