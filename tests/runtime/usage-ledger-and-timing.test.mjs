// Slice 4A A2: usage key normalization (camel + snake) and bounded tool-only timing.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { normalizeJobUsage } from '../../src/usage-ledger.mjs';
import { readJobEventTimeline } from '../../src/job-events-stream.mjs';

function withTempDir(fn) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'braid-usage-timing-'));
  try {
    return fn(tmp);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

function writeLines(file, events) {
  fs.writeFileSync(file, events.map((e) => JSON.stringify(e)).join('\n') + '\n');
  return file;
}

test('normalizeJobUsage accepts camel and snake case provider keys', () => {
  const camel = normalizeJobUsage({
    usage: { inputTokens: 120, outputTokens: 30, cachedTokens: 80, total_cost_usd: 0.42 },
  });
  assert.deepEqual(camel, {
    has_usage: true,
    input_tokens: 120,
    output_tokens: 30,
    cached_tokens: 80,
    total_tokens: 150,
    cost_usd: 0.42,
  });

  const snake = normalizeJobUsage({
    usage: { input_tokens: 10, completion_tokens: 5, cache_read_input_tokens: 6 },
  });
  assert.equal(snake.input_tokens, 10);
  assert.equal(snake.output_tokens, 5);
  assert.equal(snake.cached_tokens, 6);

  const nativeCost = normalizeJobUsage({
    usage: { prompt_tokens: 1, output: 2 },
    native: { total_cost_usd: 0.01 },
  });
  assert.equal(nativeCost.input_tokens, 1);
  assert.equal(nativeCost.output_tokens, 2);
  assert.equal(nativeCost.cost_usd, 0.01);
  assert.equal(normalizeJobUsage({}).has_usage, false);
});

test('readJobEventTimeline sums merged tool-only wall time', () => {
  withTempDir((tmp) => {
    const file = writeLines(path.join(tmp, 'job.events.jsonl'), [
      { type: 'tool_call', callId: 'a', tool: 'read', ts: '2027-01-01T10:00:00.000Z' },
      { type: 'tool_call', callId: 'b', tool: 'grep', ts: '2027-01-01T10:00:02.000Z' },
      { type: 'tool_result', callId: 'a', result: 'ok', ts: '2027-01-01T10:00:05.000Z' },
      { type: 'tool_result', callId: 'b', result: 'ok', ts: '2027-01-01T10:00:07.000Z' },
      { type: 'tool_call', callId: 'c', tool: 'bash', ts: '2027-01-01T10:00:10.000Z' },
      { type: 'tool_result', callId: 'c', result: 'ok', ts: '2027-01-01T10:00:12.000Z' },
      { type: 'tool_call', callId: 'open', tool: 'read', ts: '2027-01-01T10:00:20.000Z' },
    ]);

    const res = readJobEventTimeline(file);
    assert.deepEqual(res.timing_ms, { tool_ms: 9000, tool_samples: 3 });

    // Incremental reads start from fresh state and report zeros by contract.
    const delta = readJobEventTimeline(file, { byteOffset: fs.statSync(file).size });
    assert.deepEqual(delta.timing_ms, { tool_ms: 0, tool_samples: 0 });
  });
});

test('readJobEventTimeline ignores events without usable timestamps', () => {
  withTempDir((tmp) => {
    const file = writeLines(path.join(tmp, 'job.events.jsonl'), [
      { type: 'tool_call', callId: 'a', tool: 'read' },
      { type: 'tool_result', callId: 'a', result: 'ok' },
    ]);
    const res = readJobEventTimeline(file);
    assert.deepEqual(res.timing_ms, { tool_ms: 0, tool_samples: 0 });
  });
});
