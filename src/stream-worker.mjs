import fs from 'node:fs';
import { spawn } from 'node:child_process';
import { createParser, excerpt, boundSnapshot } from './observation.mjs';
import {
  DEFAULT_TOOL_STALL_WARN_MS,
  classifyStallSignal,
  resolveStallThresholdMs,
  stallWarnThresholdMs,
} from './pending-decision.mjs';
import { replaceFile } from './state-lock.mjs';
import {
  isInspectionUnavailable,
  matchesProcessIdentity,
  processTable,
  stopExecution,
  tree,
} from './process-tree.mjs';

export {
  bornAfterParent,
  parseBorn,
  parseWindowsProcessTable,
  processIdentity,
  processTable,
  signalGroup,
  stopExecution,
  tree,
  windowsProcessTable,
} from './process-tree.mjs';

export function atomicJSON(file, value) {
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(value) + '\n');
  replaceFile(tmp, file);
}

// A harness that already delivered its final protocol event may linger on teardown: a short
// grace after that event cleans the process tree instead of waiting forever.
const DEFAULT_POST_COMPLETION_GRACE_MS = 15_000;

function resolvePostCompletionGraceMs(opts) {
  const raw = opts.postCompletionGraceMs ?? Number(process.env.BRAID_POST_COMPLETION_GRACE_MS);
  return Number.isFinite(raw) && raw >= 0 ? raw : DEFAULT_POST_COMPLETION_GRACE_MS;
}

function createDescendantTracker(getChildPid) {
  let root = null;
  const tracked = new Map();
  const track = () => {
    const rows = processTable();
    if (!rows) return null;
    for (const [pid, old] of tracked) {
      if (!rows.some((row) => row.pid === pid && row.born === old.born)) tracked.delete(pid);
    }
    const childPid = getChildPid();
    if (!root && childPid) root = rows.find((row) => row.pid === childPid) || null;
    if (matchesProcessIdentity(rows, root)) {
      for (const row of tree(root.pid, rows)) tracked.set(row.pid, row);
    }
    if (root && !rows.some((row) => row.pid === root.pid && row.born !== root.born)) {
      for (const row of rows) {
        if (row.pid !== root.pid && row.group === root.pid) tracked.set(row.pid, row);
      }
    }
    return rows;
  };
  return {
    track,
    getRoot: () => root,
    getKnown: () => [...tracked.values()],
  };
}

async function drainChildStreams(child, closed, session, displayName) {
  let drainTimer;
  const drained = await Promise.race([
    closed.then(() => true),
    new Promise((resolve) => {
      drainTimer = setTimeout(() => resolve(false), 500);
    }),
  ]);
  clearTimeout(drainTimer);
  if (!drained) {
    session.warn(
      `${displayName} exited but inherited output pipes did not close; output drain was bounded.`
    );
    child.stdout.destroy();
    child.stderr.destroy();
  }
}

function buildMissingResultError({ driver, job, outcome, stdoutTail, stderr, native }) {
  let message =
    `${driver.id} did not return a parseable JSON result ` +
    `(exit ${outcome.exit}, signal ${outcome.killedSignal || 'none'}). ` +
    `stdout: see ${job.events_file}\nstderr: ${stderr || '(empty)'}`;
  if (/operation not permitted/i.test(stderr)) {
    message +=
      '\nThis looks like a harness command sandbox blocking the target CLI. ' +
      'Run unsandboxed or via the braid MCP wrapper.';
  }
  return Object.assign(new Error(message), {
    reason: 'missing_result',
    diagnosticText: `${stdoutTail}\n${stderr}`,
    native,
  });
}

/**
 * Resolve a stop reason. Only a `hard_timeout` whose turn actually completed is delivered
 * (e.g. the child hung during teardown); a mid-turn narration fragment never becomes `done`.
 */
function applyStopReason({ reason, finalized, session, stderr }) {
  const hasCompletedResponse =
    finalized.completed !== false &&
    typeof finalized.payload?.response === 'string' &&
    Boolean(finalized.payload.response.trim());
  if (reason === 'post_completion_grace') {
    // A native terminal error still owns the outcome.
    if (finalized.streamFailure) return stderr;
    if (!hasCompletedResponse) {
      throw Object.assign(
        new Error('Target process lingered without delivering a complete response.'),
        { reason: 'missing_result', native: finalized.native }
      );
    }
    const warning =
      'Target process lingered after delivering its final response; cleaned up process tree.';
    session.warn(warning);
    process.stderr.write(`braid warning: ${warning}\n`);
    return `${stderr}\n${warning}`.trim();
  }
  if (reason === 'hard_timeout' && hasCompletedResponse) {
    const warning =
      'Worker hard execution limit reached after a response was received; ' +
      'delivering the response with a cleanup warning.';
    session.warn(warning);
    process.stderr.write(`braid warning: ${warning}\n`);
    return `${stderr}\n${warning}`.trim();
  }
  if (reason) {
    const msg =
      reason === 'hard_timeout' ? 'Worker hard execution limit reached.' : 'Execution canceled.';
    throw Object.assign(new Error(msg), { reason, native: finalized.native });
  }
  return stderr;
}

function incompleteCrashError({ driver, outcome, stderr, stdoutTail, native }) {
  const how = `exit ${outcome.exit ?? 'none'}, signal ${outcome.killedSignal || 'none'}`;
  return Object.assign(
    new Error(
      `${driver.id} ended before completing the turn (${how}); mid-turn output was discarded.` +
        (stderr ? `\nstderr: ${excerpt(stderr, 512).text}` : '')
    ),
    { reason: 'target_error', diagnosticText: `${stdoutTail}\n${stderr}`, native }
  );
}

function evaluateFinalizedStream({
  driver,
  binary,
  job,
  session,
  finalized,
  outcome,
  reason,
  spawnError,
  streamError,
  stdoutTail,
  stderr,
}) {
  if (streamError)
    throw Object.assign(streamError, { reason: 'stream_error', native: finalized.native });

  const nextStderr = applyStopReason({ reason, finalized, session, stderr });
  if (spawnError) {
    const hint = spawnError.code === 'ENOENT' ? `\n${driver.installHint || ''}` : '';
    throw Object.assign(
      new Error(`failed to launch ${driver.id} (${binary}): ${spawnError.message}${hint}`),
      {
        reason: 'launch_error',
        native: finalized.native,
      }
    );
  }
  if (finalized.streamFailure) {
    throw Object.assign(new Error(finalized.streamFailure), {
      reason: 'target_error',
      diagnosticText: `${stdoutTail}\n${nextStderr}`,
      native: finalized.native,
    });
  }
  // Defensive: a driver that never emitted a terminal event but returned mid-turn narration
  // must not be reported as `done` just because the payload was non-empty.
  if (isIncompleteCrash(finalized, outcome, reason)) {
    throw incompleteCrashError({
      driver,
      outcome,
      stderr: nextStderr,
      stdoutTail,
      native: finalized.native,
    });
  }
  if (!finalized.payload) {
    throw buildMissingResultError({
      driver,
      job,
      outcome,
      stdoutTail,
      stderr: nextStderr,
      native: finalized.native,
    });
  }

  return {
    payload: finalized.payload,
    stderr: nextStderr,
    exit: outcome.exit ?? 1,
    observationWarnings: session.snapshot().warnings,
    native: finalized.native,
  };
}

function isIncompleteCrash(finalized, outcome, reason) {
  return (
    !reason &&
    finalized.completed === false &&
    (outcome.exit !== 0 || Boolean(outcome.killedSignal))
  );
}

function spawnTargetChild(binary, args, { cwd, env, stdinText, windowsVerbatimArguments = false }) {
  const child = spawn(binary, args, {
    cwd,
    env,
    detached: process.platform !== 'win32',
    windowsHide: true,
    windowsVerbatimArguments: Boolean(windowsVerbatimArguments),
    stdio: [stdinText !== null ? 'pipe' : 'ignore', 'pipe', 'pipe'],
  });
  if (stdinText !== null && child.stdin) {
    child.stdin.on('error', () => {});
    child.stdin.end(stdinText, 'utf8');
  }
  return child;
}

function createStreamLifecycle({ job, driver, session, procTracker, state }) {
  const publish = (checkOnly = false) => {
    const snapshot = session.snapshot();
    const changed = applyStallNotice(state, snapshot, session.warn, { procTracker });
    if (checkOnly && !changed) return;
    if (changed) snapshot.warnings = session.snapshot().warnings;
    state.lastPublish = Date.now();
    atomicJSON(
      job.progress_file,
      boundSnapshot({ job_id: job.id, target: driver.id, ...snapshot })
    );
  };
  const cleanup = async (initialRows = null) => {
    if (
      !procTracker.getRoot() &&
      state.child?.exitCode === null &&
      state.child.signalCode === null
    ) {
      state.child.kill('SIGTERM');
    }
    let rows = initialRows;
    const table = () => {
      const first = rows;
      rows = null;
      return first || processTable();
    };
    await stopExecution(procTracker.getRoot(), procTracker.getKnown(), table);
    if (state.child?.exitCode === null && state.child.signalCode === null)
      state.child.kill('SIGKILL');
  };
  const stop = (why) => {
    if (why === 'canceled') state.reason = why;
    if (state.stopping) return;
    state.reason = why;
    clearTimeout(state.postCompletionTimer);
    clearInterval(state.trackingTimer);
    state.stopping = cleanup(procTracker.track());
  };
  const safely = (action) => {
    try {
      action();
    } catch (error) {
      state.streamError ||= error;
      stop('stream_error');
    }
  };
  return { publish, cleanup, stop, abort: () => stop('canceled'), safely };
}

function armPostCompletionGrace(ctx) {
  const { state, session, stop } = ctx;
  if (state.postCompletionTimer || state.stopping) return;
  // `isTurnCompleted()` means the turn's terminal event arrived (a native terminal error also
  // ends the turn): the grace only bounds teardown and never turns a failure into `done`.
  if (!session.isTurnCompleted?.()) return;
  state.postCompletionTimer = setTimeout(
    () => stop('post_completion_grace'),
    state.postCompletionGraceMs
  );
}

// Harnesses that emit no native timestamp still need an arrival time on every NDJSON record.
const STAMP_KEYS = ['ts', 'timestamp', 'time', 'braid_ts'];

function hasNativeTimestamp(event) {
  return STAMP_KEYS.some((key) => event[key] !== undefined && event[key] !== null);
}

function stampLine(line) {
  const trimmed = line.trim();
  if (!trimmed) return line;
  let event;
  try {
    event = JSON.parse(trimmed);
  } catch {
    return line;
  }
  if (!event || typeof event !== 'object' || Array.isArray(event) || hasNativeTimestamp(event)) {
    return line;
  }
  return JSON.stringify({ ...event, braid_ts: new Date().toISOString() });
}

// Complete JSON object lines get `braid_ts`; partial lines stay buffered until their newline or
// stream end. The `event` handed to `session.acceptEvent` is parsed from the untouched chunk.
function createBraidStampWriter(rawFd) {
  let pending = '';
  const writeLine = (line, addNewline) => {
    const stamped = stampLine(line.endsWith('\r') ? line.slice(0, -1) : line);
    fs.writeSync(rawFd, addNewline ? `${stamped}\n` : stamped);
  };
  return {
    write(chunk) {
      pending += chunk.toString('utf8');
      let index = pending.indexOf('\n');
      while (index !== -1) {
        const line = pending.slice(0, index);
        pending = pending.slice(index + 1);
        if (line.length === 0) fs.writeSync(rawFd, '\n');
        else writeLine(line, true);
        index = pending.indexOf('\n');
      }
    },
    end() {
      if (pending.length > 0) writeLine(pending, false);
      pending = '';
    },
  };
}

function wireChildOutputPipes({
  child,
  rawFd,
  session,
  procTracker,
  state,
  publish,
  safely,
  stop,
}) {
  const stampWriter = createBraidStampWriter(rawFd);
  const parser = createParser(
    (event) => {
      if (session.acceptEvent(event) && state.child?.exitCode === null) procTracker.track();
      if (Date.now() - state.lastPublish >= 100) publish();
      else if (!state.publishTimer) {
        state.publishTimer = setTimeout(() => {
          state.publishTimer = null;
          safely(publish);
        }, 100);
      }
      armPostCompletionGrace({ state, session, stop });
    },
    session.warn,
    64 * 1024 * 1024
  );
  child.stdout.on('data', (chunk) =>
    safely(() => {
      state.lastActivityAt = Date.now();
      stampWriter.write(chunk);
      state.stdoutTail = excerpt(state.stdoutTail + chunk.toString('utf8'), 8192, true).text;
      parser.write(chunk);
    })
  );
  child.stderr.on('data', (chunk) =>
    safely(() => {
      state.lastActivityAt = Date.now();
      process.stderr.write(chunk);
      session.writeStderr(chunk);
      state.stderr = excerpt(state.stderr + chunk.toString('utf8'), 8192, true).text;
    })
  );
  return { parser, stampWriter };
}

function createStreamState() {
  return {
    exitCode: null,
    stderr: '',
    stdoutTail: '',
    lastPublish: 0,
    startedAt: 0,
    lastActivityAt: Date.now(),
    stallAnchor: null,
    stallMs: stallWarnThresholdMs(),
    toolStallMs: Number(process.env.BRAID_TOOL_STALL_WARN_MS) || 600_000,
    stallTimeout: undefined,
    effort: null,
    stepIntervalsMs: [],
    lastProgressAtMs: null,
    lastOsProbeAt: 0,
    lastOsProbe: null,
    lastStallSignalKey: '',
    job: null,
    child: null,
    deadline: null,
    postCompletionTimer: null,
    postCompletionGraceMs: DEFAULT_POST_COMPLETION_GRACE_MS,
    publishTimer: null,
    trackingTimer: null,
    stopping: null,
    reason: null,
    spawnError: null,
    streamError: null,
  };
}

function observeChildLifecycle(child, state) {
  const exited = new Promise((resolve) => {
    child.once('error', (error) => {
      state.spawnError = error;
      resolve({ exit: null, killedSignal: null });
    });
    child.once('exit', (exit, killedSignal) => resolve({ exit, killedSignal }));
  });
  const closed = new Promise((resolve) => child.once('close', resolve));
  return { exited, closed };
}

/**
 * A tool that legitimately runs for minutes (a build, a test suite) must not inherit the short
 * thinking stall window: the active threshold follows the live state, not just the wall clock.
 */
export function activeStallThreshold(snapshot, stallMs, toolStallMs) {
  const isTool =
    snapshot?.live_state === 'tool_running' ||
    (snapshot?.live_state === 'stalled' && Boolean(snapshot?.active_tool));
  return isTool ? toolStallMs : stallMs;
}

/**
 * Silence is measured from the last *effective* progress, not from the last byte received:
 * a reconnect storm refreshes `last_event_at` only, so it must never mask a silent loop.
 * A running tool keeps the plain activity clock — a 10 minute build is not a stall.
 */
export function stallAnchorMs(state, snapshot) {
  const stateName = snapshot?.live_state;
  if (stateName !== 'thinking' && stateName !== 'reconnecting') return state.lastActivityAt;
  const progressMs = Date.parse(snapshot?.last_progress_at || '');
  // Before the first effective progress a reconnect storm only refreshes activity, so the fixed
  // execution start is the anchor that lets such a storm still trip the stall notice.
  const anchor = Number.isFinite(progressMs) ? progressMs : state.startedAt || state.lastActivityAt;
  return stateName === 'reconnecting' ? anchor : Math.min(anchor, state.lastActivityAt);
}

// The base (thinking) window comes from `resolveStallThresholdMs` once the worker knows its
// per-job `stallTimeout` / `effort` / observed pace; plain `state` objects (unit tests) keep the
// static `state.stallMs` fallback.
function resolveStateStallMs(state) {
  if (state.stallTimeout !== undefined) {
    return resolveStallThresholdMs({
      stallTimeout: state.stallTimeout,
      effort: state.effort || null,
      observedStepIntervalsMs: state.stepIntervalsMs || [],
    });
  }
  return state.stallMs;
}

// Ring buffer of the last 8 intervals between consecutive effective-progress timestamps.
function recordStepInterval(state, snapshot) {
  if (!Array.isArray(state.stepIntervalsMs)) return;
  const progressMs = Date.parse(snapshot?.last_progress_at || '');
  if (!Number.isFinite(progressMs)) return;
  if (state.lastProgressAtMs === null || state.lastProgressAtMs === undefined) {
    state.lastProgressAtMs = progressMs;
    return;
  }
  if (progressMs > state.lastProgressAtMs) {
    const delta = progressMs - state.lastProgressAtMs;
    if (delta > 0) {
      state.stepIntervalsMs.push(delta);
      if (state.stepIntervalsMs.length > 8) state.stepIntervalsMs.shift();
    }
    state.lastProgressAtMs = progressMs;
  } else if (progressMs < state.lastProgressAtMs) {
    state.lastProgressAtMs = progressMs;
  }
}

// Zero-subprocess OS probe: `process.kill(pid, 0)` plus the descendant count already tracked by
// `procTracker`. Throttled to one probe per minute while blocked; never runs during progress.
function maybeProbeOs(state, procTracker) {
  const now = Date.now();
  if (now - (state.lastOsProbeAt || 0) < 60_000) return;
  state.lastOsProbeAt = now;
  const pid = state.child?.pid;
  let alive = true;
  if (pid) {
    try {
      process.kill(pid, 0);
    } catch (err) {
      alive = err?.code === 'ESRCH' ? false : true;
    }
  }
  let descendantCount;
  try {
    descendantCount = procTracker?.getKnown?.().length ?? 0;
  } catch {
    descendantCount = 0;
  }
  state.lastOsProbe = {
    alive,
    descendant_count: descendantCount,
    probed_at: new Date().toISOString(),
  };
}

// 只标记对外快照，保留驱动的原始状态和两条时钟。持续重连共用同一个进度锚点。
export function applyStallNotice(state, snapshot, warn, extra = {}) {
  recordStepInterval(state, snapshot);
  const anchor = stallAnchorMs(state, snapshot);
  const baseThreshold = resolveStateStallMs(state);
  const threshold = activeStallThreshold(snapshot, baseThreshold, state.toolStallMs);
  const blocked = threshold > 0 && Date.now() - anchor >= threshold && !state.stopping;
  const previous = state.stallAnchor;
  state.stallAnchor = blocked ? anchor : null;

  // Classify against the driver's own live state (a blocked reconnect must still read
  // `reconnecting` for the reconnect-loop layer) before `stalled` masks it for display.
  const reconnecting = snapshot?.live_state === 'reconnecting';
  const stuck = Boolean(snapshot?.stuck_notice);
  if (blocked) maybeProbeOs(state, extra.procTracker);
  else state.lastOsProbe = null;

  if (blocked || reconnecting || stuck) {
    snapshot.stall_signal = classifyStallSignal({
      job: state.job || { stall_timeout: state.stallTimeout, effort: state.effort },
      snapshot,
      effectiveStallMs: baseThreshold,
      toolStallMs: state.toolStallMs ?? DEFAULT_TOOL_STALL_WARN_MS,
      osProbe: state.lastOsProbe,
      now: Date.now(),
    });
  } else {
    snapshot.stall_signal = null;
  }
  if (blocked) snapshot.live_state = 'stalled';
  if (Array.isArray(state.stepIntervalsMs) && state.stepIntervalsMs.length > 0) {
    snapshot.step_intervals_ms = state.stepIntervalsMs.slice(-8);
  }

  const signal = snapshot.stall_signal;
  const signalKey = signal
    ? `${signal.kind}:${signal.severity}:${signal.os_probe?.probed_at || ''}`
    : '';
  const signalChanged = signalKey !== state.lastStallSignalKey;
  state.lastStallSignalKey = signalKey;

  if (state.stallAnchor === previous && !signalChanged) return false;
  if (blocked)
    warn(`No effective progress for ${Math.round(threshold / 1000)}s (advisory stall notice).`);
  return true;
}

function startChildTracking(opts, ctx, rawFd, budget) {
  const { binary, args, stdinText = null, cwd, env = process.env, update, signal } = opts;
  const { state, procTracker, abort, stop } = ctx;
  state.child = spawnTargetChild(binary, args, {
    cwd,
    env,
    stdinText,
    windowsVerbatimArguments: opts.windowsVerbatimArguments,
  });
  const lifecycle = observeChildLifecycle(state.child, state);
  const { parser, stampWriter } = wireChildOutputPipes({ child: state.child, rawFd, ...ctx });
  procTracker.track();
  state.trackingTimer = setInterval(
    () => {
      procTracker.track();
      ctx.safely(() => {
        ctx.publish(true);
        armPostCompletionGrace(ctx);
      });
    },
    process.platform === 'win32' ? 5000 : 1000
  );
  const startedAt = Date.now();
  state.startedAt = startedAt;
  // `none` (or any non-finite budget) means no wall clock: no deadline record, no timer.
  const wallMs = Number.isFinite(budget) && budget > 0 ? budget : null;
  const hardDeadline = wallMs === null ? null : startedAt + wallMs;
  update({
    target_pid: state.child.pid,
    execution_started_at: new Date(startedAt).toISOString(),
    hard_deadline_at: hardDeadline === null ? null : new Date(hardDeadline).toISOString(),
  });
  signal.addEventListener('abort', abort, { once: true });
  if (signal.aborted) abort();
  if (hardDeadline !== null) {
    state.deadline = setTimeout(() => stop('hard_timeout'), Math.max(0, hardDeadline - Date.now()));
  }
  return { ...lifecycle, parser, stampWriter };
}

async function finishChildExecution(opts, ctx, { exited, closed, parser, stampWriter }) {
  const { driver, binary, job } = opts;
  const { state, session, procTracker, publish, cleanup, safely } = ctx;
  const outcome = await exited;
  state.exitCode = outcome.exit;
  clearTimeout(state.deadline);
  clearTimeout(state.postCompletionTimer);
  clearInterval(state.trackingTimer);
  if (!state.stopping) state.stopping = cleanup(procTracker.track());
  await state.stopping;
  await drainChildStreams(state.child, closed, session, driver.displayName);
  safely(() => {
    parser.end();
    stampWriter.end();
  });
  const finalized = session.finalize(state.exitCode, {
    reason: state.reason,
    killedSignal: outcome.killedSignal,
  });
  clearTimeout(state.publishTimer);
  if (isInspectionUnavailable()) {
    session.warn(
      'Process-tree inspection unavailable; ' +
        'verify descendant cleanup from the original unsandboxed context.'
    );
  }
  publish();
  return evaluateFinalizedStream({ ...state, driver, binary, job, session, finalized, outcome });
}

/**
 * Execute a target harness CLI in a detached process group, streaming NDJSON
 * events through `driver.createStreamSession` while tracking descendant PIDs.
 */
export async function runStreaming(opts) {
  const { driver, job, budget, signal, conversation } = opts;
  const rawFd = fs.openSync(job.events_file, 'a');
  const session = driver.createStreamSession({ onConversation: conversation });
  const state = createStreamState();
  state.postCompletionGraceMs = resolvePostCompletionGraceMs(opts);
  state.stallTimeout = opts.stallTimeout ?? job.stall_timeout ?? null;
  state.effort = opts.effort || job.effort || null;
  state.job = job;
  const procTracker = createDescendantTracker(() => state.child?.pid);
  const life = createStreamLifecycle({ job, driver, session, procTracker, state });
  const ctx = { state, session, procTracker, ...life };

  try {
    life.publish();
    const { exited, closed, parser, stampWriter } = startChildTracking(opts, ctx, rawFd, budget);
    return await finishChildExecution(opts, ctx, { exited, closed, parser, stampWriter });
  } catch (error) {
    if (!state.stopping && state.child?.pid) await life.cleanup();
    if (!error.native) {
      try {
        error.native = session.finalize(state.exitCode).native;
      } catch {}
    }
    throw error;
  } finally {
    clearInterval(state.trackingTimer);
    clearTimeout(state.deadline);
    clearTimeout(state.postCompletionTimer);
    clearTimeout(state.publishTimer);
    signal.removeEventListener('abort', life.abort);
    fs.closeSync(rawFd);
  }
}
