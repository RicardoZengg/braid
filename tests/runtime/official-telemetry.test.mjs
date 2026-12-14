// Wave 3: official Codex rollout / AGY SQLite telemetry, braid_ts stamping, historical backfill,
// context-watermark semantics and the estimated reference cost.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  computeContextWatermark,
  computeUsageCacheStats,
  createEventTelemetryState,
  ingestEventTelemetry,
  summarizeEventTelemetry,
} from '../../src/context-window.mjs';
import { readAgySessionTelemetry } from '../../src/agy-session-db.mjs';
import { readCodexRolloutTelemetry } from '../../src/codex-rollout.mjs';
import { readJobEventTimeline } from '../../src/job-events-stream.mjs';
import { updateState, workspaceStateDir } from '../../src/job-store.mjs';
import { estimateUsageCostUsd } from '../../src/pricing.mjs';
import { normalizeJobUsage } from '../../src/usage-ledger.mjs';
import { readBoardJobDetail } from '../../src/sidebar-state.mjs';
import { runStreaming } from '../../src/stream-worker.mjs';
import { dshDriver } from '../../src/drivers/dsh.mjs';
import { withTempWorkspace } from '../helpers/sidebar.mjs';

function withTempDir(fn) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'braid-official-'));
  try {
    return fn(tmp);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
}

function writeLines(file, events) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, events.map((event) => JSON.stringify(event)).join('\n') + '\n');
}

test('codex rollout separates the latest context from the cumulative session total', () => {
  const threadId = '01a263fc-6042-7ba0-983c-8ee6f1584d4f';
  withTempDir((tmp) => {
    const file = path.join(tmp, 'sessions', '2026', '12', '11', `rollout-x-${threadId}.jsonl`);
    const base = Date.parse('2026-12-11T07:24:04.977Z');
    const token = (offset, last, total, window = 570000) => ({
      timestamp: new Date(base + offset).toISOString(),
      type: 'event_msg',
      payload: {
        type: 'token_count',
        info: {
          last_token_usage: last,
          total_token_usage: total,
          model_context_window: window,
        },
      },
    });
    const zero = { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0, total_tokens: 0 };
    writeLines(file, [
      token(
        0,
        { ...zero, input_tokens: 17289, output_tokens: 63, total_tokens: 17352 },
        {
          ...zero,
          input_tokens: 17289,
          output_tokens: 63,
          total_tokens: 17352,
        }
      ),
      token(
        30000,
        {
          ...zero,
          input_tokens: 40861,
          cached_input_tokens: 34432,
          output_tokens: 3773,
          total_tokens: 44634,
        },
        {
          input_tokens: 2230022,
          cached_input_tokens: 728067,
          output_tokens: 24133,
          reasoning_output_tokens: 14515,
          total_tokens: 2254155,
        }
      ),
      token(30500, zero, {
        input_tokens: 2230022,
        cached_input_tokens: 728067,
        output_tokens: 24133,
        total_tokens: 2254155,
      }),
    ]);

    const telemetry = readCodexRolloutTelemetry(threadId, { codexHome: tmp });
    assert.ok(telemetry);
    assert.equal(telemetry.context_window.used_tokens, 40861);
    assert.equal(telemetry.context_window.cached_tokens, 34432);
    assert.equal(telemetry.context_window.limit_tokens, 570000);
    assert.equal(telemetry.context_window.percent, 7.2);
    assert.equal(telemetry.context_window.source, 'codex_rollout');
    assert.equal(telemetry.usage.total_tokens, 2254155);
    assert.equal(telemetry.usage.input_includes_cache, true);
    assert.equal(telemetry.step_metrics.length, 2, 'a zero-token tail is never a context step');
    assert.equal(telemetry.step_metrics[1].tok_per_s, 125.8);
    assert.ok(telemetry.speed.peak_tps >= telemetry.speed.avg_tps);

    const cached = readCodexRolloutTelemetry(threadId, { codexHome: tmp });
    assert.deepEqual(cached, telemetry, 'a repeated poll reuses the memoized parse');
    assert.equal(readCodexRolloutTelemetry('../escape', { codexHome: tmp }), null);
    assert.equal(readCodexRolloutTelemetry('missing-thread', { codexHome: tmp }), null);
  });
});

function protobufVarint(value) {
  const bytes = [];
  let rest = BigInt(value);
  while (rest > 0x7f) {
    bytes.push(Number(rest & 0x7fn) | 0x80);
    rest >>= 7n;
  }
  bytes.push(Number(rest));
  return Buffer.from(bytes);
}

function protobufBytes(number, payload) {
  const body = Buffer.from(payload);
  return Buffer.concat([protobufVarint(number * 8 + 2), protobufVarint(body.length), body]);
}

function protobufNumber(number, value) {
  return Buffer.concat([protobufVarint(number * 8), protobufVarint(value)]);
}

function generationBlob({ usage, context, ttftMs, streamingMs }) {
  const usageBlob = Buffer.concat([
    protobufNumber(2, usage.input),
    protobufNumber(3, usage.output),
    protobufNumber(5, usage.cacheRead),
    protobufNumber(9, usage.thinking),
  ]);
  const breakdown = Buffer.concat(
    context.categories.map((category) =>
      protobufBytes(
        1,
        Buffer.concat([
          protobufBytes(1, Buffer.from(category.label)),
          protobufNumber(4, category.tokens),
        ])
      )
    )
  );
  const contextBlob = Buffer.concat([
    protobufNumber(1, context.used),
    protobufBytes(3, breakdown),
    protobufNumber(4, context.limit),
  ]);
  const startBlob = protobufBytes(10, contextBlob);
  const timing = (ms) =>
    Buffer.concat([
      protobufNumber(1, Math.floor(ms / 1000)),
      protobufNumber(2, (ms % 1000) * 1_000_000),
    ]);
  const chat = Buffer.concat([
    protobufBytes(4, usageBlob),
    protobufBytes(9, startBlob),
    protobufBytes(11, timing(ttftMs)),
    protobufBytes(12, timing(streamingMs)),
  ]);
  return protobufBytes(1, chat);
}

test('AGY DB reports official context, categories, cumulative usage and timing', async (t) => {
  let DatabaseSync;
  try {
    ({ DatabaseSync } = await import('node:sqlite'));
  } catch {
    t.skip('node:sqlite is unavailable on this Node');
    return;
  }
  withTempDir((tmp) => {
    const conversations = path.join(tmp, 'conversations');
    fs.mkdirSync(conversations, { recursive: true });
    const db = new DatabaseSync(path.join(conversations, 'session-abc.db'));
    try {
      db.exec(`
        CREATE TABLE gen_metadata (
          idx INTEGER PRIMARY KEY,
          data BLOB,
          size INTEGER NOT NULL DEFAULT 0
        );
      `);
      const insert = db.prepare('INSERT INTO gen_metadata (idx, data, size) VALUES (?, ?, 0)');
      insert.run(
        0,
        generationBlob({
          usage: { input: 1000, output: 100, cacheRead: 9000, thinking: 50 },
          context: {
            used: 20000,
            limit: 512000,
            categories: [{ label: 'System Prompt', tokens: 3000 }],
          },
          ttftMs: 5000,
          streamingMs: 2000,
        })
      );
      insert.run(
        1,
        generationBlob({
          usage: { input: 500, output: 50, cacheRead: 9500, thinking: 0 },
          context: {
            used: 39041,
            limit: 512000,
            categories: [
              { label: 'Tools', tokens: 10175 },
              { label: 'Chat Messages', tokens: 17067 },
            ],
          },
          ttftMs: 6209,
          streamingMs: 26000,
        })
      );
    } finally {
      db.close();
    }
    const telemetry = readAgySessionTelemetry('session-abc', { appDataDir: tmp });
    assert.ok(telemetry);
    assert.equal(telemetry.context_window.used_tokens, 39041);
    assert.equal(telemetry.context_window.limit_tokens, 512000);
    assert.equal(telemetry.context_window.percent, 7.6);
    assert.equal(telemetry.context_window.cached_tokens, 9500);
    assert.deepEqual(telemetry.context_window.categories, [
      { label: 'Tools', tokens: 10175 },
      { label: 'Chat Messages', tokens: 17067 },
    ]);
    assert.equal(telemetry.context_window.source, 'agy_db');
    assert.equal(telemetry.usage.total_tokens, 20150);
    assert.equal(telemetry.usage.input_includes_cache, false);
    assert.equal(telemetry.step_metrics[0].tok_per_s, 50);
    assert.deepEqual(telemetry.speed, { avg_tps: 26, peak_tps: 50, latest_tps: 1.9 });
    assert.equal(telemetry.timing_ms.ttft_ms, 5605);
    assert.equal(telemetry.timing_ms.has_timing, true);
    assert.equal(readAgySessionTelemetry('../../escape', { appDataDir: tmp }), null);
    assert.equal(readAgySessionTelemetry('missing', { appDataDir: tmp }), null);
  });
});

test('pricing prefers native cost, respects cache semantics and never guesses unknowns', () => {
  assert.deepEqual(
    estimateUsageCostUsd({
      target: 'claude',
      model: 'sonnet',
      usage: { input_tokens: 1000 },
      nativeCostUsd: 0.42,
    }),
    { cost_usd: 0.42, cost_kind: 'native' }
  );
  const codex = estimateUsageCostUsd({
    target: 'codex',
    model: 'gpt-6.2-astra',
    usage: {
      input_tokens: 1_000_000,
      cached_input_tokens: 400_000,
      output_tokens: 100_000,
      input_includes_cache: true,
    },
  });
  // 600k uncached @2.5 + 400k cache @0.625 + 100k output @10, per 1M tokens.
  assert.equal(codex.cost_usd, 2.75);
  assert.equal(codex.cost_kind, 'estimated');
  const dsh = estimateUsageCostUsd({
    target: 'dsh',
    model: 'magpie/group/deepseek-v4.1-flash',
    usage: { input_tokens: 100_000, cached_tokens: 400_000, output_tokens: 10_000 },
  });
  assert.equal(dsh.cost_usd, 0.066);
  assert.deepEqual(estimateUsageCostUsd({ model: 'mystery-model', usage: { input_tokens: 10 } }), {
    cost_usd: null,
    cost_kind: null,
  });
  assert.deepEqual(estimateUsageCostUsd({ model: 'sonnet', usage: {} }), {
    cost_usd: null,
    cost_kind: null,
  });
  assert.equal(
    estimateUsageCostUsd({
      target: 'agy',
      model: 'Gemini 4 Hydrogen (High)',
      usage: { input_tokens: 1_000_000 },
    }).cost_usd,
    0.3
  );
});

test('usage ledger totals separate cache only for uncached-input harnesses', () => {
  const dsh = normalizeJobUsage({
    target: 'dsh',
    usage: { input_tokens: 100, cached_tokens: 900, output_tokens: 10 },
  });
  assert.equal(dsh.total_tokens, 1010);
  const codex = normalizeJobUsage({
    target: 'codex',
    usage: { input_tokens: 1000, cached_input_tokens: 400, output_tokens: 10 },
  });
  assert.equal(codex.total_tokens, 1010, 'codex input already includes the cached prefix');
});

test('context watermark prefers official windows and never divides Codex cumulative usage', () => {
  const official = computeContextWatermark({
    target: 'codex',
    model: 'gpt-6.2-astra',
    officialContext: {
      used_tokens: 40861,
      cached_tokens: 34432,
      limit_tokens: 570000,
      source: 'codex_rollout',
    },
  });
  assert.equal(official.used_tokens, 40861);
  assert.equal(official.uncached_tokens, 6429);
  assert.equal(official.percent, 7.2);
  assert.equal(official.source, 'codex_rollout');

  const dsh = computeContextWatermark({
    target: 'dsh',
    model: 'deepseek-v4.1-flash',
    usage: { context_usage: { input_tokens: 917, cached_tokens: 120704, output_tokens: 2837 } },
  });
  assert.deepEqual(dsh, {
    used_tokens: 121621,
    cached_tokens: 120704,
    uncached_tokens: 917,
    limit_tokens: 1_048_576,
    percent: 11.6,
    suggest_handoff: false,
  });

  const cumulative = computeContextWatermark({
    target: 'codex',
    model: 'gpt-5.4',
    usage: { input_tokens: 2_230_022, cached_input_tokens: 728_067, output_tokens: 24_133 },
  });
  assert.equal(cumulative, null, '2.2M cumulative tokens are not 100% of a 400k window');
  const single = computeContextWatermark({
    target: 'codex',
    model: 'gpt-5.1-codex',
    usage: { input_tokens: 100_000, cached_input_tokens: 50_000 },
  });
  assert.equal(single.percent, 36.8, 'legacy single-turn codex watermark stays compatible');

  const codexStats = computeUsageCacheStats({
    target: 'codex',
    usage: { input_tokens: 1000, cached_input_tokens: 400, output_tokens: 100 },
  });
  assert.deepEqual(codexStats, {
    input_tokens: 1000,
    cached_tokens: 400,
    uncached_tokens: 600,
    output_tokens: 100,
    total_tokens: 1100,
    cache_hit_pct: 40,
    input_includes_cache: true,
  });
  const dshStats = computeUsageCacheStats({
    target: 'dsh',
    usage: { input_tokens: 100, cached_tokens: 900, output_tokens: 10 },
  });
  assert.equal(dshStats.total_tokens, 1010);
  assert.equal(dshStats.uncached_tokens, 100);
  assert.equal(dshStats.cache_hit_pct, 90);
});

test('events.jsonl telemetry folds step usage and accepts braid_ts arrival timestamps', () => {
  withTempDir((tmp) => {
    const file = path.join(tmp, 'backfill.events.jsonl');
    const base = Date.parse('2026-12-11T10:00:00Z');
    const step = (offset, input, cached, output) => ({
      type: 'status',
      phase: 'step_end',
      step: offset / 10_000,
      usage: {
        inputTokens: input,
        cacheReadTokens: cached,
        outputTokens: output,
        totalTokens: input + cached + output,
      },
      braid_ts: new Date(base + offset).toISOString(),
    });
    writeLines(file, [
      step(0, 1000, 9000, 100),
      step(10_000, 500, 9500, 50),
      { type: 'final', text: 'done', braid_ts: new Date(base + 20_000).toISOString() },
    ]);
    const timeline = readJobEventTimeline(file);
    assert.equal(timeline.usage, undefined, 'telemetry never bloats legacy usage fields');
    assert.equal(timeline.last_event_ts, new Date(base + 20_000).toISOString());
    assert.equal(timeline.telemetry.usage.total_tokens, 20150);
    assert.equal(timeline.telemetry.usage.steps, 2);
    assert.deepEqual(timeline.telemetry.context_usage, {
      input_tokens: 500,
      cached_tokens: 9500,
      output_tokens: 50,
    });
    assert.equal(timeline.telemetry.step_metrics[1].duration_ms, 10_000);
    assert.equal(timeline.telemetry.step_metrics[1].tok_per_s, 5);
    assert.equal(timeline.telemetry.timing_ms.model_ms, 10_000);
    assert.equal(timeline.telemetry.timing_ms.has_timing, true);
    assert.deepEqual(timeline.timing_ms, { tool_ms: 0, tool_samples: 0 });

    const state = createEventTelemetryState();
    ingestEventTelemetry(state, {
      type: 'usage',
      usage: { input_tokens: 10, output_tokens: 5, input_includes_cache: false },
      ts: '2026-12-11T10:00:00Z',
    });
    assert.equal(summarizeEventTelemetry(state).usage.total_tokens, 15);
  });
});

test('stream worker stamps JSON lines with braid_ts and keeps native timestamps', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'braid-official-stamp-'));
  try {
    const job = {
      id: 'stamp-1',
      events_file: path.join(tmp, 'stamp.events.jsonl'),
      progress_file: path.join(tmp, 'stamp.progress.json'),
    };
    const final = JSON.stringify({ type: 'final', text: 'done' });
    const hello = JSON.stringify({ type: 'text', text: 'hello' }) + '\n';
    const nativeTs = JSON.stringify({ type: 'text', text: 'native', ts: 'native-ts' }) + '\n';
    const script = [
      `process.stdout.write(${JSON.stringify(hello)});`,
      `process.stdout.write(${JSON.stringify(nativeTs)});`,
      `process.stdout.write(${JSON.stringify('plain line\n')});`,
      `const tail=${JSON.stringify(final)};`,
      `process.stdout.write(tail.slice(0,12));`,
      `setTimeout(()=>process.stdout.write(tail.slice(12)+${JSON.stringify('\n')}),30);`,
    ].join('\n');
    await runStreaming({
      driver: dshDriver,
      binary: process.execPath,
      args: ['-e', script],
      cwd: tmp,
      job,
      budget: 10_000,
      signal: new AbortController().signal,
      update() {},
      conversation() {},
    });
    const lines = fs.readFileSync(job.events_file, 'utf8').trimEnd().split('\n');
    assert.equal(lines.length, 4);
    const first = JSON.parse(lines[0]);
    assert.match(first.braid_ts, /^\d{4}-\d\d-\d\dT/u);
    assert.equal(first.ts, undefined);
    const second = JSON.parse(lines[1]);
    assert.equal(second.ts, 'native-ts');
    assert.equal(second.braid_ts, undefined, 'a native timestamp is never re-stamped');
    assert.equal(lines[2], 'plain line', 'non-JSON output is written verbatim');
    const last = JSON.parse(lines[3]);
    assert.equal(last.text, 'done');
    assert.match(last.braid_ts, /^\d{4}-\d\d-\d\dT/u, 'a split line is stamped on flush');

    const timeline = readJobEventTimeline(job.events_file);
    assert.equal(timeline.last_event_ts, last.braid_ts);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

function seedJob(repo, fields, events) {
  const jobsDir = path.join(workspaceStateDir(repo), 'jobs');
  fs.mkdirSync(jobsDir, { recursive: true });
  const eventsFile = path.join(jobsDir, `${fields.id}.events.jsonl`);
  writeLines(eventsFile, events);
  const now = Date.now();
  const shared = {
    cwd: repo,
    started_at: new Date(now - 600_000).toISOString(),
    finished_at: new Date(now - 60_000).toISOString(),
    spec_file: path.join(jobsDir, `${fields.id}.spec.json`),
    log_file: path.join(jobsDir, `${fields.id}.log`),
    result_file: path.join(jobsDir, `${fields.id}.result.md`),
    progress_file: path.join(jobsDir, `${fields.id}.progress.json`),
    events_file: eventsFile,
    target: 'dsh',
    ...fields,
  };
  updateState((state) => {
    state.jobs.push(shared);
  }, repo);
}

test('board detail backfills historical DSH usage and rolls up the thread', async () => {
  await withTempWorkspace(async ({ repo }) => {
    const step = (offset, input, cached, output) => ({
      type: 'status',
      phase: 'step_end',
      usage: {
        inputTokens: input,
        cacheReadTokens: cached,
        outputTokens: output,
        totalTokens: input + cached + output,
      },
      braid_ts: `2026-12-11T10:00:${String(offset).padStart(2, '0')}Z`,
    });
    seedJob(
      repo,
      { id: 'dsh-thread-a', conversation_id: 'conv-thread-1', model: 'deepseek-v4.1-flash' },
      [step(0, 1000, 9000, 100), step(10, 500, 9500, 50)]
    );
    seedJob(
      repo,
      {
        id: 'dsh-thread-b',
        conversation_id: 'conv-thread-1',
        continued_from: 'dsh-thread-a',
        model: 'deepseek-v4.1-flash',
        usage: { input_tokens: 100, cached_tokens: 900, output_tokens: 10 },
      },
      []
    );
    const detail = readBoardJobDetail(repo, 'dsh-thread-a');
    assert.ok(detail.ok);
    assert.equal(detail.job.usage.total_tokens, 20150, 'historical usage came from events.jsonl');
    assert.equal(detail.job.usage.context_usage.input_tokens, 500);
    assert.equal(detail.job.usage_stats.cache_hit_pct, 92.5);
    assert.equal(detail.job.context_window.used_tokens, 10_000);
    assert.equal(detail.job.context_window.percent, 1);
    assert.equal(detail.job.telemetry.source, 'events_jsonl');
    assert.equal(detail.job.telemetry.step_metrics.length, 2);
    assert.ok(detail.thread_usage);
    assert.equal(detail.thread_usage.turns, 2);
    assert.equal(detail.thread_usage.total_tokens, 21160);
    assert.equal(detail.thread_usage.cached_tokens, 19400);
    assert.equal(detail.thread_usage.output_tokens, 160);
    assert.equal(typeof detail.thread_usage.cost_usd, 'number');
  });
});

test('board detail surfaces official Codex rollout telemetry from the id', async () => {
  const prevCodexHome = process.env.CODEX_HOME;
  const threadId = 'thread-official-1';
  try {
    await withTempWorkspace(async ({ repo, home }) => {
      const codexHome = path.join(home, 'codex-home');
      const rollout = path.join(
        codexHome,
        'sessions',
        '2026',
        '12',
        '11',
        `rollout-x-${threadId}.jsonl`
      );
      const base = Date.parse('2026-12-11T10:00:00Z');
      writeLines(rollout, [
        {
          timestamp: new Date(base).toISOString(),
          type: 'event_msg',
          payload: {
            type: 'token_count',
            info: {
              last_token_usage: {
                input_tokens: 40861,
                cached_input_tokens: 34432,
                output_tokens: 3773,
              },
              total_token_usage: {
                input_tokens: 1000,
                cached_input_tokens: 100,
                output_tokens: 50,
              },
              model_context_window: 570000,
            },
          },
        },
      ]);
      process.env.CODEX_HOME = codexHome;
      seedJob(
        repo,
        {
          target: 'codex',
          id: 'codex-official-1',
          conversation_id: threadId,
          model: 'group/gpt-6.2-astra',
        },
        []
      );
      const detail = readBoardJobDetail(repo, 'codex-official-1');
      assert.equal(detail.job.context_window.used_tokens, 40861);
      assert.equal(detail.job.context_window.limit_tokens, 570000);
      assert.equal(detail.job.context_window.percent, 7.2);
      assert.equal(detail.job.context_window.source, 'codex_rollout');
      assert.equal(detail.job.telemetry.source, 'codex_rollout');
      assert.ok(detail.job.telemetry.step_metrics.length >= 1);
      assert.equal(detail.job.usage.input_tokens, 1000);
    });
  } finally {
    if (prevCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = prevCodexHome;
  }
});
