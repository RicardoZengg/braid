#!/usr/bin/env node
import fs from 'node:fs';
import { createServer } from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { executeControlAction, resolveControlWorkspace } from '../control-actions.mjs';
import { resolveTrajectoryDirById } from '../job-manage.mjs';
import { evaluateSidecarRequest } from './security.mjs';
import { createSidecarSseHub } from './sse.mjs';

const SIDECAR_DIR = path.dirname(fileURLToPath(import.meta.url));
const UI_DIR = path.resolve(SIDECAR_DIR, '..', 'ui');
const BIND_HOST = '127.0.0.1';
const MAX_JSON_BODY_BYTES = 64 * 1024;
const SESSION_TITLES_TTL_MS = 30_000;
// An unreachable language server would otherwise stall every board/trajectory poll by 800ms.
const SESSION_TITLES_FAIL_COOLDOWN_MS = 20_000;
const WHATWG_BAD_PORTS = new Set([
  1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669,
  6679, 6697, 10080,
]);

let agyTitlesCache = { at: 0, map: {} };

export function isWhatwgBadPort(port) {
  const n = Number(port);
  return !Number.isInteger(n) || n < 1024 || WHATWG_BAD_PORTS.has(n);
}

function deferAgyTitlesRetry(now) {
  agyTitlesCache = {
    at: now - (SESSION_TITLES_TTL_MS - SESSION_TITLES_FAIL_COOLDOWN_MS),
    map: agyTitlesCache.map,
  };
  return agyTitlesCache.map;
}

async function fetchAgySessionTitles() {
  const lsAddr = String(process.env.ANTIGRAVITY_LS_ADDRESS || '').trim();
  const csrf = String(process.env.ANTIGRAVITY_CSRF_TOKEN || '').trim();
  if (!lsAddr || !csrf) return {};
  const now = Date.now();
  if (now - agyTitlesCache.at < SESSION_TITLES_TTL_MS) return agyTitlesCache.map;
  try {
    const res = await fetch(`http://${lsAddr}/product.v1.ConversationService/ListConversations`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Connect-Protocol-Version': '1',
        'x-antigravity-csrf-token': csrf,
      },
      body: JSON.stringify({ pageSize: 100, includeArchived: true }),
      signal: AbortSignal.timeout(800),
    });
    if (!res.ok) return deferAgyTitlesRetry(now);
    const data = await res.json();
    const map = {};
    for (const c of Array.isArray(data?.conversations) ? data.conversations : []) {
      const id = c?.id;
      const title = (c?.annotations?.title || c?.state?.summary || '').trim();
      if (id && title) map[id] = title;
    }
    agyTitlesCache = { at: now, map };
    return map;
  } catch {
    return deferAgyTitlesRetry(now);
  }
}

const STATIC_FILES = {
  '/board.css': {
    file: path.join(UI_DIR, 'braid-board.css'),
    type: 'text/css; charset=utf-8',
  },
  '/board.js': {
    file: path.join(UI_DIR, 'braid-board.js'),
    type: 'application/javascript; charset=utf-8',
  },
  '/sidecar-bridge.js': {
    file: path.join(SIDECAR_DIR, 'sidecar-bridge.js'),
    type: 'application/javascript; charset=utf-8',
  },
};

const INDEX_HTML =
  '<!DOCTYPE html>\n' +
  '<html lang="en">\n' +
  '<head>\n' +
  '  <meta charset="utf-8" />\n' +
  '  <meta name="viewport" content="width=device-width, initial-scale=1" />\n' +
  '  <title>Braid</title>\n' +
  '  <link rel="stylesheet" href="/board.css" />\n' +
  '</head>\n' +
  '<body>\n' +
  '  <div id="braid-root" style="height:100vh;width:100vw;overflow:hidden"></div>\n' +
  '  <script src="/board.js"></script>\n' +
  '  <script src="/sidecar-bridge.js"></script>\n' +
  '</body>\n' +
  '</html>\n';

function sendResponse(res, status, contentType, body) {
  res.writeHead(status, {
    'Content-Type': contentType,
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function sendJson(res, status, payload) {
  sendResponse(res, status, 'application/json; charset=utf-8', JSON.stringify(payload));
}

function parseBoolParam(raw) {
  const val = String(raw || '')
    .trim()
    .toLowerCase();
  return val === '1' || val === 'true';
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let total = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > MAX_JSON_BODY_BYTES) {
        reject(new Error('Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(buf);
    });
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8').trim();
      if (!text) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(text));
      } catch {
        reject(new Error('Invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

async function readPostJson(req, res) {
  if (req.method !== 'POST') {
    sendJson(res, 405, { ok: false, error: 'Method Not Allowed' });
    return null;
  }
  try {
    return await readJsonBody(req);
  } catch (err) {
    sendJson(res, 400, { ok: false, error: err.message });
    return null;
  }
}

async function serveBoardGet(res, url, wsParam, trajParam, workspaceFallback) {
  const resolved = resolveControlWorkspace({
    workspace: wsParam,
    trajectoryId: trajParam,
    fallback: workspaceFallback,
    action: trajParam ? 'trajectory:jobs' : 'list',
  });
  if (!resolved.ok) {
    if (resolved.existsEmpty) {
      sendJson(res, 200, { ok: true, workspace: '', jobs: [], session_titles: {} });
    } else {
      sendJson(res, 404, { ok: false, error: resolved.error });
    }
    return true;
  }
  const conv =
    url.searchParams.get('conversationId') || process.env.ANTIGRAVITY_CONVERSATION_ID || null;
  const out = await executeControlAction({
    action: trajParam ? 'trajectory:jobs' : 'list',
    workspace: resolved.workspace,
    trajectoryDir: resolved.trajectoryDir,
    sessionId: conv,
    liveTitles: await fetchAgySessionTitles(),
    currentHost: 'agy',
  });
  sendJson(res, out.status, out.body);
  return true;
}

async function serveJobOrDiffGet(res, url, wsParam, trajParam, workspaceFallback) {
  const action =
    url.pathname === '/api/job'
      ? 'detail'
      : url.pathname === '/api/export-markdown'
        ? 'export-markdown'
        : 'diff';
  const resolved = resolveControlWorkspace({
    workspace: wsParam,
    trajectoryId: trajParam,
    fallback: workspaceFallback,
    action,
  });
  if (!resolved.ok) {
    sendJson(res, 404, { ok: false, error: resolved.error });
    return true;
  }
  const out = await executeControlAction({
    action,
    workspace: resolved.workspace,
    trajectoryDir: resolved.trajectoryDir,
    payload: {
      id: url.searchParams.get('id') || '',
      full: parseBoolParam(url.searchParams.get('full')),
      includeThread: url.searchParams.get('includeThread') !== '0',
    },
    currentHost: 'agy',
  });
  sendJson(res, out.status, out.body);
  return true;
}

async function buildSimpleGetAction(url, ws) {
  if (url.pathname === '/api/doctor') return { action: 'doctor', currentHost: 'agy' };
  if (url.pathname === '/api/usage') {
    const days = url.searchParams.get('days');
    return {
      action: 'usage',
      workspace: ws,
      payload: {
        allWorkspaces: parseBoolParam(url.searchParams.get('all')),
        days: days ? Number(days) : 30,
      },
      currentHost: 'agy',
    };
  }
  if (url.pathname === '/api/models') {
    return {
      action: 'models',
      workspace: ws,
      payload: {
        target: url.searchParams.get('target') || '',
        refresh: parseBoolParam(url.searchParams.get('refresh')),
        fast: parseBoolParam(url.searchParams.get('fast')),
      },
      currentHost: 'agy',
    };
  }
  if (url.pathname === '/api/settings') {
    return {
      action: 'settings:get',
      workspace: ws,
      payload: { includeTargets: parseBoolParam(url.searchParams.get('targets')) },
      currentHost: 'agy',
    };
  }
  if (url.pathname === '/api/trajectories') {
    return {
      action: 'trajectories:list',
      workspace: ws,
      liveTitles: await fetchAgySessionTitles(),
      currentHost: 'agy',
    };
  }
  return null;
}

async function serveGetRoute(res, url, workspaceFallback) {
  if (url.pathname === '/') {
    sendResponse(res, 200, 'text/html; charset=utf-8', INDEX_HTML);
    return true;
  }
  if (Object.prototype.hasOwnProperty.call(STATIC_FILES, url.pathname)) {
    const asset = STATIC_FILES[url.pathname];
    sendResponse(res, 200, asset.type, fs.readFileSync(asset.file, 'utf8'));
    return true;
  }
  const trajParam = String(url.searchParams.get('trajectoryId') || '').trim();
  const wsParam = url.searchParams.get('workspace') || '';
  if (url.pathname === '/api/board') {
    return serveBoardGet(res, url, wsParam, trajParam, workspaceFallback);
  }
  if (
    url.pathname === '/api/job' ||
    url.pathname === '/api/diff' ||
    url.pathname === '/api/export-markdown'
  ) {
    return serveJobOrDiffGet(res, url, wsParam, trajParam, workspaceFallback);
  }
  const simple = await buildSimpleGetAction(url, wsParam || workspaceFallback || process.cwd());
  if (!simple) return false;
  const out = await executeControlAction(simple);
  if (url.pathname === '/api/trajectories' && !out.body.session_titles) {
    out.body.session_titles = {};
  }
  sendJson(res, out.status, out.body);
  return true;
}

const POST_ROUTE_ACTIONS = {
  '/api/cancel': 'cancel',
  '/api/delete': 'delete',
  '/api/trajectory/delete': 'trajectory:delete',
  '/api/archive': 'archive',
  '/api/continue': 'continue',
  '/api/restart': 'restart',
  '/api/handoff': 'handoff',
  '/api/worktree/cleanup': 'worktree:cleanup',
  '/api/workflow/approve': 'workflow:approve',
  '/api/config': 'config',
  '/api/settings': 'settings:patch',
  '/api/open-config': 'open-config',
};

// Windows refuses to rename a directory while `fs.watch` holds handles inside it, so the watcher
// must be released BEFORE the delete and restored if the delete is refused.
async function deleteTrajectoryUnwatched(sseHub, targetDir, action) {
  if (targetDir) sseHub.releaseDirWatcher(targetDir);
  try {
    const out = await executeControlAction(action);
    if (!out.ok && targetDir) sseHub.ensureDirWatchers(targetDir);
    return out;
  } catch (err) {
    if (targetDir) sseHub.ensureDirWatchers(targetDir);
    throw err;
  }
}

function notifyTrajectoryDeleted(sseHub, before, out) {
  if (out.body?.trajectory_dir) sseHub.releaseDirWatcher(out.body.trajectory_dir);
  // Only clients on the deleted trajectory's repo family need to refresh.
  const dirKeys =
    before?.ok && before.workspace
      ? sseHub.resolveFamilyDirKeys(before.workspace)
      : [out.body?.trajectory_dir].filter(Boolean);
  sseHub.notifyTrajectoriesChanged('trajectory:delete', { dirKeys });
}

async function serveTrajectoryDeletePost(res, url, body, workspaceFallback, sseHub) {
  const activeWs = body.workspace || url.searchParams.get('workspace') || workspaceFallback || '';
  const trajId = String(body.trajectoryId || body.id || '').trim();
  const before =
    trajId && sseHub
      ? resolveControlWorkspace({ workspace: activeWs || null, trajectoryId: trajId })
      : null;
  // The exact dir being deleted is not the same as the isolated control workspace.
  const targetDir = trajId && !body.dryRun ? resolveTrajectoryDirById(trajId) : null;
  const out = await deleteTrajectoryUnwatched(sseHub, targetDir, {
    action: 'trajectory:delete',
    workspace: activeWs || null,
    payload: body,
    currentHost: 'agy',
  });
  if (out.ok && sseHub) notifyTrajectoryDeleted(sseHub, before, out);
  sendJson(res, out.status, out.body);
  return true;
}

async function servePostRoute(req, res, url, workspaceFallback, sseHub) {
  const action = POST_ROUTE_ACTIONS[url.pathname];
  if (!action) return false;
  const body = await readPostJson(req, res);
  if (!body) return true;
  if (action === 'trajectory:delete') {
    return serveTrajectoryDeletePost(res, url, body, workspaceFallback, sseHub);
  }
  const traj = typeof body.trajectoryId === 'string' ? body.trajectoryId.trim() : '';
  const resolved = resolveControlWorkspace({
    workspace: body.workspace || url.searchParams.get('workspace') || '',
    trajectoryId: traj,
    fallback: workspaceFallback,
    action,
  });
  if (!resolved.ok) {
    sendJson(res, 404, { ok: false, error: resolved.error });
    return true;
  }
  const merged = { ...body };
  if (!merged.id && !merged.jobId && url.searchParams.get('id')) {
    merged.id = url.searchParams.get('id');
  }
  const out = await executeControlAction({
    action,
    workspace: resolved.workspace,
    trajectoryDir: resolved.trajectoryDir,
    payload: merged,
    currentHost: 'agy',
  });
  if (out.ok && sseHub) {
    if (resolved.workspace) sseHub.notifyWorkspace(resolved.workspace, action);
    else if (resolved.trajectoryDir) {
      sseHub.notifyTrajectoriesChanged(action, { dirKeys: [resolved.trajectoryDir] });
    }
  }
  sendJson(res, out.status, out.body);
  return true;
}

export function startSidecarServer({
  port,
  token,
  workspaceFallback,
  quiet = false,
  strictReadAuth = false,
  allowedHosts,
} = {}) {
  const listenPort =
    port !== undefined ? Number(port) : Number(process.env.ANTIGRAVITY_SIDECAR_WEB_PORT || 0);
  const expectedToken =
    token !== undefined
      ? String(token || '')
      : String(process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN || '');
  const enforceReadAuth = Boolean(strictReadAuth) || process.env.BRAID_UI_STRICT_READ_AUTH === '1';
  // Keep active SSE streams well below Chromium's 6-connection HTTP/1.1 per-origin limit
  // so long-lived streams can never starve API fetches behind a local reverse proxy.
  const sseHub = createSidecarSseHub({ maxClients: 2, evictOldest: true });

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', `http://${BIND_HOST}`);
      const guard = evaluateSidecarRequest(req, url, {
        expectedToken,
        strictReadAuth: enforceReadAuth,
        allowedHosts,
      });
      if (!guard.ok) {
        sendJson(res, guard.status, { ok: false, error: guard.error });
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/events') {
        const wsParam = url.searchParams.get('workspace') || '';
        const trajParam = String(url.searchParams.get('trajectoryId') || '').trim();
        const resolved = resolveControlWorkspace({
          workspace: wsParam,
          trajectoryId: trajParam,
          fallback: workspaceFallback,
        });
        if (!resolved.ok) {
          sendJson(res, 404, { ok: false, error: resolved.error });
          return;
        }
        const clientId = String(url.searchParams.get('clientId') || '').trim() || null;
        sseHub.handleRequest(req, res, {
          workspace: resolved.workspace,
          trajectoryDir: resolved.trajectoryDir,
          clientId,
        });
        return;
      }
      if (req.method === 'GET' && (await serveGetRoute(res, url, workspaceFallback))) {
        return;
      }
      if (await servePostRoute(req, res, url, workspaceFallback, sseHub)) {
        return;
      }
      sendJson(res, 404, { ok: false, error: 'Not Found' });
    } catch (err) {
      sendJson(res, 500, { ok: false, error: err?.message || 'Internal server error' });
    }
  });

  async function bindAvoidingBadPorts() {
    if (listenPort !== 0) {
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(listenPort, BIND_HOST, resolve);
      });
      return;
    }
    const held = [];
    try {
      for (let attempt = 0; attempt < 24; attempt += 1) {
        const probe = net.createServer();
        const portNum = await new Promise((resolve, reject) => {
          probe.once('error', reject);
          probe.listen(0, BIND_HOST, () => resolve(probe.address()?.port || 0));
        });
        if (!isWhatwgBadPort(portNum)) {
          await new Promise((done) => probe.close(() => done()));
          await new Promise((resolve, reject) => {
            server.once('error', reject);
            server.listen(portNum, BIND_HOST, resolve);
          });
          return;
        }
        held.push(probe);
      }
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, BIND_HOST, resolve);
      });
    } finally {
      for (const s of held) {
        try {
          s.close();
        } catch {}
      }
    }
  }

  return bindAvoidingBadPorts().then(() => {
    const addr = server.address();
    const actualPort = typeof addr === 'object' && addr ? addr.port : listenPort;
    if (!quiet) {
      process.stdout.write(`[sidecar] listening on ${BIND_HOST}:${actualPort}\n`);
    }
    return {
      server,
      host: BIND_HOST,
      port: actualPort,
      url: `http://${BIND_HOST}:${actualPort}`,
      close: () =>
        new Promise((done) => {
          sseHub.close();
          server.closeAllConnections?.();
          server.close(() => done());
        }),
    };
  });
}

function parseCliPortArg(argv) {
  const idx = argv.indexOf('--port');
  if (idx >= 0 && argv[idx + 1] !== undefined) return Number(argv[idx + 1]);
  return undefined;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const cliPort = parseCliPortArg(process.argv.slice(2));
  const started = await startSidecarServer({ port: cliPort });
  const shutdown = () => {
    void started.close().then(() => {
      process.exitCode = 0;
    });
  };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
}
