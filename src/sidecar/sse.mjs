import fs from 'node:fs';
import path from 'node:path';
import { braidHomeDir, workspaceTrajectoryDir } from '../config.mjs';
import { repoRoot } from '../job-store.mjs';
import { resolveFamilyTrajectories } from '../repo-family.mjs';
import { resolveBoardWorkspace } from '../sidebar-state.mjs';

const DEFAULT_MAX_CLIENTS = 16;
const DEFAULT_HEARTBEAT_MS = 15_000;
const DEFAULT_DEBOUNCE_MS = 120;
const REFRESH_DEBOUNCE_MS = 200;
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
  return (
    (process.platform === 'win32' ? a.toLowerCase() : a) ===
    (process.platform === 'win32' ? b.toLowerCase() : b)
  );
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

function createDirWatcherRegistry({ debounceMs, isClosed, broadcastToDir, refreshFamily }) {
  const watchers = new Map();
  let indexWatcher = null;
  let refreshTimer = null;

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
    let debounceTimer = null;
    let lastFile = '';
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
        ...(jobId ? { jobId } : {}),
        ...(jobIds.length > 0 ? { jobIds } : {}),
        ts: Date.now(),
      });
    };
    try {
      const watcher = fs.watch(dir, { persistent: false }, (_eventType, filename) => {
        const name = String(filename || '');
        if (name && name.includes('.tmp-')) return;
        // `jobs/` may appear after connect; pick it up on the next root-directory event.
        if (dir === dirKey) ensureWatcher(dirKey);
        if (name) lastFile = name;
        const jobId = dir === dirKey ? null : parseJobId(name);
        if (jobId) pendingJobIds.add(jobId);
        const now = Date.now();
        if (!firstEventAt) firstEventAt = now;
        if (debounceTimer) clearTimeout(debounceTimer);
        // Trailing debounce with a hard max-wait cap so a high-frequency stream cannot starve us.
        const wait = Math.max(0, Math.min(debounceMs, MAX_WAIT_MS - (now - firstEventAt)));
        debounceTimer = setTimeout(flush, wait);
      });
      watcher.on('error', () => closeWatcher(dir));
      watchers.set(dir, {
        watcher,
        clearTimer: () => {
          if (debounceTimer) {
            clearTimeout(debounceTimer);
            debounceTimer = null;
          }
        },
      });
    } catch {}
  }

  function ensureWatcher(dirKey) {
    if (!dirKey || isClosed()) return;
    for (const dir of dirWatchTargets(dirKey)) {
      if (!watchers.has(dir)) addWatcher(dirKey, dir);
    }
  }

  function closeDirWatchers(dirKey) {
    for (const key of [...watchers.keys()]) {
      if (isSameDirKey(key, dirKey) || isSameDirKey(key, path.join(dirKey, 'jobs'))) {
        closeWatcher(key);
      }
    }
  }

  function closeIndexWatcher() {
    if (refreshTimer) {
      clearTimeout(refreshTimer);
      refreshTimer = null;
    }
    if (!indexWatcher) return;
    try {
      indexWatcher.close();
    } catch {}
    indexWatcher = null;
  }

  // New sibling worktrees register into `~/.braid/repo-index`; refresh family dirs on that write.
  function ensureIndexWatcher() {
    if (isClosed() || indexWatcher) return;
    const indexDir = path.join(braidHomeDir(), 'repo-index');
    try {
      fs.mkdirSync(indexDir, { recursive: true });
      indexWatcher = fs.watch(indexDir, { persistent: false }, () => {
        if (refreshTimer) clearTimeout(refreshTimer);
        refreshTimer = setTimeout(() => {
          refreshTimer = null;
          refreshFamily();
        }, REFRESH_DEBOUNCE_MS);
      });
      indexWatcher.on('error', () => closeIndexWatcher());
    } catch {}
  }

  function closeAll() {
    for (const key of [...watchers.keys()]) closeWatcher(key);
    closeIndexWatcher();
  }

  return {
    ensureWatcher,
    closeDirWatchers,
    ensureIndexWatcher,
    closeIndexWatcher,
    closeAll,
    count: () => watchers.size,
  };
}

function createNodeSseClient(res, workspace, dirKeys, clientId = null) {
  return {
    clientId,
    workspace,
    dirKeys,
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

function createWebSseClient({ workspace, dirKeys, clientId = null, signal, attach, remove }) {
  const encoder = new TextEncoder();
  let client = null;
  const stream = new ReadableStream({
    start(controller) {
      client = {
        clientId,
        workspace,
        dirKeys,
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
    removeClient(oldest);
  }
}

function broadcastBoardChanged(clients, dirKeys, reason, removeClient) {
  const frame = formatSseFrame('board_changed', { type: 'board_changed', reason, ts: Date.now() });
  sendToMatchingClients(clients, dirKeys && dirKeys.length ? dirKeys : null, frame, removeClient);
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

  function broadcastToDir(dirKey, payload) {
    const frame = formatSseFrame('board_changed', payload);
    sendToMatchingClients(clients, dirKey ? [dirKey] : null, frame, removeClient);
  }

  function refreshClients() {
    if (closed) return;
    for (const client of [...clients]) {
      const next = new Set(resolveFamilyDirKeys(client.workspace));
      for (const dirKey of next) registry.ensureWatcher(dirKey);
      const stale = [...client.dirKeys].filter(
        (dirKey) => ![...next].some((key) => isSameDirKey(key, dirKey))
      );
      client.dirKeys = next;
      for (const dirKey of stale) {
        if (!subscribedByAnyone(clients, dirKey)) registry.closeDirWatchers(dirKey);
      }
    }
  }

  function removeClient(client) {
    if (!clients.has(client)) return;
    clients.delete(client);
    if (client.heartbeat) clearInterval(client.heartbeat);
    client.end();
    for (const dirKey of client.dirKeys) {
      if (!subscribedByAnyone(clients, dirKey)) registry.closeDirWatchers(dirKey);
    }
    if (clients.size === 0) registry.closeIndexWatcher();
  }

  function attachClient(client) {
    clients.add(client);
    for (const dirKey of client.dirKeys) registry.ensureWatcher(dirKey);
    registry.ensureIndexWatcher();
    client.send(formatSseFrame('ready', { ok: true, ts: Date.now() }));
    client.heartbeat = setInterval(() => {
      if (!client.send(': heartbeat\n\n')) removeClient(client);
    }, heartbeatMs);
    client.heartbeat.unref?.();
  }

  function handleRequest(req, res, { workspace, clientId = null } = {}) {
    if (closed) return writeSseError(res, 'Sidecar SSE hub is closed.');
    const cid = typeof clientId === 'string' && clientId.trim() ? clientId.trim() : null;
    evictMatchingOrOldest(clients, maxClients, evictOldest, cid, removeClient);
    if (clients.size >= maxClients) return writeSseError(res, 'Too many SSE subscribers.');
    const dirKeys = new Set(resolveFamilyDirKeys(workspace));
    req.socket?.setNoDelay?.(true);
    res.writeHead(200, { ...SSE_HEADERS, Connection: 'keep-alive' });
    res.flushHeaders?.();
    const client = createNodeSseClient(res, workspace, dirKeys, cid);
    attachClient(client);
    const cleanup = () => removeClient(client);
    req.on('close', cleanup);
    res.on('close', cleanup);
    res.on('error', cleanup);
  }

  function createWebStreamResponse({ workspace, clientId = null, signal } = {}) {
    if (closed) return webSseError('Sidecar SSE hub is closed.');
    const cid = typeof clientId === 'string' && clientId.trim() ? clientId.trim() : null;
    evictMatchingOrOldest(clients, maxClients, evictOldest, cid, removeClient);
    if (clients.size >= maxClients) return webSseError('Too many SSE subscribers.');
    return createWebSseClient({
      workspace,
      dirKeys: new Set(resolveFamilyDirKeys(workspace)),
      clientId: cid,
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
    if (dirKey) registry.closeDirWatchers(dirKey);
  }

  // Re-attach after a refused deletion: Windows keeps `fs.watch` handles open, so the caller
  // must close them before renaming and restore them when the rename never happens.
  function ensureDirWatchers(dirKey) {
    if (dirKey && subscribedByAnyone(clients, dirKey)) registry.ensureWatcher(dirKey);
  }

  function notifyTrajectoriesChanged(reason = 'trajectory:delete', { dirKeys = null } = {}) {
    if (closed || clients.size === 0) return;
    broadcastBoardChanged(clients, dirKeys, reason, removeClient);
  }

  function close() {
    closed = true;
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
