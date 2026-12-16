import { workspaceTrajectoryDir } from '../config.mjs';
import { repoRoot } from '../job-store.mjs';
import { resolveFamilyTrajectories } from '../repo-family.mjs';
import { resolveBoardWorkspace } from '../sidebar-state.mjs';
import {
  attachDirFsWatch,
  createDirWatcherRegistry,
  createPendingDirPoller,
  createReleasedDirSet,
  dirWatchTargets,
  isSameDirKey,
  statDirIdentity,
} from './sse-watch.mjs';

export {
  attachDirFsWatch,
  createDirWatcherRegistry,
  createPendingDirPoller,
  createReleasedDirSet,
  dirWatchTargets,
  isSameDirKey,
  statDirIdentity,
};

const DEFAULT_MAX_CLIENTS = 16;
const DEFAULT_HEARTBEAT_MS = 15_000;
const DEFAULT_DEBOUNCE_MS = 120;
const SSE_HEADERS = {
  'Content-Type': 'text/event-stream; charset=utf-8',
  'Cache-Control': 'no-cache, no-store, no-transform',
  'X-Accel-Buffering': 'no',
};

function formatSseFrame(event, data) {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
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
