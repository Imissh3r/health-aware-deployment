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
    await act(async () => reply(metadata('1.0.0')));
    expect(field('Application')).toBe('Health-aware deployment sample app');
    expect(field('Observed metadata version')).toBe('1.0.0');
    expect(fetchMock).toHaveBeenCalledWith('/', expect.objectContaining({ cache: 'no-store' }));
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
    expect(field('Request number')).toBe('7');
    expect(field('Observed metadata version')).toBe('1.2.0');
    expect(field('Workload version')).toBe('2.0.0');
    expect(field('Browser duration')).toBe('25.8 ms');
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
  });

  it('reports a network failure without inventing response fields', async () => {
    fetchMock.mockResolvedValueOnce(metadata('1.0.0'))
      .mockRejectedValueOnce(new TypeError('fetch failed')).mockResolvedValueOnce(metadata('2.0.0'));
    await render();
    await click();
    expect(status()).toBe('Network request failed');
    expect(field('HTTP status')).toBeUndefined();
    expect(field('Workload version')).toBeUndefined();
    expect(field('Request number')).toBeUndefined();
    expect(field('Observed metadata version')).toBe('2.0.0');
  });

  it('reports a timeout separately from a network failure', async () => {
    fetchMock.mockResolvedValueOnce(metadata('1.0.0'))
      .mockRejectedValueOnce(new DOMException('timeout', 'TimeoutError'))
      .mockResolvedValueOnce(metadata('1.0.0'));
    await render();
    const signal = new AbortController();
    signal.abort();
    vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(signal.signal);
    await click();
    expect(status()).toBe('Request timed out');
    expect(field('HTTP status')).toBeUndefined();
  });

  it.each([
    ['invalid JSON', () => new Response('<html>Proxy response</html>')],
    ['missing version', () => workload({ status: 'ok', request: 7 })],
    ['invalid request number', () => workload({ ...ok, request: '7' })]
  ])('shows a readable malformed response for %s', async (_, response) => {
    fetchMock.mockResolvedValueOnce(metadata('1.0.0'))
      .mockResolvedValueOnce(response()).mockResolvedValueOnce(metadata('1.0.0'));
    await render();
    await click();
    expect(status()).toBe('Unexpected or malformed response');
    expect(field('HTTP status')).toBe('200');
    expect(field('Browser duration')).toMatch(/ms$/);
    expect(container.querySelector('pre').textContent).not.toBe('');
  });

  it('guards against overlapping requests and re-enables the button', async () => {
    let finish;
    fetchMock.mockResolvedValueOnce(metadata('1.0.0'))
      .mockReturnValueOnce(new Promise(resolve => { finish = resolve; }))
      .mockResolvedValueOnce(metadata('1.0.0'));
    await render();
    await act(async () => {
      button().click();
      button().click();
    });
    expect(button().disabled).toBe(true);
    expect(button().textContent).toBe('Running workload…');
    expect(fetchMock.mock.calls.filter(([path]) => path === '/api/work')).toHaveLength(1);
    await act(async () => finish(workload(ok)));
    expect(button().disabled).toBe(false);
  });
});
