import fs from 'node:fs';
import path from 'node:path';
import {
  braidHomeDir,
  canonicalDirPath,
  isSameDirPath,
  workspaceTrajectoryDir,
} from '../config.mjs';
import { repoRoot } from '../job-store.mjs';
import { resolveFamilyTrajectories } from '../repo-family.mjs';
import { resolveBoardWorkspace } from '../sidebar-state.mjs';

const DEFAULT_MAX_CLIENTS = 16;
const DEFAULT_HEARTBEAT_MS = 15_000;
const DEFAULT_DEBOUNCE_MS = 120;
const REFRESH_DEBOUNCE_MS = 200;
const PENDING_WATCH_POLL_MS = 250;
const JOB_ID_PATTERN = /^[a-z]+-[a-zA-Z0-9_-]+$/u;
const SSE_HEADERS = {
  'Content-Type': 'text/event-stream; charset=utf-8',
  'Cache-Control': 'no-cache, no-store, no-transform',
  'X-Accel-Buffering': 'no',
};

function formatSseFrame(event, data) {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

// `jobs/` filenames are `<jobId>.<kind>.jsonl` — the prefix before the first `.` is the job id.
function parseJobId(filename) {
  const prefix = String(filename || '').split('.')[0];
  return JOB_ID_PATTERN.test(prefix) ? prefix : null;
}

// A repo family shares `~/.braid/trajectories/*`; watch every sibling worktree, not just one.
function resolveFamilyDirKeys(workspace) {
  const boardWorkspace = resolveBoardWorkspace(workspace || process.cwd());
  const keys = [];
  try {
    keys.push(workspaceTrajectoryDir(repoRoot(boardWorkspace)));
  } catch {}
  try {
    for (const item of resolveFamilyTrajectories(boardWorkspace)) {
      if (item?.trajectory_dir) keys.push(item.trajectory_dir);
    }
  } catch {}
  return [...new Set(keys)];
}

function writeSseError(res, error) {
  res.writeHead(503, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify({ ok: false, error }));
}

function webSseError(error) {
  return Response.json(
    { ok: false, error },
    { status: 503, headers: { 'Cache-Control': 'no-store' } }
  );
}

// Live `events.jsonl` / `progress.json` writes land in `<trajectory>/jobs/`, which a
// root-directory watch never sees — watch both so SSE pushes immediately.
function dirWatchTargets(dirKey) {
  return [dirKey, path.join(dirKey, 'jobs')].filter((dir) => {
    try {
      return fs.statSync(dir).isDirectory();
    } catch {
      return false;
    }
  });
}

function isSameDirKey(a, b) {
  return isSameDirPath(a, b);
}

function subscribes(client, dirKey) {
  for (const key of client.dirKeys) {
    if (isSameDirKey(key, dirKey)) return true;
  }
  return false;
}

function subscribedByAnyone(clients, dirKey) {
  for (const client of clients) {
    if (subscribes(client, dirKey)) return true;
  }
  return false;
}

function sendToMatchingClients(clients, dirKeys, frame, removeClient) {
  for (const client of [...clients]) {
    if (dirKeys && !dirKeys.some((dirKey) => subscribes(client, dirKey))) continue;
    if (!client.send(frame)) removeClient(client);
  }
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

function statDirIdentity(dir) {
  try {
    const st = fs.statSync(dir, { bigint: true });
    return st.isDirectory() ? `${st.dev}:${st.ino}:${st.birthtimeNs}` : null;
  } catch {
    return null;
  }
}

// Tracks dirs explicitly released before deletion so pending-dir polling never re-opens a
// Windows handle while rmSync/renameSync runs, yet auto-clears once a new dir replaces it.
function createReleasedDirSet() {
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

function attachDirFsWatch({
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

function createDirWatcherRegistry({ debounceMs, isClosed, broadcastToDir, refreshFamily }) {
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

function createNodeSseClient(res, workspace, dirKeys, clientId = null, pinnedDir = null) {
  return {
    clientId,
    workspace,
    dirKeys,
    pinnedDir,
    heartbeat: null,
    send(chunk) {
      try {
        if (res.writableEnded || res.destroyed) return false;
        res.write(chunk);
        return true;
      } catch {
        return false;
      }
    },
    end() {
      try {
        if (!res.writableEnded) res.end();
      } catch {}
    },
  };
}

function createWebSseClient({
  workspace,
  dirKeys,
  clientId = null,
  pinnedDir = null,
  signal,
  attach,
  remove,
}) {
  const encoder = new TextEncoder();
  let client = null;
  const stream = new ReadableStream({
    start(controller) {
      client = {
        clientId,
        workspace,
        dirKeys,
        pinnedDir,
        heartbeat: null,
        send(chunk) {
          try {
            controller.enqueue(encoder.encode(chunk));
            return true;
          } catch {
            return false;
          }
        },
        end() {
          try {
            controller.close();
          } catch {}
        },
      };
      attach(client);
      if (signal?.aborted) remove(client);
      else signal?.addEventListener?.('abort', () => remove(client), { once: true });
    },
    cancel() {
      if (client) remove(client);
    },
  });
  return new Response(stream, { status: 200, headers: SSE_HEADERS });
}

function evictMatchingOrOldest(clients, maxClients, evictOldest, clientId, removeClient) {
  if (clientId) {
    for (const existing of [...clients]) {
      if (existing.clientId === clientId) removeClient(existing);
    }
  }
  while (evictOldest && clients.size >= maxClients) {
    const oldest = clients.values().next().value;
    if (!oldest) break;
    // Tell a different view it lost the pool so it degrades to polling instead of reconnecting
    // in a 3s ping-pong storm with the other views.
    if (!clientId || oldest.clientId !== clientId) {
      oldest.send(formatSseFrame('evicted', { reason: 'max_clients', ts: Date.now() }));
    }
    removeClient(oldest);
  }
}

function broadcastBoardChanged(clients, dirKeys, reason, removeClient) {
  const frame = formatSseFrame('board_changed', { type: 'board_changed', reason, ts: Date.now() });
  sendToMatchingClients(clients, dirKeys && dirKeys.length ? dirKeys : null, frame, removeClient);
}

function watchChangedFrame() {
  return formatSseFrame('board_changed', {
    type: 'board_changed',
    reason: 'watch',
    ts: Date.now(),
  });
}

// Re-resolve one client's watched dirs; returns how many watchers were newly attached.
function refreshClientDirs(client, clients, registry) {
  const next = client.pinnedDir
    ? new Set([client.pinnedDir])
    : new Set(resolveFamilyDirKeys(client.workspace));
  let attached = 0;
  for (const dirKey of next) attached += registry.ensureWatcher(dirKey);
  const stale = [...client.dirKeys].filter(
    (dirKey) => ![...next].some((key) => isSameDirKey(key, dirKey))
  );
  client.dirKeys = next;
  for (const dirKey of stale) {
    if (!subscribedByAnyone(clients, dirKey)) registry.closeDirWatchers(dirKey);
  }
  return attached;
}

function hasUnwatchedClientDir(clients, registry) {
  for (const client of clients) {
    for (const dirKey of client.dirKeys) {
      if (!registry.hasDirWatcher(dirKey)) return true;
    }
  }
  return false;
}

function pollPendingClientDirs(clients, registry, removeClient) {
  for (const client of [...clients]) {
    let attached = 0;
    for (const dirKey of client.dirKeys) {
      if (!registry.hasDirWatcher(dirKey)) attached += registry.ensureWatcher(dirKey);
    }
    if (attached > 0 && !client.send(watchChangedFrame())) removeClient(client);
  }
}

// Reconciles missing trajectory dirs when macOS FSEvents drops the initial <1ms mkdir event.
function createPendingDirPoller(hasPending, onTick, intervalMs = PENDING_WATCH_POLL_MS) {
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

function attachNodeSseRequest(req, res, client, attachClient, removeClient) {
  req.socket?.setNoDelay?.(true);
  res.writeHead(200, { ...SSE_HEADERS, Connection: 'keep-alive' });
  res.flushHeaders?.();
  attachClient(client);
  const cleanup = () => removeClient(client);
  req.on('close', cleanup);
  res.on('close', cleanup);
  res.on('error', cleanup);
}

export function createSidecarSseHub({
  maxClients = DEFAULT_MAX_CLIENTS,
  evictOldest = false,
  heartbeatMs = DEFAULT_HEARTBEAT_MS,
  debounceMs = DEFAULT_DEBOUNCE_MS,
} = {}) {
  const clients = new Set();
  let closed = false;
  const registry = createDirWatcherRegistry({
    debounceMs,
    isClosed: () => closed,
    broadcastToDir,
    refreshFamily: () => refreshClients(),
  });
  const pendingPoller = createPendingDirPoller(
    () => !closed && hasUnwatchedClientDir(clients, registry),
    () => pollPendingClientDirs(clients, registry, removeClient)
  );

  function broadcastToDir(dirKey, payload) {
    const frame = formatSseFrame('board_changed', payload);
    sendToMatchingClients(clients, dirKey ? [dirKey] : null, frame, removeClient);
  }

  function refreshClients() {
    if (closed) return;
    for (const client of [...clients]) {
      // Writes made while the dir was not watchable (FSEvents startup, debounce) are invisible,
      // so a newly attached watcher must still make the client re-read the board.
      if (refreshClientDirs(client, clients, registry) === 0) continue;
      if (!client.send(watchChangedFrame())) removeClient(client);
    }
    pendingPoller.sync();
  }

  function removeClient(client) {
    if (!clients.has(client)) return;
    clients.delete(client);
    if (client.heartbeat) clearInterval(client.heartbeat);
    client.end();
    for (const dirKey of client.dirKeys) {
      if (!subscribedByAnyone(clients, dirKey)) registry.closeDirWatchers(dirKey);
    }
    if (clients.size === 0) {
      registry.closeSupportWatchers();
      pendingPoller.stop();
    } else {
      pendingPoller.sync();
    }
  }

  function attachClient(client) {
    clients.add(client);
    for (const dirKey of client.dirKeys) registry.ensureWatcher(dirKey);
    registry.ensureSupportWatchers();
    pendingPoller.sync();
    client.send(formatSseFrame('ready', { ok: true, ts: Date.now() }));
    client.heartbeat = setInterval(() => {
      if (!client.send(': heartbeat\n\n')) removeClient(client);
    }, heartbeatMs);
    client.heartbeat.unref?.();
  }

  function admit(clientId) {
    if (closed) return { error: 'Sidecar SSE hub is closed.' };
    const cid = typeof clientId === 'string' && clientId.trim() ? clientId.trim() : null;
    evictMatchingOrOldest(clients, maxClients, evictOldest, cid, removeClient);
    return clients.size >= maxClients ? { error: 'Too many SSE subscribers.' } : { cid };
  }

  function handleRequest(req, res, { workspace, trajectoryDir = null, clientId = null } = {}) {
    const slot = admit(clientId);
    if (slot.error) return writeSseError(res, slot.error);
    const pinnedDir = trajectoryDir || null;
    const dirKeys = new Set(pinnedDir ? [pinnedDir] : resolveFamilyDirKeys(workspace));
    const client = createNodeSseClient(res, workspace, dirKeys, slot.cid, pinnedDir);
    attachNodeSseRequest(req, res, client, attachClient, removeClient);
  }

  function createWebStreamResponse({ workspace, clientId = null, signal } = {}) {
    const slot = admit(clientId);
    if (slot.error) return webSseError(slot.error);
    return createWebSseClient({
      workspace,
      dirKeys: new Set(resolveFamilyDirKeys(workspace)),
      clientId: slot.cid,
      signal,
      attach: attachClient,
      remove: removeClient,
    });
  }

  function notifyWorkspace(workspace, reason = 'action') {
    if (closed || clients.size === 0) return;
    broadcastBoardChanged(clients, resolveFamilyDirKeys(workspace), reason, removeClient);
  }

  function releaseDirWatcher(dirKey) {
    if (!dirKey) return;
    registry.releaseDirWatchers(dirKey);
    pendingPoller.sync();
  }

  // Re-attach after a refused deletion: Windows keeps `fs.watch` handles open, so the caller
  // must close them before renaming and restore them when the rename never happens.
  function ensureDirWatchers(dirKey) {
    if (!dirKey || !subscribedByAnyone(clients, dirKey)) return;
    registry.restoreDirWatchers(dirKey);
    pendingPoller.sync();
  }

  function notifyTrajectoriesChanged(reason = 'trajectory:delete', { dirKeys = null } = {}) {
    if (closed || clients.size === 0) return;
    broadcastBoardChanged(clients, dirKeys, reason, removeClient);
  }

  function close() {
    closed = true;
    pendingPoller.stop();
    for (const client of [...clients]) removeClient(client);
    registry.closeAll();
  }

  return {
    handleRequest,
    resolveFamilyDirKeys,
    notifyWorkspace,
    releaseDirWatcher,
    ensureDirWatchers,
    notifyTrajectoriesChanged,
    createWebStreamResponse,
    close,
    clientCount: () => clients.size,
    watcherCount: () => registry.count(),
  };
}
