import fs from 'node:fs';
import path from 'node:path';
import { braidHomeDir, canonicalDirPath, isSameDirPath } from '../config.mjs';

const REFRESH_DEBOUNCE_MS = 200;
const PENDING_WATCH_POLL_MS = 250;
const JOB_ID_PATTERN = /^[a-z]+-[a-zA-Z0-9_-]+$/u;

// `jobs/` filenames are `<jobId>.<kind>.jsonl` — the prefix before the first `.` is the job id.
function parseJobId(filename) {
  const prefix = String(filename || '').split('.')[0];
  return JOB_ID_PATTERN.test(prefix) ? prefix : null;
}

// Live `events.jsonl` / `progress.json` writes land in `<trajectory>/jobs/`, which a
// root-directory watch never sees — watch both so SSE pushes immediately.
export function dirWatchTargets(dirKey) {
  return [dirKey, path.join(dirKey, 'jobs')].filter((dir) => {
    try {
      return fs.statSync(dir).isDirectory();
    } catch {
      return false;
    }
  });
}

export function isSameDirKey(a, b) {
  return isSameDirPath(a, b);
}

// One lazily attached watch on a registry-owned directory (`repo-index`, `trajectories`).
function createRefreshWatch() {
  let watcher = null;
  const close = () => {
    if (!watcher) return;
    try {
      watcher.close();
    } catch {}
    watcher = null;
  };
  return {
    ensure(dir, onChange) {
      if (watcher) return;
      try {
        fs.mkdirSync(dir, { recursive: true });
        watcher = fs.watch(dir, { persistent: false }, onChange);
        watcher.on('error', close);
      } catch {}
    },
    close,
  };
}

export function statDirIdentity(dir) {
  try {
    const st = fs.statSync(dir, { bigint: true });
    return st.isDirectory() ? `${st.dev}:${st.ino}:${st.birthtimeNs}` : null;
  } catch {
    return null;
  }
}

// Tracks dirs explicitly released before deletion so pending-dir polling never re-opens a
// Windows handle while rmSync/renameSync runs, yet auto-clears once a new dir replaces it.
export function createReleasedDirSet() {
  const entries = new Map();
  const findKey = (dirKey) => {
    const canon = canonicalDirPath(dirKey);
    if (entries.has(canon)) return canon;
    for (const [key, entry] of entries) {
      if (isSameDirKey(entry.path, dirKey)) return key;
    }
    return null;
  };
  return {
    mark(dirKey) {
      const canon = canonicalDirPath(dirKey);
      const existing = findKey(dirKey);
      const id = statDirIdentity(canon);
      if (!id) {
        if (existing) entries.delete(existing);
        return;
      }
      entries.set(existing || canon, { path: canon, id });
    },
    unmark(dirKey) {
      const key = findKey(dirKey);
      if (key) entries.delete(key);
    },
    isSuppressed(dirKey) {
      const key = findKey(dirKey);
      if (!key) return false;
      const entry = entries.get(key);
      if (statDirIdentity(entry.path) !== entry.id) {
        entries.delete(key);
        return false;
      }
      return true;
    },
    clear() {
      entries.clear();
    },
  };
}

export function attachDirFsWatch({
  dirKey,
  dir,
  debounceMs,
  ensureWatcher,
  broadcastToDir,
  closeWatcher,
}) {
  let debounceTimer = null;
  let lastFile = '';
  let timelineOnly = true;
  let firstEventAt = 0;
  const pendingJobIds = new Set();
  const MAX_WAIT_MS = 300;
  const flush = () => {
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = null;
    firstEventAt = 0;
    const jobIds = [...pendingJobIds];
    pendingJobIds.clear();
    const jobId = jobIds.length === 1 ? jobIds[0] : null;
    broadcastToDir(dirKey, {
      type: 'board_changed',
      file: lastFile || 'state',
      ...(timelineOnly ? { timelineOnly: true } : {}),
      ...(jobId ? { jobId } : {}),
      ...(jobIds.length > 0 ? { jobIds } : {}),
      ts: Date.now(),
    });
    timelineOnly = true;
  };
  try {
    const watcher = fs.watch(dir, { persistent: false }, (_eventType, filename) => {
      const name = String(filename || '');
      if (name && name.includes('.tmp-')) return;
      // macOS FSEvents can emit the watched `jobs/` dir itself on creation inside `jobs/`.
      if (dir !== dirKey && name === 'jobs') return;
      // `jobs/` may appear after connect; pick it up on the next root-directory event.
      if (dir === dirKey) ensureWatcher(dirKey);
      if (name) lastFile = name;
      const jobId = dir === dirKey ? null : parseJobId(name);
      // 同一批次含状态或未知来源的事件时，需要对账整个看板。
      if (!jobId || !name.endsWith('.events.jsonl')) timelineOnly = false;
      if (jobId) pendingJobIds.add(jobId);
      const now = Date.now();
      if (!firstEventAt) firstEventAt = now;
      if (debounceTimer) clearTimeout(debounceTimer);
      // Trailing debounce with a hard max-wait cap so a high-frequency stream cannot starve us.
      const wait = Math.max(0, Math.min(debounceMs, MAX_WAIT_MS - (now - firstEventAt)));
      debounceTimer = setTimeout(flush, wait);
    });
    watcher.on('error', () => closeWatcher(dir));
    return {
      watcher,
      clearTimer: () => {
        if (debounceTimer) {
          clearTimeout(debounceTimer);
          debounceTimer = null;
        }
      },
    };
  } catch {
    return null;
  }
}

export function createDirWatcherRegistry({ debounceMs, isClosed, broadcastToDir, refreshFamily }) {
  const watchers = new Map();
  const released = createReleasedDirSet();
  const indexWatch = createRefreshWatch();
  const trajectoriesWatch = createRefreshWatch();
  let refreshTimer = null;

  function scheduleRefresh() {
    if (refreshTimer) clearTimeout(refreshTimer);
    refreshTimer = setTimeout(() => {
      refreshTimer = null;
      refreshFamily();
    }, REFRESH_DEBOUNCE_MS);
  }

  function closeWatcher(dir) {
    const entry = watchers.get(dir);
    if (!entry) return;
    watchers.delete(dir);
    entry.clearTimer();
    try {
      entry.watcher.close();
    } catch {}
  }

  function addWatcher(dirKey, dir) {
    const entry = attachDirFsWatch({
      dirKey,
      dir,
      debounceMs,
      ensureWatcher,
      broadcastToDir,
      closeWatcher,
    });
    if (!entry) return false;
    watchers.set(dir, entry);
    return true;
  }

  function ensureWatcher(dirKey) {
    if (!dirKey || isClosed() || released.isSuppressed(dirKey)) return 0;
    let added = 0;
    for (const dir of dirWatchTargets(dirKey)) {
      if (!watchers.has(dir) && addWatcher(dirKey, dir)) added += 1;
    }
    return added;
  }

  function hasDirWatcher(dirKey) {
    if (watchers.has(dirKey)) return true;
    for (const key of watchers.keys()) {
      if (isSameDirKey(key, dirKey)) return true;
    }
    return false;
  }

  function closeDirWatchers(dirKey) {
    for (const key of [...watchers.keys()]) {
      if (isSameDirKey(key, dirKey) || isSameDirKey(key, path.join(dirKey, 'jobs'))) {
        closeWatcher(key);
      }
    }
  }

  function releaseDirWatchers(dirKey) {
    released.mark(dirKey);
    closeDirWatchers(dirKey);
  }

  function restoreDirWatchers(dirKey) {
    released.unmark(dirKey);
    return ensureWatcher(dirKey);
  }

  function closeSupportWatchers() {
    if (refreshTimer) {
      clearTimeout(refreshTimer);
      refreshTimer = null;
    }
    indexWatch.close();
    trajectoriesWatch.close();
    released.clear();
  }

  function ensureSupportWatchers() {
    if (isClosed()) return;
    indexWatch.ensure(path.join(braidHomeDir(), 'repo-index'), scheduleRefresh);
    trajectoriesWatch.ensure(path.join(braidHomeDir(), 'trajectories'), scheduleRefresh);
  }

  function closeAll() {
    for (const key of [...watchers.keys()]) closeWatcher(key);
    closeSupportWatchers();
  }

  return {
    ensureWatcher,
    hasDirWatcher,
    closeDirWatchers,
    releaseDirWatchers,
    restoreDirWatchers,
    ensureSupportWatchers,
    closeSupportWatchers,
    closeAll,
    count: () => watchers.size,
  };
}

// Reconciles missing trajectory dirs when macOS FSEvents drops the initial <1ms mkdir event.
export function createPendingDirPoller(hasPending, onTick, intervalMs = PENDING_WATCH_POLL_MS) {
  let timer = null;
  const stop = () => {
    if (timer) clearInterval(timer);
    timer = null;
  };
  const sync = () => {
    if (!hasPending()) return stop();
    if (timer) return;
    timer = setInterval(() => {
      onTick();
      if (!hasPending()) stop();
    }, intervalMs);
    timer.unref?.();
  };
  return { sync, stop };
}
