import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseLedgerRecord, parseRecord } from './provenance-records.mjs';

test('ledger outcomes permit exact writer-produced fractional measurements', () => {
  const measurements = { elapsed_ms: 477.63996299999997, latency_ms: 0.000000123, error_rate_percent: 100 / 3 };
  for (const type of ['outcome', 'reconcile']) {
    const raw = Buffer.from(JSON.stringify({ type, outcome: { controller: { measurements } } }));
    assert.deepEqual({ ...parseLedgerRecord(raw).outcome.controller.measurements }, measurements);
    assert.throws(() => parseRecord(raw, { exact: false }), /Unsupported numeric representation/);
  }
});

test('ledger measurement allowance leaves other fields and event types strict', () => {
  for (const raw of [
    '{"type":"outcome","latency_ms":1.25}',
    '{"type":"outcome","outcome":{"count":1.25}}',
    '{"type":"start","outcome":{"elapsed_ms":1.25}}',
    '{"type":"outcome","outcome":{"elapsed_ms":1.250}}',
    '{"type":"outcome","outcome":{"error_rate_percent":1e999}}',
    '{"type":"outcome","outcome":{"latency_ms":-0}}',
    '{"type":"outcome","outcome":{"latency_ms":1.25,"latency_ms":1.5}}',
    '{"type":"outcome","sequence":9007199254740992}'
  ]) assert.throws(() => parseLedgerRecord(Buffer.from(raw)));
});
