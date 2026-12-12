import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from './App.jsx';

const metadata = version => Response.json({
  message: 'Health-aware deployment sample app', version
});
const workload = (body, status = 200) => Response.json(body, { status });
const ok = { status: 'ok', request: 7, version: '2.0.0' };
let root;
let container;
let fetchMock;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const button = () => container.querySelector('button');
const status = () => container.querySelector('[role="status"]')?.textContent;
const field = label => [...container.querySelectorAll('dt')]
  .find(node => node.textContent === label)?.nextElementSibling.textContent;
const durationLabel = 'Browser-observed request duration';

function expectCounters(initiated, returned) {
  expect(field('Browser requests initiated')).toBe(String(initiated));
  expect(fetchMock.mock.calls.filter(([path]) => path === '/api/work')).toHaveLength(initiated);
  expect(field('Application workload counter')).toBe(returned?.toString());
}

async function render() {
  await act(async () => root.render(<App />));
}
async function click() {
  await act(async () => button().click());
}

describe('workload interface', () => {
  it('loads and displays application metadata', async () => {
    let reply;
    fetchMock.mockReturnValueOnce(new Promise(resolve => { reply = resolve; }));
    await render();
    expect(container.textContent).toContain('Loading application metadata');
    expectCounters(0);
    expect(container.textContent).toContain('deployment validation and recovery monitoring');
    await act(async () => reply(metadata('1.0.0')));
    expect(field('Application')).toBe('Health-aware deployment sample app');
    expect(field('Observed metadata version')).toBe('1.0.0');
    expect(fetchMock).toHaveBeenCalledWith('/', expect.objectContaining({ cache: 'no-store' }));
    expectCounters(0);
  });

  it('shows successful response details, separate versions, and measured duration', async () => {
    let clock = 20;
    const response = workload(ok);
    const readBody = response.text.bind(response);
    vi.spyOn(response, 'text').mockImplementation(async () => {
      const body = await readBody();
      clock = 45.75;
      return body;
    });
    fetchMock.mockResolvedValueOnce(metadata('1.0.0'))
      .mockResolvedValueOnce(response).mockResolvedValueOnce(metadata('1.2.0'));
    await render();
    vi.spyOn(performance, 'now').mockImplementation(() => clock);
    await click();
    expect(status()).toBe('Workload succeeded');
    expect(field('HTTP status')).toBe('200');
    expect(field('Application outcome')).toBe('ok');
    expectCounters(1, 7);
    expect(field('Observed metadata version')).toBe('1.2.0');
    expect(field('Workload version')).toBe('2.0.0');
    expect(field(durationLabel)).toBe('25.8 ms');
    expect(JSON.parse(container.querySelector('pre').textContent)).toEqual(ok);
    expect(fetchMock.mock.calls.map(([path]) => path)).toEqual(['/', '/api/work', '/']);
    expect(fetchMock.mock.calls[1][1].cache).toBe('no-store');
  });

  it.each([
    [500, { status: 'error', message: 'Simulated failure' }, 'Workload failed'],
    [503, { status: 'error', reason: 'database_unavailable' }, 'Database unavailable']
  ])('renders structured HTTP %s', async (code, payload, summary) => {
    fetchMock.mockResolvedValueOnce(metadata('1.0.0'))
      .mockResolvedValueOnce(workload({ ...payload, request: 8, version: '2.0.0' }, code))
      .mockResolvedValueOnce(metadata('1.0.0'));
    await render();
    await click();
    expect(status()).toBe(summary);
    expect(field('HTTP status')).toBe(String(code));
    expect(field('Application outcome')).toBe('error');
    expect(field('Workload version')).toBe('2.0.0');
    expectCounters(1, 8);
    expect(field(durationLabel)).toMatch(/ms$/);
  });

  it.each([
    [new TypeError('fetch failed'), 'Network request failed'],
    [new DOMException('Aborted', 'AbortError'), 'Request aborted']
  ])('counts a rejected fetch without inventing response fields (%s)', async (error, summary) => {
    fetchMock.mockResolvedValueOnce(metadata('1.0.0'))
      .mockRejectedValueOnce(error).mockResolvedValueOnce(metadata('2.0.0'));
    await render();
    await click();
    expect(status()).toBe(summary);
    expect(field('HTTP status')).toBeUndefined();
    expect(field('Workload version')).toBeUndefined();
    expectCounters(1);
    expect(field(durationLabel)).toBeUndefined();
    expect(field('Observed metadata version')).toBe('2.0.0');
  });

  it('reports a timeout separately from a network failure', async () => {
    fetchMock.mockResolvedValueOnce(metadata('1.0.0'))
      .mockRejectedValueOnce(new DOMException('timeout', 'TimeoutError'))
      .mockResolvedValueOnce(metadata('1.0.0'));
    await render();
    const signal = new AbortController();
    signal.abort(new DOMException('timeout', 'TimeoutError'));
    vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(signal.signal);
    await click();
    expect(status()).toBe('Request timed out');
    expect(field('HTTP status')).toBeUndefined();
    expectCounters(1);
    expect(button().disabled).toBe(false);
  });

  it('counts an abort while reading the body and keeps only the received status', async () => {
    const response = workload(ok);
    vi.spyOn(response, 'text').mockRejectedValue(new DOMException('Aborted', 'AbortError'));
    fetchMock.mockResolvedValueOnce(metadata('1.0.0'))
      .mockResolvedValueOnce(response).mockResolvedValueOnce(metadata('2.0.0'));
    await render();
    await click();
    expect(status()).toBe('Request aborted');
    expectCounters(1);
    expect(field('HTTP status')).toBe('200');
    expect(field('Workload version')).toBeUndefined();
    expect(field(durationLabel)).toBeUndefined();
    expect(container.querySelector('pre')).toBeNull();
    expect(button().disabled).toBe(false);
  });

  it.each([
    ['invalid JSON', () => new Response('<html>Proxy response</html>')],
    ['missing version', () => workload({ status: 'ok', request: 7 }), 7],
    ['blank version', () => workload({ ...ok, version: ' ' }), 7],
    ['non-numeric counter', () => workload({ ...ok, request: '7' }), undefined, ok.version],
    ['non-positive counter', () => workload({ ...ok, request: 0 }), undefined, ok.version]
  ])('shows a readable malformed response for %s', async (_, response, counter, version) => {
    fetchMock.mockResolvedValueOnce(metadata('1.0.0'))
      .mockResolvedValueOnce(response()).mockResolvedValueOnce(metadata('1.0.0'));
    await render();
    await click();
    expect(status()).toBe('Unexpected or malformed response');
    expect(field('HTTP status')).toBe('200');
    expect(field(durationLabel)).toMatch(/ms$/);
    expectCounters(1, counter);
    expect(field('Workload version')).toBe(version);
    expect(container.querySelector('pre').textContent).not.toBe('');
  });

  it('omits a missing optional counter even if metadata refresh fails', async () => {
    fetchMock.mockResolvedValueOnce(metadata('1.0.0'))
      .mockResolvedValueOnce(workload({ status: 'ok', version: '2.0.0' }))
      .mockRejectedValueOnce(new TypeError('metadata failed'));
    await render();
    await click();
    expect(status()).toBe('Workload succeeded');
    expect(field('Workload version')).toBe('2.0.0');
    expect(container.textContent).toContain('Application metadata is unavailable');
    expectCounters(1);
  });

  it('blocks overlapping submissions through the metadata refresh', async () => {
    let finish;
    let refresh;
    fetchMock.mockResolvedValueOnce(metadata('1.0.0'))
      .mockReturnValueOnce(new Promise(resolve => { finish = resolve; }))
      .mockReturnValueOnce(new Promise(resolve => { refresh = resolve; }));
    await render();
    await act(async () => {
      button().click();
      button().click();
    });
    expect(button().disabled).toBe(true);
    expect(button().textContent).toBe('Running workload…');
    expectCounters(1);
    await act(async () => finish(workload(ok)));
    expect(button().disabled).toBe(true);
    await click();
    expectCounters(1, 7);
    await act(async () => refresh(metadata('1.0.0')));
    expectCounters(1, 7);
    expect(button().disabled).toBe(false);
  });

  it('keeps the page count independent across routing changes and resets it on remount', async () => {
    fetchMock.mockResolvedValueOnce(metadata('1.0.0'));
    await render();
    const replies = [
      ['1.0.0', 41, '2.0.0'],
      ['2.0.0', 7, '1.0.0'],
      ['1.0.0', 53, '1.0.0']
    ];
    for (const [index, [version, request, observed]] of replies.entries()) {
      fetchMock.mockResolvedValueOnce(workload({ status: 'ok', request, version }))
        .mockResolvedValueOnce(metadata(observed));
      await click();
      expectCounters(index + 1, request);
      expect(field('Workload version')).toBe(version);
      expect(field('Observed metadata version')).toBe(observed);
    }
    expect(fetchMock.mock.calls.map(([path]) => path)).toEqual([
      '/', '/api/work', '/', '/api/work', '/', '/api/work', '/'
    ]);

    act(() => root.unmount());
    root = createRoot(container);
    fetchMock.mockClear().mockResolvedValueOnce(metadata('1.0.0'));
    await render();
    expectCounters(0);
    expect(field('Workload version')).toBeUndefined();
  });

  it('clears a previous result while a new workload is pending and after failure', async () => {
    let reject;
    fetchMock.mockResolvedValueOnce(metadata('1.0.0'))
      .mockResolvedValueOnce(workload(ok)).mockResolvedValueOnce(metadata('2.0.0'))
      .mockReturnValueOnce(new Promise((_, fail) => { reject = fail; }))
      .mockResolvedValueOnce(metadata('1.0.0'));
    await render();
    await click();
    expectCounters(1, 7);
    await click();
    expectCounters(2);
    expect(field('Workload version')).toBeUndefined();
    expect(container.querySelector('pre')).toBeNull();
    await act(async () => reject(new TypeError('fetch failed')));
    expect(status()).toBe('Network request failed');
    expectCounters(2);
    expect(field('Workload version')).toBeUndefined();
  });
});
