import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_STALL_WARN_MS,
  DEFAULT_TOOL_STALL_WARN_MS,
  MAX_ADAPTIVE_STALL_MS,
  classifyStallSignal,
  findWaitEarlyExit,
  resolveStallThresholdMs,
} from '../../src/pending-decision.mjs';
import { applyConfigPatch } from '../../src/config-patch.mjs';
import { resolveStallTimeout } from '../../src/job-worker.mjs';
import { applyStallNotice } from '../../src/stream-worker.mjs';
import { boundSnapshot, bytes } from '../../src/observation.mjs';

const NOW = Date.parse('2026-12-18T12:00:00Z');
const ago = (ms) => new Date(NOW - ms).toISOString();
const job = { id: 'job-1', target: 'codex' };

// --- Priority resolution ---------------------------------------------------------------

test('resolveStallTimeout prefers CLI > defaults.<target> > timeouts.stall > null', () => {
  const config = { defaults: { codex: { stallTimeout: '15m' } }, timeouts: { stall: '10m' } };
  assert.equal(resolveStallTimeout({ cliValue: '5m', config, target: 'codex' }), '5m');
  assert.equal(resolveStallTimeout({ cliValue: 'none', config, target: 'codex' }), 'none');
  assert.equal(resolveStallTimeout({ cliValue: undefined, config, target: 'codex' }), '15m');
  assert.equal(
    resolveStallTimeout({
      cliValue: null,
      config: { timeouts: { stall: '10m' } },
      target: 'codex',
    }),
    '10m'
  );
  assert.equal(resolveStallTimeout({ cliValue: undefined, config: {}, target: 'codex' }), null);
});

test('resolveStallThresholdMs: env override is exact and bypasses effort scaling', () => {
  assert.equal(resolveStallThresholdMs({ env: {} }), DEFAULT_STALL_WARN_MS);
  assert.equal(
    resolveStallThresholdMs({
      env: { BRAID_STALL_WARN_MS: '45000' },
      stallTimeout: '10m',
      effort: 'max',
    }),
    45000
  );
  assert.equal(resolveStallThresholdMs({ env: { BRAID_STALL_WARN_MS: 'none' } }), 0);
  assert.equal(resolveStallThresholdMs({ env: { BRAID_STALL_WARN_MS: '0' } }), 0);
  // An empty env value is treated as unset and falls through to stallTimeout.
  assert.equal(
    resolveStallThresholdMs({ env: { BRAID_STALL_WARN_MS: '' }, stallTimeout: '10m' }),
    600_000
  );
});

test('resolveStallThresholdMs: parsing, effort multiplier and adaptive relaxation', () => {
  assert.equal(resolveStallThresholdMs({ stallTimeout: '10m', env: {} }), 600_000);
  assert.equal(resolveStallThresholdMs({ stallTimeout: 'none', env: {} }), 0);
  assert.equal(resolveStallThresholdMs({ stallTimeout: 300_000, env: {} }), 300_000);
  assert.equal(resolveStallThresholdMs({ stallTimeout: '10m', effort: 'high', env: {} }), 900_000);
  assert.equal(resolveStallThresholdMs({ stallTimeout: '10m', effort: 'max', env: {} }), 1_200_000);
  assert.equal(
    resolveStallThresholdMs({ stallTimeout: '10m', effort: 'xhigh', env: {} }),
    1_200_000
  );
  assert.equal(resolveStallThresholdMs({ stallTimeout: '10m', effort: 'low', env: {} }), 600_000);

  // p75 of [100k,120k,140k,160k] is 140k -> 140k * 2.5 = 350k relaxes the 60s base.
  assert.equal(
    resolveStallThresholdMs({
      stallTimeout: '1m',
      env: {},
      observedStepIntervalsMs: [100_000, 120_000, 140_000, 160_000],
    }),
    350_000
  );
  // A single sample is not enough; the base wins.
  assert.equal(
    resolveStallThresholdMs({ stallTimeout: '1m', env: {}, observedStepIntervalsMs: [500_000] }),
    60_000
  );
  // The adaptive window is capped at 30 minutes.
  assert.equal(
    resolveStallThresholdMs({
      stallTimeout: '1m',
      env: {},
      observedStepIntervalsMs: [10, 2_000_000],
    }),
    MAX_ADAPTIVE_STALL_MS
  );
});

// --- Config patch validation -----------------------------------------------------------

test('config patch validates defaults.<target>.stallTimeout and timeouts.stall', () => {
  const apply = (patch) => applyConfigPatch({}, patch);
  for (const value of ['5m', '10m', '15m', '300s', 'none']) {
    assert.equal(
      apply({ defaults: { codex: { stallTimeout: value } } }).defaults.codex.stallTimeout,
      value
    );
  }
  // `null` clears the key (and the now-empty group).
  assert.equal(apply({ defaults: { codex: { stallTimeout: null } } }).defaults, undefined);
  assert.throws(
    () => apply({ defaults: { codex: { stallTimeout: 'banana' } } }),
    /invalid defaults\.codex\.stallTimeout/u
  );
  assert.equal(apply({ timeouts: { stall: '10m' } }).timeouts.stall, '10m');
  assert.equal(apply({ timeouts: { stall: 'none' } }).timeouts.stall, 'none');
  assert.throws(() => apply({ timeouts: { stall: 'nope' } }), /invalid timeouts\.stall/u);
});

// --- Five-layer classification ---------------------------------------------------------

test('classifyStallSignal returns null on normal progress', () => {
  assert.equal(
    classifyStallSignal({
      job,
      snapshot: { live_state: 'thinking', last_progress_at: ago(1000) },
      effectiveStallMs: DEFAULT_STALL_WARN_MS,
      now: NOW,
    }),
    null
  );
});

test('classifyStallSignal layer 1: looping', () => {
  const signal = classifyStallSignal({
    job,
    snapshot: { live_state: 'tool_running', stuck_notice: { pattern: 'repeated_error' } },
    effectiveStallMs: DEFAULT_STALL_WARN_MS,
    now: NOW,
  });
  assert.equal(signal.kind, 'looping');
  assert.equal(signal.severity, 'hard');
});

test('classifyStallSignal layer 2: reconnect_loop', () => {
  const attempts = classifyStallSignal({
    job,
    snapshot: { live_state: 'reconnecting', reconnect_attempt: 3, last_progress_at: ago(1000) },
    effectiveStallMs: DEFAULT_STALL_WARN_MS,
    now: NOW,
  });
  assert.equal(attempts.kind, 'reconnect_loop');
  assert.equal(attempts.severity, 'hard');

  const bySilence = classifyStallSignal({
    job,
    snapshot: { live_state: 'reconnecting', reconnect_attempt: 1, last_progress_at: ago(200_000) },
    effectiveStallMs: DEFAULT_STALL_WARN_MS,
    now: NOW,
  });
  assert.equal(bySilence.kind, 'reconnect_loop');
});

test('classifyStallSignal layer 3: waiting_tool advisory -> warning -> hard', () => {
  const at = (ms) =>
    classifyStallSignal({
      job,
      snapshot: {
        live_state: 'tool_running',
        active_tool: { name: 'bash' },
        last_progress_at: ago(ms),
      },
      effectiveStallMs: DEFAULT_STALL_WARN_MS,
      toolStallMs: DEFAULT_TOOL_STALL_WARN_MS,
      now: NOW,
    });
  assert.equal(at(200_000).kind, 'waiting_tool');
  assert.equal(at(200_000).severity, 'advisory');
  assert.equal(at(650_000).severity, 'warning');
  assert.equal(at(1_300_000).severity, 'hard');
});

test('classifyStallSignal layer 5: slow_thinking (alive, cpu_delta_ms 0) is not hung', () => {
  const alive = { alive: true, descendant_count: 1, probed_at: new Date(NOW).toISOString() };
  const advisory = classifyStallSignal({
    job,
    snapshot: { live_state: 'thinking', last_progress_at: ago(200_000), cpu_delta_ms: 0 },
    effectiveStallMs: DEFAULT_STALL_WARN_MS,
    osProbe: alive,
    now: NOW,
  });
  assert.equal(advisory.kind, 'slow_thinking');
  assert.equal(advisory.severity, 'advisory');

  const warning = classifyStallSignal({
    job,
    snapshot: { live_state: 'responding', last_progress_at: ago(400_000), cpu_delta_ms: 0 },
    effectiveStallMs: DEFAULT_STALL_WARN_MS,
    osProbe: alive,
    now: NOW,
  });
  assert.equal(warning.kind, 'slow_thinking');
  assert.equal(warning.severity, 'warning');
  assert.notEqual(warning.kind, 'silent_suspect');
});

test('classifyStallSignal layer 4: silent_suspect on death or extreme silence', () => {
  const dead = classifyStallSignal({
    job,
    snapshot: {
      live_state: 'tool_running',
      active_tool: { name: 'bash' },
      last_progress_at: ago(1000),
    },
    effectiveStallMs: DEFAULT_STALL_WARN_MS,
    osProbe: { alive: false },
    now: NOW,
  });
  assert.equal(dead.kind, 'silent_suspect');
  assert.equal(dead.severity, 'hard');

  const silent = classifyStallSignal({
    job,
    snapshot: { live_state: 'thinking', last_progress_at: ago(1_000_000) },
    effectiveStallMs: DEFAULT_STALL_WARN_MS,
    now: NOW,
  });
  assert.equal(silent.kind, 'silent_suspect');
});

// --- findWaitEarlyExit ownsWorker behaviour --------------------------------------------

test('findWaitEarlyExit: ownsWorker suppresses advisory slow_thinking/waiting_tool', () => {
  const slow = { live_state: 'stalled', last_progress_at: ago(200_000) };
  assert.equal(
    findWaitEarlyExit(job, slow, { stallMs: DEFAULT_STALL_WARN_MS, ownsWorker: true, now: NOW }),
    null
  );
  assert.equal(
    findWaitEarlyExit(job, slow, { stallMs: DEFAULT_STALL_WARN_MS, ownsWorker: false, now: NOW })
      .reason,
    'stalled'
  );

  const toolWait = {
    live_state: 'stalled',
    active_tool: { name: 'bash' },
    last_progress_at: ago(650_000),
  };
  assert.equal(
    findWaitEarlyExit(job, toolWait, {
      stallMs: DEFAULT_STALL_WARN_MS,
      ownsWorker: true,
      now: NOW,
    }),
    null
  );
  assert.equal(
    findWaitEarlyExit(job, toolWait, {
      stallMs: DEFAULT_STALL_WARN_MS,
      ownsWorker: false,
      now: NOW,
    }).reason,
    'stalled'
  );
});

test('findWaitEarlyExit still early-exits on hard signals when ownsWorker is true', () => {
  assert.equal(
    findWaitEarlyExit(
      job,
      { pending_decision: { kind: 'option', summary: 'Pick', options: [] } },
      { ownsWorker: true }
    ).reason,
    'pending_decision'
  );
  assert.equal(
    findWaitEarlyExit(job, { stuck_notice: { pattern: 'x', count: 3 } }, { ownsWorker: true })
      .reason,
    'stuck_notice'
  );
  assert.equal(
    findWaitEarlyExit(
      job,
      { live_state: 'reconnecting', reconnect_attempt: 3, last_progress_at: ago(1000) },
      { ownsWorker: true, stallMs: DEFAULT_STALL_WARN_MS, now: NOW }
    ).reason,
    'reconnect_loop'
  );
  assert.equal(
    findWaitEarlyExit(
      job,
      { live_state: 'thinking', last_progress_at: ago(1_000_000) },
      { ownsWorker: true, stallMs: DEFAULT_STALL_WARN_MS, now: NOW }
    ).reason,
    'silent_suspect'
  );
});

// --- Escalated OS probe ----------------------------------------------------------------

test('escalated OS probe: zero probes before threshold, >=60s throttle after', () => {
  const state = {
    lastActivityAt: Date.now(),
    stallMs: DEFAULT_STALL_WARN_MS,
    toolStallMs: DEFAULT_TOOL_STALL_WARN_MS,
    stepIntervalsMs: [],
    lastProgressAtMs: null,
    lastOsProbeAt: 0,
    lastOsProbe: null,
    lastStallSignalKey: '',
    job,
    child: { pid: process.pid },
  };
  const procTracker = { getKnown: () => [{}, {}, {}] };
  const warn = () => {};

  applyStallNotice(
    state,
    { live_state: 'thinking', last_progress_at: new Date().toISOString() },
    warn,
    { procTracker }
  );
  assert.equal(state.lastOsProbe, null, 'no OS probe during normal progress');
  assert.equal(state.lastOsProbeAt, 0);

  applyStallNotice(
    state,
    { live_state: 'thinking', last_progress_at: new Date(Date.now() - 200_000).toISOString() },
    warn,
    { procTracker }
  );
  assert.ok(state.lastOsProbe, 'one zero-subprocess probe once blocked');
  assert.equal(state.lastOsProbe.alive, true);
  assert.equal(state.lastOsProbe.descendant_count, 3);
  assert.match(state.lastOsProbe.probed_at, /^\d{4}-\d\d-\d\dT/u);
  const firstProbe = state.lastOsProbe.probed_at;

  applyStallNotice(
    state,
    { live_state: 'thinking', last_progress_at: new Date(Date.now() - 200_001).toISOString() },
    warn,
    { procTracker }
  );
  assert.equal(state.lastOsProbe.probed_at, firstProbe, 'probes are throttled to one per minute');
});

// --- observe byte budget ---------------------------------------------------------------

test('observe payload with a stall_signal stays strictly within 8 KiB', () => {
  const bounded = boundSnapshot({
    job_id: 'probe-1',
    target: 'codex',
    live_state: 'thinking',
    stall_signal: {
      kind: 'slow_thinking',
      severity: 'advisory',
      silence_seconds: 250,
      threshold_seconds: 180,
      evidence: 'e'.repeat(20_000),
      os_probe: { alive: true, descendant_count: 2, probed_at: new Date().toISOString() },
    },
    step_intervals_ms: [1000, 2000, 3000, 4000, 5000, 6000, 7000, 8000],
    latest_text: { text: 'x'.repeat(4000) },
    recent_activities: Array.from({ length: 5 }, () => ({ summary: 'y'.repeat(400) })),
  });
  assert.ok(bytes(bounded) + 1 <= 8192, `observe body was ${bytes(bounded)} bytes`);
  assert.equal(bounded.stall_signal.kind, 'slow_thinking', 'the signal itself is never dropped');
});
