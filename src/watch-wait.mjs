import fs from 'node:fs';
import path from 'node:path';

const DEFAULT_FALLBACK_MS = 1500;
// A running job republishes progress every ~100ms; coalesce bursts into one wake.
const EVENT_DEBOUNCE_MS = 15;

/**
 * Trajectory dir that holds `state.json` and `jobs/` for a job record. Only the dir itself is
 * watched: every job transition rewrites `state.json`, while `jobs/` would fire on each
 * ~100ms progress republish and turn this into a hotter loop than the poll it replaced.
 */
export function jobWatchPaths(job) {
  if (!job?.spec_file) return [];
  return [path.dirname(path.dirname(job.spec_file))];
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
 * `deadline`/`timeoutMs` expires. Returns `check()`'s verdict.
 *
 * The order matters: snapshot first (a satisfied condition pays no watcher cost), subscribe,
 * then snapshot again so a write landing between the two is never missed.
 */
export async function watchWait({
  paths = [],
  check,
  deadline = Infinity,
  timeoutMs,
  signal = null,
  fallbackMs = DEFAULT_FALLBACK_MS,
} = {}) {
  const limit = Number.isFinite(timeoutMs) ? Date.now() + Math.max(0, timeoutMs) : deadline;
  if (check()) return true;
  if (Date.now() >= limit) return false;

  let settle;
  let fail;
  const finished = new Promise((resolve, reject) => {
    settle = resolve;
    fail = reject;
  });
  let debounce = null;
  // An fs event alone must never end the wait: macOS FSEvents replays the creation history of a
  // freshly watched dir, and unrelated writes land here too. Only a truthy check() may wake us.
  const notify = () => {
    if (debounce) return;
    debounce = setTimeout(() => {
      debounce = null;
      let verdict;
      try {
        verdict = check();
      } catch (error) {
        fail(error);
        return;
      }
      if (verdict) settle();
    }, EVENT_DEBOUNCE_MS);
  };
  const onAbort = () => settle();
  signal?.addEventListener('abort', onAbort, { once: true });

  const watchers = [];
  let heartbeat = null;
  try {
    // An aborted caller is inside a cancellation grace window: heartbeat only, never spin.
    if (!signal?.aborted) watchers.push(...subscribe(resolveWatchDirs(paths), notify));
    if (check()) return true;
    heartbeat = setTimeout(settle, Math.max(1, Math.min(fallbackMs, limit - Date.now())));
    await finished;
    return check();
  } finally {
    if (debounce) clearTimeout(debounce);
    if (heartbeat) clearTimeout(heartbeat);
    signal?.removeEventListener('abort', onAbort);
    closeAll(watchers);
  }
}
