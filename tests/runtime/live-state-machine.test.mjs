import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  computeContextWatermark,
  normalizeUsageTokens,
  resolveContextWindowLimit,
} from '../../src/context-window.mjs';
import { agyDriver } from '../../src/drivers/agy.mjs';
import { claudeDriver, resolveClaudeModelAndEffort } from '../../src/drivers/claude.mjs';
import { codexDriver } from '../../src/drivers/codex.mjs';
import { dshDriver } from '../../src/drivers/dsh.mjs';
import { grokDriver } from '../../src/drivers/grok.mjs';
import { classifyFailureCertainty, readObservation } from '../../src/job-diagnostics.mjs';
import { readJobEventTimeline } from '../../src/job-events-stream.mjs';
import { updateState, workspaceStateDir } from '../../src/job-store.mjs';
import {
  boundSnapshot,
  bytes,
  createActivityTracker,
  LIVE_STATES,
} from '../../src/observation.mjs';
import { listWorkspaceBoard } from '../../src/sidebar-state.mjs';
import { activeStallThreshold } from '../../src/stream-worker.mjs';
import { withTempWorkspace } from '../helpers/sidebar.mjs';

function withTempDir(fn) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'braid-live-state-'));
  try {
    return fn(tmp);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
}

function writeEvents(dir, name, events) {
  const file = path.join(dir, name);
  fs.writeFileSync(file, events.map((e) => JSON.stringify(e)).join('\n') + '\n');
  return file;
}

test('activity tracker exposes a fine-grained live state machine with monotonic turn_seq', () => {
  const tracker = createActivityTracker();
  let snap = tracker.snapshot();
  assert.equal(snap.live_state, 'initializing');
  assert.equal(snap.turn_seq, 0);
  assert.equal(snap.active_tool, null);
  assert.equal(snap.total_tool_calls, 0);
  assert.equal(snap.reconnect_attempt, 0);
  assert.equal(snap.usage, null);
  assert.equal(snap.phase, 'starting', 'the coarse phase stays backward compatible');

  const seq = [snap.turn_seq];
  tracker.setPhase('thinking');
  snap = tracker.snapshot();
  seq.push(snap.turn_seq);
  assert.equal(snap.live_state, 'thinking');
  assert.ok(snap.last_event_at);

  tracker.upsertActivity({
    key: 'tool-1',
    tool: 'bash',
    status: 'running',
    input: 'npm test -- --watch=false',
  });
  snap = tracker.snapshot();
  seq.push(snap.turn_seq);
  assert.equal(snap.live_state, 'tool_running');
  assert.equal(snap.active_tool.name, 'bash');
  assert.match(snap.active_tool.summary, /npm test/);
  assert.equal(snap.total_tool_calls, 1);

  // The same key never double counts, even after its result arrives.
  tracker.upsertActivity({ key: 'tool-1', tool: 'bash', status: 'done', output: 'ok' });
  snap = tracker.snapshot();
  seq.push(snap.turn_seq);
  assert.equal(snap.total_tool_calls, 1);
  assert.equal(snap.active_tool, null);
  assert.equal(snap.live_state, 'thinking', 'a finished tool falls back to thinking');

  tracker.updateText({ key: 'text-1', text: 'Reporting.' });
  snap = tracker.snapshot();
  seq.push(snap.turn_seq);
  assert.equal(snap.live_state, 'responding');

  tracker.updateText({ key: 'text-1', text: 'Reporting.', status: 'done' });
  snap = tracker.snapshot();
  seq.push(snap.turn_seq);
  assert.equal(snap.live_state, 'done');

  for (let i = 1; i < seq.length; i += 1) {
    assert.ok(seq[i] > seq[i - 1], `turn_seq must increase monotonically: ${seq.join(',')}`);
  }

  // Unknown states are rejected instead of poisoning progress.json.
  tracker.setLiveState('bogus');
  assert.equal(tracker.snapshot().live_state, 'done');
  assert.equal(LIVE_STATES.has('waiting_approval'), true);
});

test('active_tool ownership follows the tool key, not a clipped display name', () => {
  const tracker = createActivityTracker();
  // 120 chars: two different tools clip to the same 80-byte `name`.
  const longName = 'x'.repeat(120);
  tracker.upsertActivity({ key: 'tool-a', tool: longName, status: 'running' });
  tracker.upsertActivity({ key: 'tool-b', tool: longName, status: 'running' });
  tracker.upsertActivity({ key: 'tool-a', tool: longName, status: 'done' });
  assert.ok(tracker.snapshot().active_tool, 'a finished tool must not clear the newer active tool');
  assert.equal(tracker.snapshot().live_state, 'tool_running');

  tracker.upsertActivity({ key: 'tool-b', tool: longName, status: 'done' });
  assert.equal(tracker.snapshot().active_tool, null);
  assert.equal(tracker.snapshot().live_state, 'thinking');
});

test('reconnect attempts count up, reset on resume, and stalled never fakes a heartbeat', () => {
  const tracker = createActivityTracker();
  tracker.setReconnecting(undefined, 'Reconnecting... 1/5 (EOF 502)');
  let snap = tracker.snapshot();
  assert.equal(snap.live_state, 'reconnecting');
  assert.equal(snap.reconnect_attempt, 1);
  assert.ok(snap.warnings.some((w) => w.includes('Reconnecting')));

  tracker.setReconnecting(undefined, 'Reconnecting... 2/5 (EOF 502)');
  assert.equal(tracker.snapshot().reconnect_attempt, 2);

  tracker.setLiveState('thinking');
  snap = tracker.snapshot();
  assert.equal(snap.reconnect_attempt, 0, 'a resumed stream clears the retry counter');
  assert.equal(snap.live_state, 'thinking');

  const lastEventAt = snap.last_event_at;
  tracker.setLiveState('stalled');
  snap = tracker.snapshot();
  assert.equal(snap.live_state, 'stalled');
  assert.equal(snap.last_event_at, lastEventAt, 'stalled must not refresh the heartbeat');
  tracker.clearStalled();
  assert.equal(tracker.snapshot().live_state, 'thinking');
  tracker.setStalled();
  assert.equal(tracker.snapshot().live_state, 'stalled');
});

test('active_tool summary stays bounded and usage is normalized from every provider shape', () => {
  const tracker = createActivityTracker();
  tracker.upsertActivity({
    key: 'huge',
    tool: 'bash',
    status: 'running',
    input: 'x'.repeat(5000),
  });
  const active = tracker.snapshot().active_tool;
  assert.ok(
    bytes(active.summary) <= 120,
    `summary must stay <= 120 bytes, got ${bytes(active.summary)}`
  );

  assert.deepEqual(normalizeUsageTokens({ input_tokens: 5, output_tokens: 2 }), {
    input_tokens: 5,
    output_tokens: 2,
  });
  assert.deepEqual(normalizeUsageTokens({ inputTokens: 5, completion_tokens: 2 }), {
    input_tokens: 5,
    output_tokens: 2,
  });
  assert.deepEqual(normalizeUsageTokens({ prompt_tokens: 9, cached_input_tokens: 4 }), {
    input_tokens: 9,
    cached_tokens: 4,
  });
  assert.deepEqual(normalizeUsageTokens({ cachedTokens: 3 }), { cached_tokens: 3 });
  assert.equal(normalizeUsageTokens(null), null);
  assert.equal(normalizeUsageTokens({}), null);

  tracker.setUsage({ input_tokens: 120, output_tokens: 8, cached_input_tokens: 40 });
  assert.deepEqual(tracker.snapshot().usage, {
    input_tokens: 120,
    output_tokens: 8,
    cached_tokens: 40,
  });
  tracker.setUsage({ nothing: true });
  assert.deepEqual(tracker.snapshot().usage, {
    input_tokens: 120,
    output_tokens: 8,
    cached_tokens: 40,
  });
});

test('dual stall thresholds follow the live state: tool_running gets the long window', () => {
  const stallMs = 180_000;
  const toolStallMs = 600_000;
  assert.equal(activeStallThreshold({ live_state: 'thinking' }, stallMs, toolStallMs), stallMs);
  assert.equal(
    activeStallThreshold({ live_state: 'tool_running' }, stallMs, toolStallMs),
    toolStallMs
  );
  assert.equal(
    activeStallThreshold(
      { live_state: 'stalled', active_tool: { name: 'bash' } },
      stallMs,
      toolStallMs
    ),
    toolStallMs
  );
  assert.equal(
    activeStallThreshold({ live_state: 'stalled', active_tool: null }, stallMs, toolStallMs),
    stallMs
  );
  assert.equal(activeStallThreshold(null, stallMs, toolStallMs), stallMs);
});

test('context windows resolve per harness family and honor explicit [1m]/[500k] suffixes', () => {
  const cases = [
    ['claude', 'sonnet', 200_000],
    ['claude', 'sonnet[1m]', 1_000_000],
    ['claude', 'opus[1m]', 1_000_000],
    ['claude', 'haiku[500k]', 500_000],
    ['agy', 'gemini-4-hydrogen-medium', 1_000_000],
    ['agy', 'claude-opus-5-5-medium', 200_000],
    ['codex', 'gpt-6.2-sol', 400_000],
    ['codex', 'gpt-5.4-codex', 400_000],
    ['codex', 'gpt-5.1-codex', 272_000],
    ['codex', 'o3', 272_000],
    ['codex', 'mystery', 200_000],
    ['dsh', 'deepseek-v4-pro', 1_048_576],
    ['dsh', 'magpie/workbuddy-ai/deepseek-v4.1-flash', 1_048_576],
    ['dsh', 'glm-4.6', 128_000],
    ['grok', 'grok-4.7', 256_000],
    ['unknown', 'x', null],
  ];
  for (const [target, model, expected] of cases) {
    assert.equal(resolveContextWindowLimit(target, model), expected, `${target}/${model}`);
  }
});

test('context watermark sums Anthropic cache tokens, not OpenAI cached input', () => {
  const claude = computeContextWatermark({
    target: 'claude',
    model: 'sonnet',
    usage: {
      input_tokens: 120_000,
      cache_read_input_tokens: 40_000,
      cache_creation_input_tokens: 0,
    },
  });
  assert.deepEqual(claude, {
    used_tokens: 160_000,
    limit_tokens: 200_000,
    percent: 80,
    suggest_handoff: true,
  });

  const codex = computeContextWatermark({
    target: 'codex',
    model: 'gpt-5.1-codex',
    usage: { input_tokens: 100_000, cached_input_tokens: 50_000 },
  });
  assert.equal(codex.used_tokens, 100_000, 'OpenAI input_tokens already includes cached input');
  assert.equal(codex.percent, 36.8);
  assert.equal(codex.suggest_handoff, false);

  assert.equal(computeContextWatermark({ target: 'claude', model: 'sonnet', usage: null }), null);
  assert.equal(
    computeContextWatermark({ target: 'claude', model: 'sonnet', usage: { input_tokens: 0 } }),
    null
  );
  assert.equal(
    computeContextWatermark({ target: 'nope', model: 'x', usage: { input_tokens: 10 } }),
    null
  );
});

test('context watermark reads the normalized live usage snapshot, not raw provider keys', () => {
  // `setUsage()` normalizes to `{ input_tokens, cached_tokens }`: never the raw provider key.
  const at = (target, model, usage) => computeContextWatermark({ target, model, usage });
  const liveClaude = at('claude', 'sonnet', { input_tokens: 120_000, cached_tokens: 40_000 });
  assert.equal(liveClaude.used_tokens, 160_000, 'a normalized live Claude snapshot still sums');
  // Slice 1B dogfooding: live DSH sent 344 uncached input tokens next to a 141824 token cache.
  const liveDsh = at('dsh', 'deepseek-v4-flash', { input_tokens: 344, cached_tokens: 141_824 });
  assert.deepEqual(liveDsh, {
    used_tokens: 142_168,
    limit_tokens: 1_048_576,
    percent: 13.6,
    suggest_handoff: false,
  });
  // Slice 3A: a namespaced V4.1 snapshot reads as 9.6% of its 1M window, not 100% of 131k.
  const v41Usage = { input_tokens: 288, cached_tokens: 100_384 };
  const liveV41 = at('dsh', 'magpie/workbuddy-ai/deepseek-v4.1-flash', v41Usage);
  assert.deepEqual([liveV41.used_tokens, liveV41.percent], [100_672, 9.6]);
  // OpenAI folds cached input into `input_tokens`; `cached > input` proves it cannot have.
  const folded = { input_tokens: 100_000, cached_tokens: 50_000 };
  assert.equal(at('codex', 'gpt-5.1-codex', folded).used_tokens, 100_000);
  const impossible = { input_tokens: 1_000, cached_tokens: 200_000 };
  assert.equal(at('grok', 'grok-4.7', impossible).used_tokens, 201_000);
});

test('claude passes an explicit context suffix through to --model verbatim', () => {
  const config = { defaults: {}, mappings: { claude: { sonnet: 'sonnet', 'opus-5.5': 'opus' } } };
  assert.equal(resolveClaudeModelAndEffort({ model: 'sonnet[1m]', config }).model, 'sonnet[1m]');
  assert.equal(resolveClaudeModelAndEffort({ model: 'opus-5.5[1m]', config }).model, 'opus[1m]');
  assert.equal(
    resolveClaudeModelAndEffort({ model: 'claude-sonnet-4-6[1m]', config }).model,
    'claude-sonnet-4-6[1m]'
  );
  assert.equal(resolveClaudeModelAndEffort({ model: 'inherit', config }).model, null);

  const invocation = claudeDriver.buildInvocation({
    prompt: 'go',
    model: 'sonnet[1m]',
    effort: 'high',
    workspace: '/repo',
  });
  const idx = invocation.args.indexOf('--model');
  assert.equal(invocation.args[idx + 1], 'sonnet[1m]');
});

test('all five drivers survive a transient retry and record recovered_stream_error', () => {
  const codex = codexDriver.createStreamSession();
  codex.acceptEvent({ type: 'error', message: 'Reconnecting... 5/5 (EOF 502)' });
  assert.equal(codex.snapshot().live_state, 'reconnecting');
  assert.equal(codex.snapshot().reconnect_attempt, 5);
  codex.acceptEvent({
    type: 'item.completed',
    item: { type: 'reasoning', id: 'r1', text: 'think' },
  });
  assert.equal(codex.snapshot().live_state, 'thinking');
  codex.acceptEvent({
    type: 'item.completed',
    item: { id: 'm1', type: 'agent_message', text: 'Final report.' },
  });
  codex.acceptEvent({ type: 'turn.completed', usage: { input_tokens: 10, output_tokens: 5 } });
  const codexFin = codex.finalize(0);
  assert.equal(codexFin.streamFailure, null);
  assert.equal(codexFin.payload.response, 'Final report.');
  assert.match(codexFin.native.recovered_stream_error, /Reconnecting/u);
  assert.deepEqual(codex.snapshot().usage, { input_tokens: 10, output_tokens: 5 });

  const claude = claudeDriver.createStreamSession();
  claude.acceptEvent({
    type: 'assistant',
    message: { content: [{ type: 'thinking', thinking: 'p' }] },
  });
  assert.equal(claude.snapshot().live_state, 'thinking');
  claude.acceptEvent({
    type: 'system',
    subtype: 'retry',
    message: 'stream disconnected, retrying (attempt 2)',
  });
  assert.equal(claude.snapshot().live_state, 'reconnecting');
  assert.equal(claude.snapshot().reconnect_attempt, 2);
  claude.acceptEvent({
    type: 'result',
    subtype: 'success',
    is_error: false,
    session_id: 'c1',
    result: 'Delivered.',
  });
  const claudeFin = claude.finalize(0);
  assert.equal(claudeFin.streamFailure, null);
  assert.match(claudeFin.native.recovered_stream_error, /retrying/u);

  const dsh = dshDriver.createStreamSession();
  dsh.acceptEvent({
    type: 'status',
    status: 'reconnecting',
    message: 'retrying stream (attempt 3)',
  });
  assert.equal(dsh.snapshot().live_state, 'reconnecting');
  assert.equal(dsh.snapshot().reconnect_attempt, 3);
  dsh.acceptEvent({
    type: 'final',
    sessionId: 'd1',
    text: 'All done.',
    usage: { input_tokens: 7 },
  });
  const dshFin = dsh.finalize(0);
  assert.equal(dshFin.streamFailure, null);
  assert.equal(dshFin.payload.response, 'All done.');
  assert.match(dshFin.native.recovered_stream_error, /retrying/u);
  assert.deepEqual(dsh.snapshot().usage, { input_tokens: 7 });

  const grok = grokDriver.createStreamSession();
  grok.acceptEvent({ type: 'status', message: 'rate limit hit, retrying in 2s' });
  assert.equal(grok.snapshot().live_state, 'reconnecting');
  grok.acceptEvent({ type: 'thinking', text: 'pondering' });
  assert.equal(grok.snapshot().live_state, 'thinking');
  assert.equal(grok.snapshot().reconnect_attempt, 0);
  grok.acceptEvent({
    type: 'end',
    stopReason: 'end_turn',
    text: 'Grok done.',
    usage: { input_tokens: 3, output_tokens: 1 },
  });
  const grokFin = grok.finalize(0);
  assert.equal(grokFin.streamFailure, null);
  assert.match(grokFin.native.recovered_stream_error, /rate limit/u);
  assert.deepEqual(grok.snapshot().usage, { input_tokens: 3, output_tokens: 1 });

  const agy = agyDriver.createStreamSession();
  agy.writeStderr('AGY_ERROR: {"status":"RESOURCE_EXHAUSTED","error_code":429,"retryable":true}\n');
  assert.equal(agy.snapshot().live_state, 'reconnecting');
  assert.equal(agy.snapshot().reconnect_attempt, 1);
  agy.acceptEvent({
    event: 'result',
    result: {
      status: 'OK',
      response: 'agy done',
      conversation_id: 'a1',
      stats: { input_tokens: 4 },
    },
  });
  const agyFin = agy.finalize(0);
  assert.equal(agyFin.streamFailure, null);
  assert.equal(agyFin.payload.response, 'agy done');
  assert.match(agyFin.native.recovered_stream_error, /retryable/u);
  assert.deepEqual(agy.snapshot().usage, { input_tokens: 4 });
});

test('a retry that never recovers still fails the job', () => {
  const codex = codexDriver.createStreamSession();
  codex.acceptEvent({ type: 'error', message: 'Reconnecting... 1/5 (EOF 502)' });
  assert.equal(codex.finalize(1).streamFailure, 'Reconnecting... 1/5 (EOF 502)');

  const claude = claudeDriver.createStreamSession();
  claude.acceptEvent({ type: 'system', message: 'stream disconnected, retrying' });
  assert.match(claude.finalize(1).streamFailure, /retrying/u);

  const dsh = dshDriver.createStreamSession();
  dsh.acceptEvent({ type: 'status', status: 'retrying', message: 'socket hang up' });
  assert.match(dsh.finalize(1).streamFailure, /socket hang up/u);
});

test('timeline reports the same fine-grained state from raw NDJSON events', () => {
  withTempDir((tmp) => {
    // One file per case: the incremental timeline cache would otherwise merge rewritten files.
    const thinking = writeEvents(tmp, 'thinking.events.jsonl', [
      { type: 'thinking', text: 'plan', ts: '2026-12-09T00:00:01Z' },
    ]);
    let res = readJobEventTimeline(thinking);
    assert.equal(res.live_state, 'thinking');
    assert.equal(res.last_event_ts, '2026-12-09T00:00:01Z');

    const tool = writeEvents(tmp, 'tool.events.jsonl', [
      { type: 'thinking', text: 'plan', ts: '2026-12-09T00:00:01Z' },
      { type: 'tool_call', callId: 'c1', tool: 'bash', input: { cmd: 'npm test' } },
    ]);
    res = readJobEventTimeline(tool);
    assert.equal(res.live_state, 'tool_running');
    assert.equal(res.active_tool.name, 'bash');
    assert.match(res.active_tool.summary, /npm test/u);

    const done = writeEvents(tmp, 'done.events.jsonl', [
      { type: 'tool_call', callId: 'c1', tool: 'bash', input: { cmd: 'npm test' } },
      { type: 'tool_result', callId: 'c1', result: 'ok' },
      { type: 'text', text: 'done' },
      { type: 'final', text: 'final answer' },
    ]);
    res = readJobEventTimeline(done);
    assert.equal(res.active_tool, null);
    assert.equal(res.live_state, 'done');

    const reconnect = writeEvents(tmp, 'reconnect.events.jsonl', [
      { type: 'error', message: 'Reconnecting... 2/5 (EOF 502)' },
    ]);
    res = readJobEventTimeline(reconnect);
    assert.equal(res.live_state, 'reconnecting');
    assert.equal(res.reconnect_attempt, 2);
  });
});

test('a reconnect notice is metadata: no error item, and resuming clears the retry counter', () => {
  withTempDir((tmp) => {
    const retrying = writeEvents(tmp, 'retrying.events.jsonl', [
      { type: 'thinking', text: 'plan' },
      { type: 'error', message: 'Reconnecting... 2/5 (EOF 502)' },
    ]);
    let res = readJobEventTimeline(retrying);
    assert.equal(res.live_state, 'reconnecting');
    assert.equal(res.reconnect_attempt, 2);
    assert.equal(
      res.items.filter((item) => item.kind === 'error').length,
      0,
      'a retry notice must not surface as a red error item'
    );

    const resumed = writeEvents(tmp, 'resumed.events.jsonl', [
      { type: 'error', message: 'Reconnecting... 2/5 (EOF 502)' },
      { type: 'tool_call', callId: 'c1', tool: 'bash', input: { cmd: 'npm test' } },
    ]);
    res = readJobEventTimeline(resumed);
    assert.equal(res.live_state, 'tool_running');
    assert.equal(res.reconnect_attempt, 0, 'resumed progress clears the retry counter');
    assert.equal(res.active_tool.name, 'bash');

    const textResumed = writeEvents(tmp, 'text-resumed.events.jsonl', [
      { type: 'error', message: 'stream disconnected, retrying' },
      { type: 'text', text: 'back online' },
    ]);
    res = readJobEventTimeline(textResumed);
    assert.equal(res.live_state, 'responding');
    assert.equal(res.reconnect_attempt, 0);

    // A genuine (non-transient) error is still a real failure item.
    const fatal = writeEvents(tmp, 'fatal.events.jsonl', [
      { type: 'error', message: 'quota exceeded' },
    ]);
    res = readJobEventTimeline(fatal);
    assert.equal(res.live_state, 'error');
    assert.equal(res.items.filter((item) => item.kind === 'error').length, 1);
  });
});

test('every driver terminal event settles the timeline on done', () => {
  const cases = [
    ['agy', { event: 'result', result: { status: 'OK', response: 'ok' } }],
    ['codex', { type: 'turn.completed' }],
    ['claude', { type: 'result', subtype: 'success', is_error: false, result: 'ok' }],
    ['grok', { type: 'end', stopReason: 'end_turn' }],
    ['dsh', { type: 'final', text: 'ok' }],
  ];
  withTempDir((tmp) => {
    for (const [name, terminal] of cases) {
      const file = writeEvents(tmp, `${name}.events.jsonl`, [terminal]);
      const res = readJobEventTimeline(file);
      assert.equal(res.live_state, 'done', `${name} terminal event must settle on done`);
      assert.equal(res.active_tool, null);
      assert.equal(res.reconnect_attempt, 0);
    }
  });
});

test('failure certainty is definite only when the workspace provably stayed untouched', () => {
  assert.equal(classifyFailureCertainty({ target_pid: 42 }, 'launch_error'), 'definite');
  assert.equal(
    classifyFailureCertainty({ readonly: true, target_pid: 42 }, 'hard_timeout'),
    'definite'
  );
  assert.equal(classifyFailureCertainty({}, 'missing_result'), 'definite');
  assert.equal(classifyFailureCertainty({ target_pid: 42 }, 'hard_timeout'), 'unknown');
  assert.equal(
    classifyFailureCertainty({ execution_started_at: '2026-12-09T00:00:00Z' }, 'stream_error'),
    'unknown'
  );
  assert.equal(classifyFailureCertainty({ workspace_delta: ['a.mjs'] }, 'canceled'), 'unknown');
  assert.equal(classifyFailureCertainty(null, 'target_error'), 'definite');
});

test('observe stays within the 8 KiB contract with live state and heartbeat', () => {
  withTempDir((tmp) => {
    const progressFile = path.join(tmp, 'job.progress.json');
    fs.writeFileSync(
      progressFile,
      JSON.stringify({
        phase: 'responding',
        live_state: 'tool_running',
        turn_seq: 42,
        active_tool: { name: 'bash', summary: 'y'.repeat(4000) },
        reconnect_attempt: 1,
        usage: { input_tokens: 150_000, output_tokens: 20 },
        last_event_at: new Date(Date.now() - 30_000).toISOString(),
        touched_files: Array.from({ length: 40 }, (_, i) => `/repo/src/file-${i}.mjs`),
        latest_text: { key: 'k', text: 'z'.repeat(20000), truncated: false },
        recent_activities: Array.from({ length: 5 }, (_, i) => ({
          tool: `tool-${i}`,
          status: 'done',
          input_preview: 'q'.repeat(240),
          output_preview: 'r'.repeat(240),
        })),
        warnings: ['w'.repeat(200)],
      })
    );
    const snapshot = readObservation({
      id: 'agy-observe-1',
      target: 'claude',
      model: 'sonnet',
      status: 'running',
      started_at: new Date(Date.now() - 60_000).toISOString(),
      progress_file: progressFile,
      log_file: path.join(tmp, 'job.log'),
      result_file: path.join(tmp, 'job.result.md'),
    });
    assert.ok(
      bytes(snapshot) + 1 <= 8192,
      `observe must stay <= 8192 bytes, got ${bytes(snapshot)}`
    );
    assert.equal(snapshot.live_state, 'tool_running');
    assert.equal(snapshot.turn_seq, 42);
    assert.ok(snapshot.heartbeat_age_seconds >= 25);
    assert.equal(snapshot.touched_files_count, 40);
    assert.equal(snapshot.context_window.limit_tokens, 200_000);
    assert.equal(snapshot.context_window.percent, 75);
  });

  // `boundSnapshot` degrades the active tool before it ever breaks the byte contract.
  const bounded = boundSnapshot({
    job_id: 'x',
    active_tool: { name: 'bash', summary: 'w'.repeat(9000) },
    recent_activities: [],
  });
  assert.ok(bytes(bounded) + 1 <= 8192);
});

function seedBoardJob(repo, fields) {
  const jobsDir = path.join(workspaceStateDir(repo), 'jobs');
  fs.mkdirSync(jobsDir, { recursive: true });
  const resultFile = path.join(jobsDir, `${fields.id}.result.md`);
  fs.writeFileSync(resultFile, 'stored deliverable\n');
  updateState((state) => {
    state.jobs.push({
      target: 'claude',
      cwd: repo,
      started_at: new Date(Date.now() - 300_000).toISOString(),
      finished_at: new Date().toISOString(),
      spec_file: path.join(jobsDir, `${fields.id}.spec.json`),
      log_file: path.join(jobsDir, `${fields.id}.log`),
      result_file: resultFile,
      progress_file: path.join(jobsDir, `${fields.id}.progress.json`),
      events_file: path.join(jobsDir, `${fields.id}.events.jsonl`),
      ...fields,
    });
  }, repo);
}

test('a settled job without progress.json keeps terminal usage and live_state', async () => {
  await withTempWorkspace(async ({ repo }) => {
    // No progress.json on purpose: `finalizeCompletedWorkerJob` unlinks it on success.
    seedBoardJob(repo, {
      id: 'claude-done-1',
      status: 'done',
      model: 'sonnet',
      usage: { input_tokens: 120_000, output_tokens: 40 },
    });
    seedBoardJob(repo, {
      id: 'claude-error-1',
      status: 'error',
      reason: 'target_error',
      model: 'sonnet',
      usage: { input_tokens: 10 },
    });
    seedBoardJob(repo, {
      id: 'flow-paused-1',
      status: 'running',
      pid: process.pid,
      workflow: { phase: 'waiting_approval' },
    });

    const board = listWorkspaceBoard(repo);
    const done = board.jobs.find((job) => job.id === 'claude-done-1');
    assert.deepEqual(done.usage, { input_tokens: 120_000, output_tokens: 40 });
    assert.equal(done.live_state, 'done');
    assert.equal(done.context_window.used_tokens, 120_000);
    assert.equal(done.context_window.limit_tokens, 200_000);
    assert.equal(done.context_window.percent, 60);

    const errored = board.jobs.find((job) => job.id === 'claude-error-1');
    assert.equal(errored.live_state, 'error');
    assert.deepEqual(errored.usage, { input_tokens: 10 });

    const paused = board.jobs.find((job) => job.id === 'flow-paused-1');
    assert.equal(paused.live_state, 'waiting_approval');
  });
});

test('M06: startup, tool, reconnect and effective progress clocks', async () => {
  const { progressHealth } = await import('../../src/observation.mjs');
  const start = Date.parse('2026-12-10T12:00:00Z');
  const at = (ms) => new Date(start + ms).toISOString();
  const job = { id: 'fake', status: 'running', started_at: at(0), stall_timeout: '10s' };
  const health = (snapshot, ms) => progressHealth(job, snapshot, start + ms);
  assert.equal(health({}, 0).heartbeat_age_seconds, null);
  assert.equal(health({}, 10000).stale_busy, true);
  const snap = { live_state: 'reconnecting', last_event_at: at(10000), last_progress_at: at(1000) };
  assert.equal(health(snap, 10999).stale_busy, undefined);
  assert.equal(health(snap, 11000).stale_busy, true);
  snap.last_event_at = at(12000);
  assert.equal(health(snap, 12000).progress_age_seconds, 11);
  snap.live_state = 'tool_running';
  assert.equal(health(snap, 12000).stale_busy, undefined);
  snap.live_state = 'thinking';
  snap.last_progress_at = at(13000);
  assert.equal(health(snap, 13000).stale_busy, undefined);
  job.stall_timeout = 'none';
  assert.equal(health(snap, 9999999).stale_busy, undefined);
  await withTempWorkspace(async ({ repo }) => {
    job.progress_file = path.join(repo, 'progress.json');
    const stuck_notice = { pattern: 'repeated_error', count: 4 };
    fs.writeFileSync(
      job.progress_file,
      JSON.stringify({
        ...snap,
        stuck_notice,
        active_tool: { name: 'bash', summary: 'check --token DEMO_SECRET' },
        recent_activities: [{ input_preview: 'check --password=DEMO_SECRET' }],
      })
    );
    const observation = readObservation(job);
    assert.equal(observation.status, 'running');
    assert.equal(observation.worker_check.state, 'unknown');
    assert.deepEqual(observation.stuck_notice, stuck_notice);
    assert.doesNotMatch(JSON.stringify(observation), /DEMO_SECRET/);
    assert.ok(bytes(observation) + 1 <= 8192);
  });
});
