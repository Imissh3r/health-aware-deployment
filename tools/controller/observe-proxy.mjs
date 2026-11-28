const proxyUrl = process.env.DEPLOYMENT_PROXY_URL ?? 'http://127.0.0.1:8080/api/work';

export async function observeProxy(timeoutMs, { url = proxyUrl, versionStatuses = [200], diagnostics = false,
  request = fetch } = {}) {
  const signal = AbortSignal.timeout(timeoutMs);
  const start = diagnostics ? process.hrtime.bigint() : null;
  let status = null;
  const result = (version, errorCategory = null) => ({
    http_status: status, version, ...(diagnostics && { error_category: errorCategory,
      elapsed_ns: String(process.hrtime.bigint() - start) })
  });
  try {
    const response = await request(url, {
      signal, redirect: 'manual', headers: { Connection: 'close' }
    });
    status = response.status;
    if (versionStatuses.includes(status)) {
      const body = await response.json();
      return result(body?.version ?? null);
    }
    await response.body?.cancel();
    return result(null);
  } catch (error) {
    if (diagnostics) return result(null, signal.aborted || error.name === 'TimeoutError' ? 'timeout'
      : error instanceof SyntaxError ? 'invalid_json' : status === null ? 'request_failed' : 'body_read_failed');
    return { http_status: status, version: null, error: error.message };
  }
}
