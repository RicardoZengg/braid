import test from 'node:test';
import assert from 'node:assert/strict';
import { boundSnapshot, bytes, createActivityTracker } from '../../src/observation.mjs';
import { stallAnchorMs, applyStallNotice } from '../../src/stream-worker.mjs';
import { createStuckDetector, normalizeSnippet } from '../../src/stuck-detector.mjs';

// v1.3 Wave 3 Slice 3C: the advisory loop detector. Every case asserts the notice appears *and*
// clears itself, because a detector that only ever latches would nag every healthy long job.
const fail = (detector, key, outputPreview = 'TypeError: boom') =>
  detector.recordToolCompletion({
    key,
    tool: 'bash',
    status: 'error',
    inputPreview: 'npm test',
    outputPreview,
  });

const read = (detector, key, outputPreview = 'identical output') =>
  detector.recordToolCompletion({
    key,
    tool: 'read_file',
    status: 'done',
    inputPreview: 'src/a.mjs',
    outputPreview,
  });

test('repeated_error fires on the third identical failure and clears on any real change', () => {
  const detector = createStuckDetector();
  fail(detector, 'e1');
  fail(detector, 'e2');
  assert.equal(detector.snapshot(), null, 'two identical errors are still plausible retries');
  fail(detector, 'e3');
  const notice = detector.snapshot();
  assert.equal(notice.pattern, 'repeated_error');
  assert.equal(notice.count, 3);
  assert.equal(notice.tool, 'bash');
  assert.ok(Date.parse(notice.detected_at) > 0, 'the notice carries a timestamp');
  assert.equal(detector.snapshot().count, 3, 'snapshot is a copy, not live state');

  fail(detector, 'e4');
  assert.equal(detector.snapshot().count, 4, 'the same pattern only updates its count');

  fail(detector, 'e5', 'TypeError: a different failure');
  assert.equal(detector.snapshot(), null, 'a changed error is progress: the notice clears');
});

test('repeated_result needs four identical non-empty outputs and never guesses', () => {
  const detector = createStuckDetector();
  read(detector, 'r1');
  read(detector, 'r2');
  read(detector, 'r3');
  assert.equal(detector.snapshot(), null, 'three identical results are not yet a loop');
  read(detector, 'r4');
  assert.equal(detector.snapshot().pattern, 'repeated_result');

  read(detector, 'r5', 'different output');
  assert.equal(detector.snapshot(), null, 'a changed result always clears the notice');

  // A driver that cannot surface tool output must degrade to silence, never to a false positive.
  const blind = createStuckDetector();
  for (let i = 0; i < 6; i += 1) read(blind, `b${i}`, '');
  assert.equal(blind.snapshot(), null, 'empty output is not evidence of a loop');
});

test('ping_pong needs a strict ABABAB tail and breaks the moment the pattern does', () => {
  const detector = createStuckDetector();
  const step = (key, inputPreview) =>
    detector.recordToolCompletion({
      key,
      tool: 'bash',
      status: 'done',
      inputPreview,
      outputPreview: `result of ${inputPreview}`,
    });
  for (const [i, side] of ['A', 'B', 'A', 'B', 'A'].entries()) step(`p${i}`, side);
  assert.equal(detector.snapshot(), null, 'five steps are not yet six');
  step('p5', 'B');
  assert.equal(detector.snapshot().pattern, 'ping_pong');
  assert.equal(detector.snapshot().count, 6);

  step('p6', 'C');
  assert.equal(detector.snapshot(), null, 'a third distinct action is real progress');

  // A repeated *error* inside the same alternation must still be reported as the error loop.
  const errors = createStuckDetector();
  errors.recordToolCompletion({ key: 'x1', tool: 'bash', status: 'error', inputPreview: 'A' });
  errors.recordToolCompletion({ key: 'x2', tool: 'bash', status: 'error', inputPreview: 'A' });
  errors.recordToolCompletion({ key: 'x3', tool: 'bash', status: 'error', inputPreview: 'A' });
  assert.equal(errors.snapshot().pattern, 'repeated_error');
});

test('a replayed completion key never enters the window twice', () => {
  const detector = createStuckDetector();
  for (const key of ['a', 'b', 'c']) fail(detector, key);
  assert.equal(detector.snapshot().count, 3);
  for (const key of ['a', 'b', 'c']) fail(detector, key);
  assert.equal(detector.snapshot().count, 3, 'incremental/terminal replays are de-duplicated');

  detector.recordToolCompletion({ key: 'd', tool: 'bash', status: 'running', inputPreview: 'x' });
  assert.equal(detector.snapshot().count, 3, 'a still-running tool is not a completed call');

  detector.clear();
  assert.equal(detector.snapshot(), null, 'clear() drops the notice for effective progress');
});

test('the ring window is bounded, so a small window cannot claim a long run', () => {
  const small = createStuckDetector({ windowSize: 2 });
  for (let i = 0; i < 6; i += 1) fail(small, `w${i}`);
  assert.equal(small.snapshot(), null, 'a 2-entry window can never hold a 3-error run');
  assert.equal(normalizeSnippet('  a\\b  \n  c '), 'a/b c');
  assert.equal(normalizeSnippet('x'.repeat(500)).length, 160);
});

test('object-shaped MCP args and results compare by content, not by [object Object]', () => {
  const readObject = (detector, key, output) =>
    detector.recordToolCompletion({
      key,
      tool: 'mcp__fs__read',
      status: 'done',
      inputPreview: { path: 'src/a.mjs', offset: 1 },
      outputPreview: output,
    });

  // Four genuinely different reads used to stringify into the same `[object Object]` and fire.
  const distinct = createStuckDetector();
  for (let i = 0; i < 4; i += 1) readObject(distinct, `d${i}`, { content: `file ${i}` });
  assert.equal(distinct.snapshot(), null, 'distinct object results are progress');

  const identical = createStuckDetector();
  for (let i = 0; i < 4; i += 1) readObject(identical, `i${i}`, { content: 'same' });
  assert.equal(identical.snapshot().pattern, 'repeated_result');

  assert.equal(normalizeSnippet({ a: 1 }), '{"a":1}');
  const circular = { a: 1 };
  circular.self = circular;
  assert.equal(
    normalizeSnippet(circular),
    '[object Object]',
    'a cycle degrades instead of throwing'
  );
});

test('the seen-key memory is bounded, so a long job cannot grow it without limit', () => {
  const detector = createStuckDetector();
  for (let i = 0; i < 600; i += 1) read(detector, `f${i}`, `distinct output ${i}`);
  for (const key of ['e1', 'e2', 'e3']) fail(detector, key);
  assert.equal(detector.snapshot().pattern, 'repeated_error');

  // The oldest key was evicted, so replaying it enters the window again and clears the notice.
  read(detector, 'f0', 'distinct output 0');
  assert.equal(detector.snapshot(), null, 'the oldest completion key is forgotten');

  const recent = createStuckDetector();
  for (let i = 0; i < 600; i += 1) read(recent, `r${i}`, `distinct output ${i}`);
  for (const key of ['e1', 'e2', 'e3']) fail(recent, key);
  read(recent, 'r599', 'distinct output 599');
  assert.equal(
    recent.snapshot().pattern,
    'repeated_error',
    'the newest keys are still de-duplicated, so the notice survives the replay'
  );
});

test('the tracker splits transport liveness from effective progress', () => {
  const tracker = createActivityTracker();
  assert.equal(tracker.snapshot().last_progress_at, null);
  assert.equal(tracker.snapshot().stuck_notice, null);

  tracker.upsertActivity({ key: 't1', tool: 'bash', status: 'running', input: 'npm test' });
  const worked = tracker.snapshot();
  assert.ok(worked.last_progress_at, 'a real tool event is effective progress');

  tracker.setReconnecting(2, 'Reconnecting... 2/5 (EOF 502)');
  const reconnecting = tracker.snapshot();
  assert.equal(
    reconnecting.last_progress_at,
    worked.last_progress_at,
    'a reconnect refreshes the transport clock only, never the progress anchor'
  );
  assert.ok(
    Date.parse(reconnecting.last_event_at) >= Date.parse(worked.last_event_at),
    'the transport heartbeat still moves'
  );
});

// Wave 1: a 160-char preview of one long path made every page of it look like the same call.
const LONG_PATH = `src/${'deep/'.repeat(40)}Service.java`;

test('paged reads of one long path are distinct, so they never fire repeated_result', () => {
  const detector = createStuckDetector();
  for (let i = 0; i < 4; i += 1) {
    detector.recordToolCompletion({
      key: `page-${i}`,
      tool: 'read_file',
      status: 'done',
      // The offset sits past char 160, exactly where the old preview cut the arguments off.
      inputPreview: { path: LONG_PATH, offset: i * 400 + 1, limit: 400 },
      outputPreview: 'identical body preview',
    });
  }
  assert.equal(detector.snapshot(), null, 'four different offsets are not four identical calls');
});

test('alternating read and edit on one long path is progress, not ping_pong', () => {
  const detector = createStuckDetector();
  for (let i = 0; i < 6; i += 1) {
    const reads = i % 2 === 0;
    detector.recordToolCompletion({
      key: `s${i}`,
      tool: reads ? 'read_file' : 'apply_edits',
      status: 'done',
      inputPreview: reads
        ? `${LONG_PATH} offset ${i * 100 + 1} limit 100`
        : `${LONG_PATH} hunk ${i} @@ -${i},4 +${i},6 @@`,
      outputPreview: 'ok',
    });
  }
  assert.equal(detector.snapshot(), null, 'every side carries a different offset or hunk');
});

test('identical tool, input and full output still fire on every loop pattern', () => {
  const same = `${LONG_PATH} offset 1 limit 100`;
  const repeated = createStuckDetector();
  for (let i = 0; i < 4; i += 1) {
    repeated.recordToolCompletion({
      key: `r${i}`,
      tool: 'read_file',
      status: 'done',
      inputPreview: same,
      outputPreview: 'same body',
    });
  }
  assert.equal(repeated.snapshot().pattern, 'repeated_result');
  assert.equal(repeated.snapshot().count, 4);

  const sides = [`${LONG_PATH} offset 1`, `${LONG_PATH} offset 2`];
  const pingPong = createStuckDetector();
  for (let i = 0; i < 6; i += 1) {
    pingPong.recordToolCompletion({
      key: `p${i}`,
      tool: 'read_file',
      status: 'done',
      inputPreview: sides[i % 2],
      outputPreview: 'same body',
    });
  }
  assert.equal(pingPong.snapshot().pattern, 'ping_pong');
  assert.equal(pingPong.snapshot().count, 6);

  const errors = createStuckDetector();
  for (let i = 0; i < 3; i += 1) {
    errors.recordToolCompletion({
      key: `e${i}`,
      tool: 'read_file',
      status: 'error',
      inputPreview: same,
      outputPreview: 'same failure',
    });
  }
  assert.equal(errors.snapshot().pattern, 'repeated_error');
  assert.equal(errors.snapshot().count, 3);
});

test('a completion with no tool input is never accused of looping', () => {
  const calls = (detector, outputs, status = 'done') => {
    for (const [i, output] of outputs.entries()) {
      detector.recordToolCompletion({ key: `n${i}`, tool: 'bash', status, outputPreview: output });
    }
  };

  const repeated = createStuckDetector();
  calls(repeated, ['ok', 'ok', 'ok', 'ok']);
  assert.equal(repeated.snapshot(), null, 'the same "ok" from four unknown calls is not a loop');

  const pingPong = createStuckDetector();
  calls(pingPong, ['ok', 'fine', 'ok', 'fine', 'ok', 'fine']);
  assert.equal(pingPong.snapshot(), null, 'no input means no proof of a two-call alternation');

  const errors = createStuckDetector();
  calls(errors, ['boom', 'boom', 'boom'], 'error');
  assert.equal(errors.snapshot().pattern, 'repeated_error', 'a failure is specific without input');
});

test('the tracker exposes the loop notice and clears it on new files or replies', () => {
  const tracker = createActivityTracker();
  for (let i = 0; i < 3; i += 1) {
    tracker.upsertActivity({
      key: `loop-${i}`,
      tool: 'bash',
      status: 'error',
      input: 'npm test',
      output: 'TypeError: boom',
    });
  }
  let snap = tracker.snapshot();
  assert.equal(snap.stuck_notice.pattern, 'repeated_error');
  assert.equal(snap.stuck_notice.count, 3);
  assert.ok(
    snap.warnings.some((w) => w.startsWith('Possible loop detected (repeated_error, 3x on bash)')),
    'the loop is reported once as an advisory warning'
  );
  assert.notEqual(snap.live_state, 'stalled', 'the job keeps running: nothing is force-stalled');

  tracker.recordTouchedFile('src/a.mjs');
  assert.equal(tracker.snapshot().stuck_notice, null, 'a touched file clears the notice');

  for (let i = 3; i < 6; i += 1) {
    tracker.upsertActivity({
      key: `loop-${i}`,
      tool: 'bash',
      status: 'error',
      input: 'npm test',
      output: 'TypeError: boom',
    });
  }
  assert.ok(tracker.snapshot().stuck_notice, 'the loop is detected again');
  tracker.updateText({ key: 'text-1', text: 'Reporting a different outcome.' });
  assert.equal(tracker.snapshot().stuck_notice, null, 'a new reply clears the notice');
});

test('the tracker resolves a result-only completion from its call input', () => {
  const longPath = `src/${'nested/'.repeat(30)}Service.java`;
  const tracker = createActivityTracker();
  for (let i = 0; i < 4; i += 1) {
    // DSH/Claude/Grok shape: the call carries the input, the result repeats no input.
    tracker.upsertActivity({
      key: `call-${i}`,
      tool: 'read_file',
      status: 'running',
      input: `${longPath} offset ${i * 400 + 1}`,
    });
    tracker.upsertActivity({ key: `call-${i}`, tool: 'read_file', status: 'done', output: 'ok' });
  }
  assert.equal(tracker.snapshot().stuck_notice, null, 'four different pages are not a loop');

  // The same truly identical call four times is still a loop.
  for (let i = 4; i < 8; i += 1) {
    tracker.upsertActivity({
      key: `loop-${i}`,
      tool: 'read_file',
      status: 'running',
      input: 'src/a.mjs',
    });
    tracker.upsertActivity({ key: `loop-${i}`, tool: 'read_file', status: 'done', output: 'ok' });
  }
  assert.equal(tracker.snapshot().stuck_notice.pattern, 'repeated_result');
});

test('the stall clock follows effective progress, not transport liveness', () => {
  const state = { lastActivityAt: Date.parse('2026-12-09T00:20:00Z') };
  const progress = '2026-12-09T00:05:00Z';
  // Reconnects refresh only `last_event_at`, so the older progress anchor is the truthful clock.
  assert.equal(
    stallAnchorMs(state, { live_state: 'reconnecting', last_progress_at: progress }),
    Date.parse(progress)
  );
  assert.equal(
    stallAnchorMs(state, { live_state: 'thinking', last_progress_at: '2026-12-09T00:25:00Z' }),
    state.lastActivityAt,
    'the earlier of progress and activity wins while thinking'
  );
  // A 10 minute build is not a stall: a running tool keeps the plain activity clock.
  assert.equal(
    stallAnchorMs(state, { live_state: 'tool_running', last_progress_at: progress }),
    state.lastActivityAt
  );
  assert.equal(
    stallAnchorMs(state, { live_state: 'thinking', last_progress_at: null }),
    state.lastActivityAt,
    'a driver that never reports progress falls back to activity'
  );
});

test('heartbeat-only chunks keep one stall notice until actual progress resumes', () => {
  const now = Date.now();
  const state = {
    startedAt: now - 240_000,
    lastActivityAt: now - 2000,
    stallMs: 180_000,
    toolStallMs: 600_000,
  };
  const snapshot = {
    live_state: 'reconnecting',
    last_event_at: new Date(now - 2000).toISOString(),
    last_progress_at: new Date(now - 210_000).toISOString(),
  };
  const warnings = [];
  const read = (overrides = {}) => {
    const current = { ...snapshot, ...overrides };
    applyStallNotice(state, current, (message) => warnings.push(message));
    return current;
  };
  assert.equal(read().live_state, 'stalled');
  state.lastActivityAt = now;
  const heartbeat = new Date(now).toISOString();
  const next = read({ last_event_at: heartbeat });
  assert.equal(next.live_state, 'stalled');
  assert.equal(next.last_event_at, heartbeat);
  assert.equal(warnings.length, 1);
  assert.equal(
    read({ live_state: 'thinking', last_progress_at: heartbeat }).live_state,
    'thinking'
  );
  assert.equal(
    read({ last_progress_at: new Date(now - 190_000).toISOString() }).live_state,
    'stalled'
  );
  assert.equal(warnings.length, 2);
  state.lastActivityAt = now - 210_000;
  assert.equal(read({ live_state: 'tool_running' }).live_state, 'tool_running');
});

test('a reconnect storm before real progress still anchors on the execution start', () => {
  // Reconnects refresh `lastActivityAt` only, so without a fixed start a storm that never made
  // progress would postpone the stall notice forever.
  const startedAt = Date.parse('2026-12-09T00:00:00Z');
  const state = { startedAt, lastActivityAt: Date.parse('2026-12-09T00:04:00Z') };
  assert.equal(
    stallAnchorMs(state, { live_state: 'reconnecting', last_progress_at: null }),
    startedAt,
    'a reconnect-only job is measured from its start, not from its last heartbeat'
  );
  assert.equal(stallAnchorMs(state, { live_state: 'thinking', last_progress_at: null }), startedAt);
  assert.equal(
    stallAnchorMs(state, { live_state: 'reconnecting', last_progress_at: '2026-12-09T00:02:00Z' }),
    Date.parse('2026-12-09T00:02:00Z'),
    'a real progress anchor wins again as soon as one exists'
  );
});

test('boundSnapshot keeps the notice and the progress anchor inside 8 KiB', () => {
  const tracker = createActivityTracker();
  for (let i = 0; i < 3; i += 1) {
    tracker.upsertActivity({
      key: `big-${i}`,
      tool: 'bash',
      status: 'error',
      input: 'q'.repeat(4000),
      output: 'r'.repeat(4000),
    });
  }
  tracker.updateText({ key: 'text-1', text: 'z'.repeat(20000) });
  // Re-detect after the reply cleared it, so the bound snapshot carries both fields at once.
  for (let i = 3; i < 6; i += 1) {
    tracker.upsertActivity({
      key: `big-${i}`,
      tool: 'bash',
      status: 'error',
      input: 'q'.repeat(4000),
      output: 'r'.repeat(4000),
    });
  }
  const bounded = boundSnapshot({ ...tracker.snapshot(), job_id: 'loop-1' });
  const size = bytes(bounded);
  assert.ok(size + 1 <= 8192, `bounded snapshot must stay <= 8192, got ${size}`);
  assert.ok(bounded.last_progress_at);
  assert.equal(bounded.stuck_notice.pattern, 'repeated_error');
  assert.ok(bytes(bounded.stuck_notice) < 512, 'the notice itself stays tiny');
});
