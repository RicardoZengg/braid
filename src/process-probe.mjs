import { spawn } from 'node:child_process';
import os from 'node:os';

const TREE_TIMEOUT_MS = 25_000;
const TERMINATION_GRACE_MS = 250;

export function probeDeadline({ timeoutMs, deadlineAt, now = Date.now }, limit = TREE_TIMEOUT_MS) {
  const budget = Number.isFinite(timeoutMs) ? Math.max(0, timeoutMs) : limit;
  return Math.min(
    now() + Math.min(budget, limit),
    Number.isFinite(deadlineAt) ? deadlineAt : Infinity
  );
}

export function probeResult(status, options, details = {}) {
  return {
    status,
    state: status,
    purpose: options.purpose || 'tree',
    sample_round: options.sampleRound ?? null,
    checked_at: new Date((options.now || Date.now)()).toISOString(),
    source: options.source,
    ...details,
  };
}

// Only the child returned by this spawn belongs to the probe. A successful kill() is a
// request, not evidence of exit. A caller that cannot confirm exit must not start a fallback.
export function runProbeCommand(command, args, options = {}) {
  const {
    runner = spawn,
    signal,
    now = Date.now,
    maxStdoutBytes = 8 * 1024 * 1024,
    maxStderrBytes = 256 * 1024,
  } = options;
  const deadline = probeDeadline(options);
  const result = (status, reason, details) =>
    probeResult(status, options, { command, reason, ...details });
  if (signal?.aborted) return Promise.resolve(result('canceled', 'canceled_before_start'));
  if (deadline <= now()) return Promise.resolve(result('timeout', 'deadline_expired'));

  return new Promise((resolve) => {
    let child;
    let timer;
    let error;
    let stopped;
    let exited = false;
    let settled = false;
    let code = null;
    let killedSignal = null;
    const stdout = [];
    const stderr = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;

    function finish(confirmed = true) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      child?.off('error', onError);
      child?.off('exit', onExit);
      child?.off('close', onClose);
      for (const [pipe, listener] of [
        [child?.stdout, onStdout],
        [child?.stderr, onStderr],
      ]) {
        pipe?.off('data', listener);
        pipe?.off('error', onStreamError);
        pipe?.destroy?.();
      }
      if (!confirmed) {
        child.unref?.();
        options.onExitPending?.(child);
      }
      if (!stopped && signal?.aborted) stopped = 'canceled';
      if (!stopped && now() >= deadline) stopped = 'deadline_expired';
      const reason =
        stopped || (error ? 'spawn_failed' : code === 0 ? 'completed' : 'command_failed');
      const status =
        reason === 'completed'
          ? 'success'
          : reason === 'canceled'
            ? 'canceled'
            : reason === 'deadline_expired'
              ? 'timeout'
              : 'failure';
      resolve(
        result(status, reason, {
          exit_confirmed: confirmed,
          exit_code: code,
          signal: killedSignal,
          stdout: Buffer.concat(stdout).toString('utf8'),
          stderr: Buffer.concat(stderr).toString('utf8'),
          stdout_bytes: stdoutBytes,
          stderr_bytes: stderrBytes,
          error: error?.message,
          error_code: error?.code,
        })
      );
    }

    function terminate(reason) {
      if (stopped || settled) return;
      stopped = reason;
      if (!child || exited) return finish();
      clearTimeout(timer);
      timer = setTimeout(
        () => finish(false),
        Math.max(0, Math.min(TERMINATION_GRACE_MS, deadline - now()))
      );
      try {
        child.kill('SIGKILL');
      } catch (err) {
        error ||= err;
      }
    }
    function onAbort() {
      terminate('canceled');
    }
    function onError(err) {
      error ||= err;
      if (!child.pid) return finish(); // spawn failed before a child existed
      terminate('spawn_failed');
    }
    function onStreamError(err) {
      error ||= err;
      terminate('stream_failed');
    }
    function onExit(exitCode, sig) {
      exited = true;
      code = exitCode;
      killedSignal = sig;
      // Successful commands must drain their remaining output before parsing.
      if (stopped) finish();
    }
    function onClose(exitCode, sig) {
      code = exitCode ?? code;
      killedSignal = sig ?? killedSignal;
      finish();
    }
    function onStdout(chunk) {
      if (settled || stopped) return;
      const data = Buffer.from(chunk);
      stdoutBytes += data.length;
      if (stdoutBytes > maxStdoutBytes) return terminate('output_limit');
      stdout.push(data);
    }
    function onStderr(chunk) {
      if (settled || stopped) return;
      const data = Buffer.from(chunk);
      stderrBytes += data.length;
      if (stderrBytes > maxStderrBytes) return terminate('output_limit');
      stderr.push(data);
    }

    try {
      const proc = runner(command, args, {
        cwd: os.tmpdir(),
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        encoding: 'utf8',
      });
      // Historical synchronous test doubles return the spawnSync result shape.
      if (!proc?.once) {
        code = proc?.status ?? proc?.exitCode ?? null;
        error = proc?.error;
        onStdout(proc?.stdout || '');
        onStderr(proc?.stderr || '');
        return finish();
      }
      child = proc;
    } catch (err) {
      error = err;
      return finish();
    }

    child.on('error', onError);
    child.once('exit', onExit);
    child.once('close', onClose);
    child.stdout?.on('data', onStdout);
    child.stderr?.on('data', onStderr);
    child.stdout?.on('error', onStreamError);
    child.stderr?.on('error', onStreamError);
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) return onAbort();
    // 给退出事件预留少量时间，回收和查询共用截止时间。
    const remaining = Math.max(0, deadline - now());
    const reserve = Math.min(50, Math.floor(remaining / 10));
    timer = setTimeout(() => terminate('deadline_expired'), remaining - reserve);
  });
}

// 调用方超时后仍占用探测槽，直到确认子进程退出。普通请求最多合并成一次补采。
export function createProbeQueue(probe, onResult) {
  let active;
  let queued;
  let stopping = false;
  let disposed = false;
  let unconfirmed = false;
  let round = 0;

  function settle(item, result) {
    if (item.settled) return;
    item.settled = true;
    clearTimeout(item.timer);
    item.options.signal?.removeEventListener('abort', item.cancel);
    if (queued === item) queued = null;
    item.resolve(result);
  }

  function cancel(item, reason) {
    if (!item || item.settled) return;
    item.controller.abort();
    if (item !== active) settle(item, probeResult('canceled', item.options, { reason }));
  }

  function expire(item) {
    if (item.settled) return;
    const awaitingExit = active === item || (active && item.options.priority === 'cleanup');
    item.controller.abort();
    settle(
      item,
      probeResult('timeout', item.options, {
        reason: awaitingExit ? 'exit_unconfirmed' : 'deadline_expired',
        exit_confirmed: !awaitingExit,
      })
    );
  }

  function arm(item, deadline) {
    clearTimeout(item.timer);
    item.deadline = deadline;
    const remaining = deadline - item.now();
    if (remaining <= 0) expire(item);
    else item.timer = setTimeout(() => expire(item), remaining);
  }

  async function start(item) {
    const { options, controller, now } = item;
    if (now() >= item.deadline) return expire(item);
    active = item;
    queued = null;
    let pendingExit;
    let result;
    try {
      result = await probe({
        ...options,
        signal: controller.signal,
        deadlineAt: item.deadline,
        timeoutMs: item.deadline - now(),
        onExitPending(child) {
          if (disposed) return;
          // 查询已结束，保留一个退出监听供后续清理复核，不能再接收数据。
          pendingExit = new Promise((resolve) => {
            child.once('exit', resolve);
            item.detachExit = () => {
              child.off('exit', resolve);
              resolve();
            };
          });
        },
      });
    } catch (error) {
      if (controller.signal.aborted) unconfirmed = true;
      result = probeResult('failure', options, { reason: 'probe_failed', error: String(error) });
    }
    if (result?.exit_confirmed === false && !pendingExit) unconfirmed = true;
    if (!item.settled) {
      if (controller.signal.aborted) {
        result = probeResult('canceled', options, {
          reason: 'canceled',
          exit_confirmed: !unconfirmed && !pendingExit,
        });
      } else if (now() >= item.deadline) {
        result = probeResult('timeout', options, {
          reason: 'deadline_expired',
          exit_confirmed: !unconfirmed && !pendingExit,
        });
      } else if (!result) {
        result = probeResult('failure', options, { reason: 'empty_result' });
      } else if (
        (result.sample_round != null && result.sample_round !== options.sampleRound) ||
        (result.purpose && result.purpose !== options.purpose)
      ) {
        result = probeResult('failure', options, { reason: 'stale_snapshot' });
      }
      settle(item, result);
    }
    if (pendingExit) await pendingExit;
    active = null;
    if (queued) {
      if (unconfirmed) settle(queued, blocked(queued.options));
      else launch(queued);
    }
  }

  function launch(item) {
    item.drained = start(item);
  }

  function blocked(options) {
    return probeResult('failure', options, { reason: 'exit_unconfirmed', exit_confirmed: false });
  }

  function stopNormal(deadlineAt, reason) {
    stopping = true;
    if (queued?.options.priority === 'normal') cancel(queued, reason);
    if (active?.options.priority !== 'normal') return;
    const previous = active;
    cancel(previous, reason);
    if (!previous.settled && deadlineAt < previous.deadline) arm(previous, deadlineAt);
    return previous.drained;
  }

  function join(item, options, deadline) {
    const {
      signal,
      now = Date.now,
      purpose = 'tree',
      sampleRound = item.options.sampleRound,
    } = options;
    if (purpose !== item.options.purpose || sampleRound !== item.options.sampleRound) {
      return Promise.resolve(probeResult('failure', options, { reason: 'stale_snapshot' }));
    }
    if (!item.shared && deadline > item.deadline) arm(item, deadline);
    if (!signal && !Number.isFinite(options.timeoutMs) && !Number.isFinite(options.deadlineAt)) {
      item.shared = true;
      return item.promise;
    }

    // 首个排队者和后来者都可单独停止等待。最后一个等待者退出才撤销补采。
    item.waiters++;
    return new Promise((resolve) => {
      let timer;
      let done = false;
      function finish(result) {
        if (done) return;
        done = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
        resolve(result);
        item.waiters--;
        if (!item.shared && !item.waiters) cancel(item, result.reason);
      }
      const abort = () => finish(probeResult('canceled', item.options, { reason: 'canceled' }));
      const timeout = () =>
        finish(probeResult('timeout', item.options, { reason: 'deadline_expired' }));
      signal?.addEventListener('abort', abort, { once: true });
      timer = setTimeout(timeout, Math.max(0, deadline - now()));
      item.promise.then((result) => (now() >= deadline ? timeout() : finish(result)));
    });
  }

  function request(options = {}) {
    const cleanup = options.priority === 'cleanup';
    if (disposed || (stopping && !cleanup)) {
      return Promise.resolve(
        probeResult('canceled', options, { reason: disposed ? 'disposed' : 'stopping' })
      );
    }
    if (unconfirmed) return Promise.resolve(blocked(options));
    if (options.signal?.aborted) {
      return Promise.resolve(probeResult('canceled', options, { reason: 'canceled_before_start' }));
    }
    const deadline = probeDeadline(options);
    if (cleanup) stopNormal(deadline, 'superseded_by_cleanup');
    if (deadline <= (options.now || Date.now)()) {
      return Promise.resolve(probeResult('timeout', options, { reason: 'deadline_expired' }));
    }
    if (queued) {
      // A recheck must never consume another cleanup's evidence.
      if (cleanup)
        return Promise.resolve(probeResult('failure', options, { reason: 'cleanup_busy' }));
      return join(queued, options, deadline);
    }

    round = options.sampleRound ?? round + 1;
    const item = {
      controller: new AbortController(),
      waiters: 0,
      now: options.now || Date.now,
      options: {
        ...options,
        priority: cleanup ? 'cleanup' : 'normal',
        purpose: options.purpose || (cleanup ? 'cleanup' : 'tree'),
        sampleRound: round,
      },
    };
    item.promise = new Promise((resolve) => {
      item.resolve = resolve;
    });
    if (onResult) item.promise.then((result) => onResult(result, item.options));
    item.cancel = () => cancel(item, 'canceled');
    arm(item, deadline);
    if (!item.settled && active && !cleanup) {
      queued = item;
      return join(item, options, deadline);
    }
    if (!item.settled) {
      options.signal?.addEventListener('abort', item.cancel, { once: true });
      if (active) queued = item;
      else launch(item);
    }
    return item.promise;
  }

  return {
    request,
    async cancelNormal(options = {}) {
      const reason = typeof options === 'string' ? options : 'stopping';
      const deadline = probeDeadline(options);
      const pending = stopNormal(deadline, reason);
      if (pending) {
        const remaining = Math.max(0, deadline - (options.now || Date.now)());
        let timer;
        try {
          await Promise.race([
            pending,
            new Promise((resolve) => {
              timer = setTimeout(resolve, remaining);
            }),
          ]);
        } finally {
          clearTimeout(timer);
        }
      }
      return !disposed && !unconfirmed && active?.options.priority !== 'normal';
    },
    get inFlight() {
      return Boolean(active);
    },
    dispose() {
      disposed = true;
      cancel(queued, 'disposed');
      cancel(active, 'disposed');
      if (active) {
        active.detachExit?.();
        settle(
          active,
          probeResult('canceled', active.options, {
            reason: 'disposed',
            exit_confirmed: false,
          })
        );
      }
    },
  };
}
