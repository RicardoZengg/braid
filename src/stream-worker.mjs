import fs from 'node:fs';
import { spawn } from 'node:child_process';
import { DEFAULT_CANCEL_GRACE_MS } from './cli-args.mjs';
import { invokeNativeRuntimeOp } from './native-core.mjs';
import { createParser, excerpt, boundSnapshot } from './observation.mjs';
import {
  DEFAULT_TOOL_STALL_WARN_MS,
  classifyStallSignal,
  resolveStallThresholdMs,
  stallWarnThresholdMs,
} from './pending-decision.mjs';
import { replaceFile } from './state-lock.mjs';
import { prepareWindowsJob } from './win-job.mjs';
import {
  isInspectionUnavailable,
  createExecutionTree,
  createProcessProbeScheduler,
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
const START_SAMPLE_DELAY_MS = 250;

function resolvePostCompletionGraceMs(opts) {
  const raw = opts.postCompletionGraceMs ?? Number(process.env.BRAID_POST_COMPLETION_GRACE_MS);
  return Number.isFinite(raw) && raw >= 0 ? raw : DEFAULT_POST_COMPLETION_GRACE_MS;
}

function createDescendantTracker(state, opts, session, safely) {
  const { processProbe, update, watchProcessStarts, platform = process.platform } = opts;
  const windows = platform === 'win32';
  let lastRound = 0;
  const record = (result, options) => {
    if (state.stopping || options.priority === 'cleanup' || result?.status === 'canceled') return;
    if (state.hardDeadline !== null && Date.now() >= state.hardDeadline) return;
    if (
      options.sampleRound <= lastRound ||
      (result?.sample_round != null && result.sample_round !== options.sampleRound)
    )
      return;
    lastRound = options.sampleRound;
    if (result?.status === 'failure' || result?.status === 'timeout') {
      session.warn(
        `Process-tree inspection unavailable (${result.source || 'probe'}: ${result.reason}).`
      );
      return;
    }
    const rows = Array.isArray(result) ? result : result?.rows;
    if (
      !Array.isArray(rows) ||
      (result.purpose && result.purpose !== 'tree') ||
      result.exit_confirmed === false
    )
      return;
    const tree = state.tree;
    const prior = tree.getRoot();
    tree.sample(rows);
    opts.observeOwner?.(rows);
    if (!prior && tree.getRoot()) {
      update({ ...state.launch, target_identity: tree.getRoot() });
    }
  };
  const scheduler = createProcessProbeScheduler({
    probe: processProbe,
    onResult: (result, options) => safely(() => record(result, options)),
  });
  const track = () => {
    if (!state.stopping && state.child.exitCode === null && state.child.signalCode === null)
      void scheduler.request({ deadlineAt: state.hardDeadline });
  };
  let delayed;
  let subscription;
  let ready = false;
  let revision = 0;
  const schedule = () => {
    // 同批活动共享首个开始时间。持续到达的新活动不能把补采无限推迟。
    if (!ready || delayed || state.stopping) return;
    delayed = setTimeout(() => {
      delayed = null;
      track();
    }, START_SAMPLE_DELAY_MS);
  };
  const stopTracking = () => {
    clearTimeout(delayed);
    ready = false;
    subscription?.abort();
  };
  function start() {
    if (state.windowsJob) return;
    // 通知只触发取表，不提供归属。订阅跟随 signal 释放，提前结束时恢复原调度。
    if (windows && watchProcessStarts) {
      subscription = new AbortController();
      const { signal } = subscription;
      let launching = true;
      const onLoss = () => {
        if (signal.aborted) return;
        const gap = ready;
        ready = false;
        clearTimeout(delayed);
        subscription.abort();
        if (gap && !launching) track();
      };
      try {
        const watching = watchProcessStarts({
          pid: state.child.pid,
          signal,
          onReady() {
            if (signal.aborted || ready) return;
            ready = true;
            // 异步订阅就绪后补一次，覆盖首次快照与订阅之间的空窗。
            if (!launching) track();
          },
          onStart: schedule,
          onLoss,
        });
        watching?.then(onLoss, onLoss);
      } catch {
        onLoss();
      }
      launching = false;
    }
    track();
  }
  return {
    start,
    onTick() {
      // P03：未订阅、尚未就绪或通知丢失时保留 07-3 的原频率。
      if (!ready && !state.windowsJob) track();
    },
    onActivity() {
      if (!ready || state.postCompletionTimer) return;
      const current = session.toolStartRevision?.() ?? 0;
      if (current === revision) return;
      revision = current;
      schedule();
    },
    onTerminal() {
      clearTimeout(delayed);
      delayed = null;
      if (windows && !state.windowsJob && (ready || !state.tree.getRoot())) track();
    },
    getKnown: () => state.tree?.getKnown() || [],
    async cleanup() {
      stopTracking();
      const deadlineAt = state.cleanupDeadline;
      if (state.windowsJob && (await state.windowsJob.stop(deadlineAt).catch(() => false)))
        return { confirmed: true };
      await scheduler.cancelNormal({ deadlineAt });
      const cleanup = state.tree.stop(scheduler, deadlineAt);
      if (!state.windowsJob) return cleanup;
      // A fallback scan can clean up known PIDs, not prove that every Job member exited.
      await cleanup.catch(() => {});
      return { confirmed: false, reason: 'job_exit_unconfirmed' };
    },
    dispose() {
      stopTracking();
      scheduler.dispose();
      state.windowsJob?.dispose();
    },
  };
}

async function drainChildStreams(state) {
  const { child, closed, cleanupDeadline } = state;
  let drainTimer;
  let arm;
  const drained = await Promise.race([
    closed.then(() => true),
    new Promise((resolve) => {
      // 从 exit 开始计排空宽限。继承管道的进程不能在慢查询期间一直写入本轮输出。
      arm = () => {
        clearTimeout(drainTimer);
        const remaining = Math.max(0, cleanupDeadline - Date.now());
        const delay = state.outcome ? Math.min(500, remaining) : remaining;
        drainTimer = setTimeout(() => resolve(false), delay);
      };
      if (!state.outcome) child.once('exit', arm);
      arm();
    }),
  ]);
  clearTimeout(drainTimer);
  child.off('exit', arm);
  if (!drained) {
    child.stdout.destroy();
    child.stderr.destroy();
  }
  return drained;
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
function applyStopReason({
  reason,
  finalized,
  session,
  stderr,
  cleanupConfirmed,
  hasCompletedResponse,
}) {
  if (finalized.streamFailure && reason !== 'canceled') return stderr;
  if (reason === 'post_completion_grace') {
    if (!hasCompletedResponse) {
      throw Object.assign(
        new Error('Target process lingered without delivering a complete response.'),
        { reason: 'missing_result', native: finalized.native }
      );
    }
    const warning = cleanupConfirmed
      ? 'Target process lingered after delivering its final response; cleaned up process tree.'
      : 'Target process lingered after delivering its final response; cleanup unconfirmed.';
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
  cleanupConfirmed,
  spawnError,
  streamError,
  stdoutTail,
  stderr,
}) {
  if (streamError && reason !== 'canceled')
    throw Object.assign(streamError, { reason: 'stream_error', native: finalized.native });

  const completed = finalized.completed !== false;
  const response = finalized.payload?.response;
  const hasResponse = typeof response === 'string' && Boolean(response.trim());
  const plan = invokeNativeRuntimeOp('worker_stream_finalize', {
    reason,
    completed,
    hasResponse,
    cleanExit: outcome.exit === 0 && !outcome.killedSignal,
  });
  const nextStderr = applyStopReason({
    reason,
    finalized,
    session,
    stderr,
    cleanupConfirmed,
    hasCompletedResponse: plan?.deliverAfterStop ?? (completed && hasResponse),
  });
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
  if (plan?.incompleteCrash ?? isIncompleteCrash(finalized, outcome, reason)) {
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
  return spawn(binary, args, {
    cwd,
    env,
    detached: process.platform !== 'win32',
    windowsHide: true,
    windowsVerbatimArguments: Boolean(windowsVerbatimArguments),
    stdio: [stdinText !== null ? 'pipe' : 'ignore', 'pipe', 'pipe'],
  });
}

function createStreamLifecycle({ job, driver, session, procTracker, state, update }) {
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
  let resolveStopped;
  const stopped = new Promise((resolve) => {
    resolveStopped = resolve;
  });
  async function cleanup() {
    const { child } = state;
    if (!child.pid) return;
    const [cleanupResult, drained] = await Promise.all([
      procTracker.cleanup().catch(() => ({ confirmed: false, reason: 'cleanup_failed' })),
      drainChildStreams(state),
    ]);
    let result = cleanupResult;
    if (!state.outcome) {
      child.stdin?.destroy();
      child.unref();
      if (result.confirmed) result = { confirmed: false, reason: 'target_exit_unconfirmed' };
    } else if (!drained) {
      session.warn(
        `${driver.displayName} exited but inherited output pipes did not close; output drain was ` +
          'bounded.'
      );
      if (result.confirmed) result = { confirmed: false, reason: 'inherited_pipes' };
    }
    if (!result.confirmed) {
      const descendants = procTracker.getKnown();
      if (descendants.length) result = { ...result, descendants };
    }
    state.treeCleanup = result;
    if (!result.confirmed) session.warn(`Process-tree cleanup unconfirmed (${result.reason}).`);
    await update({ ...state.launch, tree_cleanup: result });
  }
  const stop = (why = null) => {
    if (why === 'canceled' || !state.stopping) state.reason = why;
    if (state.stopping) return state.stopping;
    clearTimeout(state.deadline);
    clearTimeout(state.postCompletionTimer);
    clearInterval(state.progressTimer);
    state.cleanupDeadline = Date.now() + state.cleanupTimeoutMs;
    // 先发布唯一的清理任务，再允许探测取消、进程退出等回调重入。
    state.stopping = stopped;
    cleanup().then(resolveStopped, (error) => {
      state.cleanupError = error;
      resolveStopped();
    });
    return state.stopping;
  };
  const safely = (action) => {
    try {
      action();
    } catch (error) {
      state.streamError ||= error;
      stop('stream_error');
    }
  };
  return { publish, stopped, stop, abort: () => stop('canceled'), safely };
}

function armPostCompletionGrace({ state, session, stop, procTracker }) {
  if (state.postCompletionTimer || state.stopping) return;
  // `isTurnCompleted()` means the turn's terminal event arrived (a native terminal error also
  // ends the turn): the grace only bounds teardown and never turns a failure into `done`.
  if (!session.isTurnCompleted?.()) return;
  state.postCompletionTimer = setTimeout(
    () => stop('post_completion_grace'),
    state.postCompletionGraceMs
  );
  procTracker.onTerminal();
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
      session.acceptEvent(event);
      armPostCompletionGrace({ state, session, stop, procTracker });
      procTracker.onActivity();
      if (Date.now() - state.lastPublish >= 100) publish();
      else if (!state.publishTimer) {
        state.publishTimer = setTimeout(() => {
          state.publishTimer = null;
          safely(publish);
        }, 100);
      }
    },
    session.warn,
    64 * 1024 * 1024
  );
  const onPipeError = (error) => {
    if (state.stopping) return;
    state.streamError ||= error;
    stop('stream_error');
  };
  child.stdout.on('error', onPipeError);
  child.stderr.on('error', onPipeError);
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
    progressTimer: null,
    stopping: null,
    reason: null,
    spawnError: null,
    streamError: null,
  };
}

function observeChildLifecycle(child, state, stop) {
  child.on('error', (error) => {
    if (!state.stopping) state.spawnError ||= error;
    stop();
  });
  child.once('exit', (exit, killedSignal) => {
    state.outcome = { exit, killedSignal };
    stop();
  });
  state.closed = new Promise((resolve) => child.once('close', resolve));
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
    descendantCount = state.windowsJob
      ? state.windowsJob.descendantCount()
      : (procTracker?.getKnown?.().length ?? 0);
  } catch {
    descendantCount = undefined;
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
  const blocked =
    baseThreshold > 0 && threshold > 0 && Date.now() - anchor >= threshold && !state.stopping;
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
  const startedAt = Date.now();
  const launchChild = opts.spawnChild ?? spawnTargetChild;
  state.child =
    state.windowsJob?.child ??
    launchChild(binary, args, {
      cwd,
      env,
      stdinText,
      windowsVerbatimArguments: opts.windowsVerbatimArguments,
    });
  const spawnedAt = Date.now();
  observeChildLifecycle(state.child, state, stop);
  state.child.stdin?.on('error', () => {});
  state.tree = createExecutionTree({
    child: state.child,
    startedAt,
    spawnedAt,
    root: state.windowsJob?.identity,
  });
  const { parser, stampWriter } = wireChildOutputPipes({ child: state.child, rawFd, ...ctx });
  state.startedAt = startedAt;
  // `none` (or any non-finite budget) means no wall clock: no deadline record, no timer.
  const wallMs = Number.isFinite(budget) && budget > 0 ? budget : null;
  const hardDeadline = wallMs === null ? null : startedAt + wallMs;
  state.hardDeadline = hardDeadline;
  state.launch = {
    target_pid: state.child.pid,
    execution_started_at: new Date(startedAt).toISOString(),
  };
  signal.addEventListener('abort', abort, { once: true });
  if (hardDeadline !== null) {
    state.deadline = setTimeout(() => stop('hard_timeout'), Math.max(0, hardDeadline - Date.now()));
  }
  if (signal.aborted) abort();
  const registered = update({
    ...state.launch,
    target_identity: state.windowsJob?.identity ?? null,
    hard_deadline_at: hardDeadline === null ? null : new Date(hardDeadline).toISOString(),
    ...(state.child.pid ? { tree_cleanup: { confirmed: false, reason: 'cleanup_pending' } } : {}),
  });
  if (state.windowsJob && registered === false) abort();
  if (hardDeadline !== null && Date.now() >= hardDeadline) stop('hard_timeout');
  if (state.stopping || !state.child.pid) return { parser, stampWriter };
  state.windowsJob?.launch(opts);
  if (stdinText !== null) state.child.stdin?.end(stdinText, 'utf8');
  // 进度时钟始终运行。是否需要回退采样由追踪器决定。
  state.progressTimer = setInterval(
    () => {
      ctx.safely(() => {
        ctx.publish(true);
        armPostCompletionGrace(ctx);
        procTracker.onTick();
      });
    },
    (opts.platform ?? process.platform) === 'win32' ? 5000 : 1000
  );
  procTracker.start();
  return { parser, stampWriter };
}

async function finishChildExecution(opts, ctx, { parser, stampWriter }) {
  const { driver, binary, job } = opts;
  const { state, session, publish, stopped, safely } = ctx;
  await stopped;
  const outcome = state.outcome || { exit: null, killedSignal: null };
  state.exitCode = outcome.exit;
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
  let result;
  try {
    result = evaluateFinalizedStream({
      ...state,
      driver,
      binary,
      job,
      session,
      finalized,
      outcome,
      cleanupConfirmed: state.treeCleanup?.confirmed,
    });
  } finally {
    // 完成宽限也会产生警告。最后一次进度写入失败不能遮住已收到的原生错误。
    safely(publish);
  }
  if (state.streamError) throw state.streamError;
  // 清理回执写入失败不能覆盖取消、协议错误或原始的流错误。
  if (state.cleanupError) throw state.cleanupError;
  return { ...result, tree_cleanup: state.treeCleanup };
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
  state.cleanupTimeoutMs = Number.isFinite(opts.cleanupTimeoutMs)
    ? Math.max(0, opts.cleanupTimeoutMs)
    : process.platform === 'win32'
      ? Math.max(DEFAULT_CANCEL_GRACE_MS, 15_000)
      : DEFAULT_CANCEL_GRACE_MS;
  state.postCompletionGraceMs = resolvePostCompletionGraceMs(opts);
  state.stallTimeout = opts.stallTimeout ?? job.stall_timeout ?? null;
  state.effort = opts.effort || job.effort || null;
  state.job = job;
  const procTracker = createDescendantTracker(state, opts, session, (action) =>
    life.safely(action)
  );
  const life = createStreamLifecycle({
    job,
    driver,
    session,
    procTracker,
    state,
    update: opts.update,
  });
  const ctx = { state, session, procTracker, ...life };

  try {
    life.publish();
    if (
      process.platform === 'win32' &&
      !opts.spawnChild &&
      !opts.processProbe &&
      !opts.watchProcessStarts
    ) {
      state.windowsJob = await prepareWindowsJob(opts);
      if (signal.aborted)
        throw Object.assign(new Error('Execution canceled.'), { reason: 'canceled' });
    }
    const pipes = startChildTracking(opts, ctx, rawFd, budget);
    return await finishChildExecution(opts, ctx, pipes);
  } catch (error) {
    if (state.child?.pid) await life.stop();
    if (state.treeCleanup) error.tree_cleanup = state.treeCleanup;
    if (!error.native) {
      try {
        error.native = session.finalize(state.exitCode).native;
      } catch {}
    }
    throw error;
  } finally {
    procTracker.dispose();
    clearInterval(state.progressTimer);
    clearTimeout(state.deadline);
    clearTimeout(state.postCompletionTimer);
    clearTimeout(state.publishTimer);
    signal.removeEventListener('abort', life.abort);
    fs.closeSync(rawFd);
  }
}
