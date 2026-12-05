import fs from 'node:fs';
import { repoRoot, workspaceStateDir } from '../job-store.mjs';
import { resolveBoardWorkspace } from '../sidebar-state.mjs';

const DEFAULT_MAX_CLIENTS = 16;
const DEFAULT_HEARTBEAT_MS = 15_000;
const DEFAULT_DEBOUNCE_MS = 120;

function formatSseFrame(event, data) {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

function safeWriteSse(client, chunk) {
  try {
    if (client.res.writableEnded || client.res.destroyed) return false;
    client.res.write(chunk);
    return true;
  } catch {
    return false;
  }
}

function resolveSseDirKey(workspace) {
  try {
    return workspaceStateDir(repoRoot(resolveBoardWorkspace(workspace || process.cwd())));
  } catch {
    return null;
  }
}

function writeSseError(res, error) {
  res.writeHead(503, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify({ ok: false, error }));
}

export function createSidecarSseHub({
  maxClients = DEFAULT_MAX_CLIENTS,
  heartbeatMs = DEFAULT_HEARTBEAT_MS,
  debounceMs = DEFAULT_DEBOUNCE_MS,
} = {}) {
  const clients = new Set();
  const watchers = new Map();
  let closed = false;

  function broadcastToDir(dirKey, payload) {
    const frame = formatSseFrame('board_changed', payload);
    for (const client of [...clients]) {
      if (dirKey && client.dirKey && client.dirKey !== dirKey) continue;
      if (!safeWriteSse(client, frame)) removeClient(client);
    }
  }

  function closeWatcher(dirKey) {
    const entry = watchers.get(dirKey);
    if (!entry) return;
    watchers.delete(dirKey);
    entry.clearTimer();
    try {
      entry.watcher.close();
    } catch {}
  }

  function ensureWatcher(dirKey) {
    if (!dirKey || watchers.has(dirKey) || closed || !fs.existsSync(dirKey)) return;
    let debounceTimer = null;
    try {
      const watcher = fs.watch(dirKey, { persistent: false }, (_eventType, filename) => {
        const name = String(filename || '');
        if (name && name.includes('.tmp-')) return;
        if (debounceTimer) clearTimeout(debounceTimer);
        debounceTimer = setTimeout(() => {
          debounceTimer = null;
          broadcastToDir(dirKey, { type: 'board_changed', file: name || 'state', ts: Date.now() });
        }, debounceMs);
      });
      watcher.on('error', () => closeWatcher(dirKey));
      watchers.set(dirKey, {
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

  function removeClient(client) {
    if (!clients.has(client)) return;
    clients.delete(client);
    if (client.heartbeat) clearInterval(client.heartbeat);
    try {
      if (!client.res.writableEnded) client.res.end();
    } catch {}
    if (client.dirKey && ![...clients].some((c) => c.dirKey === client.dirKey)) {
      closeWatcher(client.dirKey);
    }
  }

  function handleRequest(req, res, { workspace } = {}) {
    if (closed) return writeSseError(res, 'Sidecar SSE hub is closed.');
    if (clients.size >= maxClients) return writeSseError(res, 'Too many SSE subscribers.');
    const dirKey = resolveSseDirKey(workspace);
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-store, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    const client = { res, dirKey, heartbeat: null };
    clients.add(client);
    ensureWatcher(dirKey);
    safeWriteSse(client, formatSseFrame('ready', { ok: true, ts: Date.now() }));
    client.heartbeat = setInterval(() => {
      if (!safeWriteSse(client, ': heartbeat\n\n')) removeClient(client);
    }, heartbeatMs);
    client.heartbeat.unref?.();
    req.on('close', () => removeClient(client));
    res.on('error', () => removeClient(client));
  }

  function notifyWorkspace(workspace, reason = 'action') {
    if (closed || clients.size === 0) return;
    broadcastToDir(resolveSseDirKey(workspace), { type: 'board_changed', reason, ts: Date.now() });
  }

  function close() {
    closed = true;
    for (const c of [...clients]) removeClient(c);
    for (const key of [...watchers.keys()]) closeWatcher(key);
  }

  return { handleRequest, notifyWorkspace, close, clientCount: () => clients.size };
}
