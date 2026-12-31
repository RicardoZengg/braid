import fs from 'node:fs';
import path from 'node:path';
import { workspaceTrajectoryDir } from './config.mjs';
import { invokeNativeRuntimeOp, resolveCoreBackend } from './native-core.mjs';
import { sameWorker } from './job-store.mjs';
import { createWorkerProbe } from './process-tree.mjs';

const DEFAULT_FALLBACK_MS = 1500;
// A running job republishes progress every ~100ms; coalesce bursts into one wake.
const EVENT_DEBOUNCE_MS = 15;
// Local `kill(pid, 0)` runs on every wait tick; OS process-table identity re-verification uses
// the same 5s cadence as Flow owner monitoring (07-5) to prevent Windows PowerShell storms.
export const DEFAULT_WAIT_IDENTITY_RECHECK_MS = 5_000;

const LOCAL_ONLY_UNKNOWN_REASONS = new Set([
  'startup_pending',
  'inconsistent_pid',
  'permission_denied',
  'probe_failed',
]);

/**
 * Trajectory dir that holds `state.json` and `jobs/` for a job record. Only the dir itself is
 * watched: every job transition rewrites `state.json`, while `jobs/` would fire on each
 * ~100ms progress republish and turn this into a hotter loop than the poll it replaced.
 */
export function jobWatchPaths(job) {
  if (!job?.spec_file) return [];
  return [path.dirname(path.dirname(job.spec_file))];
}

// The host keeps fs.watch, signals and the shared identity probe. A zero-budget core wait
// samples state without blocking a writer (or an abort handler) on this same event loop.
export function readWaitSnapshot(root, request) {
  if (resolveCoreBackend() === 'js') return null;
  const dir = path.resolve(workspaceTrajectoryDir(root));
  try {
    const snapshot = request.ids
      ? invokeNativeRuntimeOp('batch_wait', { dir, ...request })
      : invokeNativeRuntimeOp('wait_job', { dir, ...request });
    // A projected worker exit needs the original row for the host's cached identity check.
    if (snapshot?.jobs.some((job) => job.pid && job.worker_check)) return null;
    return snapshot;
  } catch (err) {
    // Sibling trajectories, legacy records and read retries use the existing lookup path.
    if (['not_found', 'corrupt_state', 'execution_failed'].includes(err.category)) return null;
    throw err;
  }
}

// state.json is published by atomic `rename`, which swaps the inode: watching the file
// itself goes deaf, so always watch the containing directory.
function resolveWatchDirs(paths) {
  const dirs = new Set();
  for (const candidate of paths) {
    if (!candidate) continue;
    try {
      dirs.add(fs.statSync(candidate).isDirectory() ? candidate : path.dirname(candidate));
    } catch {}
  }
  return [...dirs];
}

function checkCachedWorkerLiveness(entry, kill, now) {
  const pid = entry.job.pid;
  if (!Number.isInteger(pid) || pid <= 1) return null;
  try {
    kill(pid, 0);
    // Permission previously failed but now succeeds: force a fresh OS probe.
    if (entry.check.reason === 'permission_denied') return null;
    return entry.check;
  } catch (err) {
    if (err?.code === 'ESRCH') {
      return { state: 'exited', reason: 'pid_absent', checked_at: new Date(now()).toISOString() };
    }
    if (err?.code === 'EPERM' && entry.check.reason === 'permission_denied') {
      return entry.check;
    }
    // Permission change on a previously matched worker (or unexpected error): re-probe.
    return null;
  }
}

// 只保留 sameWorker 使用的身份字段，避免调用方原地更新轮次或启动登记时改写旧证据。
function workerSnapshot(job) {
  const { id, started_at, spec_file, workflow, pid, worker_started_at, worker_identity } = job;
  return {
    id,
    started_at,
    spec_file,
    workflow: { execution_seq: workflow?.execution_seq },
    pid,
    worker_started_at,
    worker_identity: worker_identity && { pid: worker_identity.pid, born: worker_identity.born },
  };
}

// 订阅前后是同一批读取；下一次事件或回退检查按需重新取进程表。
// `waiters` 是 Flow 级注册表，timer 只负责身份复核，不替代各 waiter 自己的文件监听。
export function createWaitProbe(options) {
  const recheckMs = Number.isFinite(options?.identityRecheckMs)
    ? Math.max(0, options.identityRecheckMs)
    : 0;
  const kill = options?.kill || process.kill;
  const now = options?.now || Date.now;
  let probe;
  let batchQueried = false;
  let identityTimer = null;
  let identityTimerGeneration = 0;
  let nextDueAt = Infinity;
  let dispatching = false;
  const seen = new Map();
  const verified = new Map();
  const waiters = new Map();

  const waiterJob = (entry) => {
    let current = null;
    const hasGetter = typeof entry.getJob === 'function';
    try {
      current = entry.getJob() || null;
    } catch {}
    if (current) entry.job = current;
    return current || (hasGetter ? null : entry.job) || null;
  };

  const scheduleIdentityTimer = () => {
    if (dispatching || identityTimer) return;
    let due = Infinity;
    for (const entry of waiters.values()) {
      if (entry.nextDueAt < due) due = entry.nextDueAt;
    }
    nextDueAt = due;
    if (!Number.isFinite(due)) return;
    const generation = ++identityTimerGeneration;
    const handle = setTimeout(
      () => {
        // Test fakes and late callbacks can outlive clearTimeout; only the current
        // timer may dispatch.
        if (!identityTimer || identityTimer.generation !== generation) return;
        identityTimer = null;
        dispatchIdentityDue();
      },
      Math.max(1, due - now())
    );
    identityTimer = { generation, handle };
    handle?.unref?.();
  };

  const armWaiter = (id, checkedAt) => {
    const entry = waiters.get(id);
    if (!entry || recheckMs <= 0) return;
    entry.nextDueAt = checkedAt + recheckMs;
    if (!dispatching) {
      if (identityTimer) {
        clearTimeout(identityTimer.handle);
        identityTimer = null;
      }
      scheduleIdentityTimer();
    }
  };

  const verify = (job) => {
    const snapshot = workerSnapshot(job);
    seen.set(job.id, snapshot);
    const result = probe(snapshot);
    if (recheckMs > 0) {
      const queriedOs =
        result.state === 'matched' ||
        result.state === 'reused' ||
        (result.state === 'unknown' && !LOCAL_ONLY_UNKNOWN_REASONS.has(result.reason));
      if (queriedOs) batchQueried = true;
      if (
        result.state === 'matched' ||
        result.state === 'reused' ||
        (result.state === 'unknown' &&
          (options?.refreshPeers ||
            (result.reason !== 'startup_pending' && result.reason !== 'inconsistent_pid')))
      ) {
        const checkedAt = now();
        verified.set(job.id, { job: snapshot, check: result, checkedAt });
        if (result.state === 'reused') {
          const entry = waiters.get(job.id);
          if (entry) entry.nextDueAt = Infinity;
        } else {
          armWaiter(job.id, checkedAt);
        }
      } else {
        verified.delete(job.id);
        const entry = waiters.get(job.id);
        if (entry) entry.nextDueAt = Infinity;
      }
    }
    return result;
  };

  const currentPeerJobs = (jobs) => {
    if (waiters.size) {
      return [...waiters.values()].map(waiterJob).filter(Boolean);
    }
    if (jobs?.length) return jobs;
    return [...verified.values()].map((peer) => peer.job);
  };

  const check = (job, jobs) => {
    const entry = waiters.get(job.id);
    if (entry) entry.job = job;
    const cached = verified.get(job.id);
    const prior = seen.get(job.id) ?? cached?.job;
    if (prior && !sameWorker(job, prior)) {
      // 订阅间隙可能发生重跑，旧表不能用于判定新 worker 的 PID。
      if (probe) probe = createWorkerProbe(options);
      batchQueried = false;
      seen.clear();
      verified.delete(job.id);
      if (entry) entry.nextDueAt = Infinity;
    } else if (cached) {
      // 被替换的 worker 不会复活；只复用证据，终态报告仍由 inspectJob 每次重读。
      if (cached.check.state === 'reused') return cached.check;
      if (!batchQueried && now() - cached.checkedAt < recheckMs) {
        const fast = checkCachedWorkerLiveness(cached, kill, now);
        if (fast) {
          if (fast.state === 'exited') {
            verified.delete(job.id);
            if (entry) entry.nextDueAt = Infinity;
          }
          return fast;
        }
        verified.delete(job.id);
        if (entry) entry.nextDueAt = Infinity;
      }
    }
    if (!probe) {
      probe = createWorkerProbe(options);
      queueMicrotask(() => {
        probe = null;
        batchQueried = false;
        seen.clear();
      });
    }
    const firstQuery = !batchQueried;
    const result = verify(job);
    // 普通 Flow 的心跳分属不同回调。趁本批表仍有效，一并复核已登记的等待者。
    if (options?.refreshPeers && firstQuery && batchQueried) {
      const latest = currentPeerJobs(jobs);
      for (const peer of latest) {
        if (peer.id === job.id) continue;
        if (peer.status && peer.status !== 'running') continue;
        const priorPeer = verified.get(peer.id);
        if (priorPeer?.check.state === 'reused' && sameWorker(peer, priorPeer.job)) continue;
        verify(peer);
      }
    }
    return result;
  };

  function dispatchIdentityDue() {
    identityTimer = null;
    if (!waiters.size) {
      nextDueAt = Infinity;
      return;
    }
    const dueAt = now();
    const active = [];
    for (const entry of waiters.values()) {
      const job = waiterJob(entry);
      if (!job || (job.status && job.status !== 'running')) {
        entry.nextDueAt = Infinity;
        continue;
      }
      active.push({ entry, job });
    }
    const dueTasks = active.filter(({ entry }) => entry.nextDueAt <= dueAt);
    if (!dueTasks.length) {
      scheduleIdentityTimer();
      return;
    }
    dispatching = true;
    try {
      const jobs = active.map(({ job }) => job);
      for (const { job } of dueTasks) check(job, jobs);
    } finally {
      dispatching = false;
      scheduleIdentityTimer();
    }
  }

  check.registerWaiter = (id, { job = null, getJob = null } = {}) => {
    if (!id) return;
    const prior = waiters.get(id);
    waiters.set(id, {
      job: job || prior?.job || null,
      getJob: getJob || prior?.getJob || null,
      nextDueAt: prior?.nextDueAt ?? Infinity,
    });
    scheduleIdentityTimer();
  };
  check.unregisterWaiter = (id) => {
    waiters.delete(id);
    verified.delete(id);
    seen.delete(id);
    if (!waiters.size) {
      if (identityTimer) clearTimeout(identityTimer.handle);
      identityTimer = null;
      nextDueAt = Infinity;
      return;
    }
    // Keep the single existing timer. If it was for the removed earliest waiter, it may fire
    // early and re-arm itself against the remaining registry; recreating it here causes timer
    // bursts during concurrent waiter teardown.
    nextDueAt = Math.min(...[...waiters.values()].map((entry) => entry.nextDueAt));
    if (!identityTimer && Number.isFinite(nextDueAt)) scheduleIdentityTimer();
  };
  check.forget = (id) => check.unregisterWaiter(id);
  check.waiters = waiters;
  Object.defineProperty(check, 'nextDueAt', { get: () => nextDueAt });
  return check;
}

function subscribe(dirs, notify) {
  const watchers = [];
  for (const dir of dirs) {
    try {
      const watcher = fs.watch(dir, notify);
      // A deleted or unreachable dir must degrade to the heartbeat, never crash the caller.
      watcher.on('error', () => watcher.close());
      watchers.push(watcher);
    } catch {}
  }
  return watchers;
}

function closeAll(watchers) {
  // Windows keeps the directory locked until every FSWatcher handle is released.
  for (const watcher of watchers) {
    try {
      watcher.close();
    } catch {}
  }
}

/**
 * Resolve when `check()` is truthy, `signal` aborts, the fallback heartbeat fires, or
 * `deadline`/`timeoutMs` expires. With repeat, keep the subscription on a false heartbeat.
 *
 * The order matters: snapshot first (a satisfied condition pays no watcher cost), subscribe,
 * then snapshot again so a write landing between the two is never missed.
 */
export async function watchWait({
  paths = [],
  watchFile,
  check,
  deadline = Infinity,
  timeoutMs,
  signal = null,
  fallbackMs = DEFAULT_FALLBACK_MS,
  repeat = false,
} = {}) {
  const limit = Number.isFinite(timeoutMs) ? Date.now() + Math.max(0, timeoutMs) : deadline;
  if (limit !== Infinity && !Number.isFinite(limit))
    throw new TypeError('watchWait deadline must be a finite timestamp or Infinity');
  if (check()) return true;
  if (Date.now() >= limit) return false;

  let settle;
  let fail;
  const finished = new Promise((resolve, reject) => {
    settle = resolve;
    fail = reject;
  });
  let debounce = null;
  let heartbeat = null;
  const schedule = () => {
    const delay = Math.max(1, Math.min(fallbackMs, limit - Date.now()));
    heartbeat = setTimeout(() => recheck(true), delay);
  };
  const recheck = (isHeartbeat) => {
    try {
      const verdict = check();
      if (verdict || Date.now() >= limit || (isHeartbeat && (!repeat || signal?.aborted))) {
        settle(verdict ?? false);
      } else if (isHeartbeat) schedule();
    } catch (error) {
      fail(error);
    }
  };
  // An fs event alone must never end the wait: macOS FSEvents replays the creation history of a
  // freshly watched dir, and unrelated writes land here too. Only a truthy check() may wake us.
  const notify = (_event, filename) => {
    // Windows 会把进度文件更新上报为 change/jobs。缺少文件名时仍须复查。
    if (watchFile && filename && filename !== watchFile) return;
    if (debounce) return;
    debounce = setTimeout(() => {
      debounce = null;
      recheck(false);
    }, EVENT_DEBOUNCE_MS);
  };
  const onAbort = () => settle();
  signal?.addEventListener('abort', onAbort, { once: true });

  const watchers = [];
  try {
    // An aborted caller is inside a cancellation grace window: heartbeat only, never spin.
    if (!signal?.aborted) watchers.push(...subscribe(resolveWatchDirs(paths), notify));
    if (check()) return true;
    schedule();
    const verdict = await finished;
    // 事件和心跳已经取过证，只有中断唤醒需要补读。
    return verdict ?? check();
  } finally {
    if (debounce) clearTimeout(debounce);
    if (heartbeat) clearTimeout(heartbeat);
    signal?.removeEventListener('abort', onAbort);
    closeAll(watchers);
  }
}
