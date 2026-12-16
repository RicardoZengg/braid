#!/usr/bin/env node
import { createServer } from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  executeControlAction,
  GLOBAL_CONTROL_ACTIONS,
  resolveControlWorkspace,
} from '../control-actions.mjs';
import { etagMatches } from '../board-cache.mjs';
import { createAgyDeletedProbe, reconcileDeletedHostSessions } from '../host-session-sync.mjs';
import { resolveTrajectoryDirById } from '../job-manage.mjs';
import { evaluateSidecarRequest } from './security.mjs';
import { createSidecarSseHub } from './sse.mjs';
import { serveStaticAsset } from './static-cache.mjs';

const BIND_HOST = '127.0.0.1';
const MAX_JSON_BODY_BYTES = 64 * 1024;
const SESSION_TITLES_TTL_MS = 30_000;
// An unreachable language server would otherwise stall every board/trajectory poll by 800ms.
const SESSION_TITLES_FAIL_COOLDOWN_MS = 20_000;
const WHATWG_BAD_PORTS = new Set([
  1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669,
  6679, 6697, 10080,
]);

let agySessionsCache = { at: 0, map: {}, liveIds: new Set() };

export function isWhatwgBadPort(port) {
  const n = Number(port);
  return !Number.isInteger(n) || n < 1024 || WHATWG_BAD_PORTS.has(n);
}

function deferAgyTitlesRetry(now) {
  agySessionsCache = {
    at: now - (SESSION_TITLES_TTL_MS - SESSION_TITLES_FAIL_COOLDOWN_MS),
    map: agySessionsCache.map,
    liveIds: agySessionsCache.liveIds,
  };
  return agySessionsCache;
}

// Titles plus the live conversation ids: archived conversations count as live, so a title-less
// entry still pins its delegated jobs in place.
async function fetchAgySessions() {
  const lsAddr = String(process.env.ANTIGRAVITY_LS_ADDRESS || '').trim();
  const csrf = String(process.env.ANTIGRAVITY_CSRF_TOKEN || '').trim();
  if (!lsAddr || !csrf) return { at: 0, map: {}, liveIds: new Set() };
  const now = Date.now();
  if (now - agySessionsCache.at < SESSION_TITLES_TTL_MS) return agySessionsCache;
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
    const liveIds = new Set();
    for (const c of Array.isArray(data?.conversations) ? data.conversations : []) {
      if (!c?.id) continue;
      liveIds.add(c.id);
      const title = (c?.annotations?.title || c?.state?.summary || '').trim();
      if (title) map[c.id] = title;
    }
    agySessionsCache = { at: now, map, liveIds };
    return agySessionsCache;
  } catch {
    return deferAgyTitlesRetry(now);
  }
}

// A deleted Antigravity conversation takes its delegated history (archived turns included) with
// it; any failure here must never break the board/trajectory read that triggered the sweep.
async function syncDeletedAgySessions({
  workspace,
  trajectoryDir = null,
  allWorkspaces = false,
  liveIds,
}) {
  try {
    await reconcileDeletedHostSessions({
      host: 'agy',
      workspace,
      trajectoryDir,
      allWorkspaces,
      liveSessionIds: liveIds,
      probeDeleted: createAgyDeletedProbe(),
    });
  } catch {}
}

function sendJson(res, status, payload, headers = {}) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...headers,
  });
  res.end(JSON.stringify(payload));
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

async function loadAgyBoard({ wsParam, trajParam, workspaceFallback, conv, payload }) {
  const action = trajParam ? 'trajectory:jobs' : 'list';
  const resolved = resolveControlWorkspace({
    workspace: wsParam,
    trajectoryId: trajParam,
    fallback: workspaceFallback,
    action,
  });
  if (!resolved.ok) {
    return resolved.existsEmpty
      ? { ok: true, status: 200, body: { ok: true, workspace: '', jobs: [], session_titles: {} } }
      : { ok: false, status: 404, body: { ok: false, error: resolved.error } };
  }
  const agy = await fetchAgySessions();
  await syncDeletedAgySessions({
    workspace: resolved.workspace,
    trajectoryDir: resolved.trajectoryDir,
    liveIds: agy.liveIds,
  });
  return executeControlAction({
    action,
    workspace: resolved.workspace,
    trajectoryDir: resolved.trajectoryDir,
    sessionId: conv,
    payload,
    liveTitles: agy.map,
    currentHost: 'agy',
  });
}

async function serveBoardGet(req, res, url, wsParam, trajParam, workspaceFallback) {
  const conv =
    url.searchParams.get('conversationId') || process.env.ANTIGRAVITY_CONVERSATION_ID || null;
  const out = await loadAgyBoard({ wsParam, trajParam, workspaceFallback, conv });
  const etag = out.body?.etag;
  const headers = etag ? { ETag: `"${etag}"` } : {};
  // Reads stay `no-store`; only the fingerprint is revalidated, so a 304 is never a cached body.
  if (etag && etagMatches(req.headers['if-none-match'], etag)) {
    res.writeHead(304, { 'Cache-Control': 'no-store', ...headers });
    res.end();
    return true;
  }
  sendJson(res, out.status, out.body, headers);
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
      sinceOffset: Number(url.searchParams.get('sinceOffset') || 0),
      timelineOnly: parseBoolParam(url.searchParams.get('timelineOnly')),
    },
    currentHost: 'agy',
  });
  sendJson(res, out.status, out.body);
  return true;
}

function resolveConvId(body, url) {
  return (
    body?.conversationId ||
    body?.sessionId ||
    url.searchParams.get('conversationId') ||
    process.env.ANTIGRAVITY_CONVERSATION_ID ||
    null
  );
}

async function listAgyTrajectories(ws) {
  const agy = await fetchAgySessions();
  await syncDeletedAgySessions({ workspace: ws, allWorkspaces: true, liveIds: agy.liveIds });
  const out = await executeControlAction({
    action: 'trajectories:list',
    workspace: ws,
    liveTitles: agy.map,
    currentHost: 'agy',
  });
  if (!out.body.session_titles) out.body.session_titles = {};
  return out;
}

function buildSimpleGetAction(url, ws) {
  const sp = url.searchParams;
  const p = url.pathname;
  if (p === '/api/doctor') return { action: 'doctor', workspace: ws, currentHost: 'agy' };
  if (p === '/api/usage') {
    const days = sp.get('days');
    return {
      action: 'usage',
      workspace: ws,
      payload: { allWorkspaces: parseBoolParam(sp.get('all')), days: days ? Number(days) : 30 },
      currentHost: 'agy',
    };
  }
  if (p === '/api/models') {
    return {
      action: 'models',
      workspace: ws,
      payload: {
        target: sp.get('target') || '',
        refresh: parseBoolParam(sp.get('refresh')),
        fast: parseBoolParam(sp.get('fast')),
      },
      currentHost: 'agy',
    };
  }
  if (p === '/api/settings') {
    return {
      action: 'settings:get',
      workspace: ws,
      payload: { includeTargets: parseBoolParam(sp.get('targets')) },
      currentHost: 'agy',
    };
  }
  return null;
}

function resolveSimpleWorkspace(wsParam, trajParam, workspaceFallback) {
  let ws = wsParam || workspaceFallback || process.cwd();
  if (trajParam) {
    const resolved = resolveControlWorkspace({ trajectoryId: trajParam });
    if (resolved.ok && resolved.workspace) ws = resolved.workspace;
  }
  return ws;
}

async function serveGetRoute(req, res, url, workspaceFallback) {
  if (serveStaticAsset(req, res, url)) return true;
  const trajParam = String(url.searchParams.get('trajectoryId') || '').trim();
  const wsParam = url.searchParams.get('workspace') || '';
  if (url.pathname === '/api/board') {
    return serveBoardGet(req, res, url, wsParam, trajParam, workspaceFallback);
  }
  if (
    url.pathname === '/api/job' ||
    url.pathname === '/api/diff' ||
    url.pathname === '/api/export-markdown'
  ) {
    return serveJobOrDiffGet(res, url, wsParam, trajParam, workspaceFallback);
  }
  // `/api/doctor` and `/api/settings` are sessionless GETs: a trajectoryId must resolve to the
  // workspace the trajectory belongs to, not fall back to the daemon's process.cwd().
  const simpleWs = resolveSimpleWorkspace(wsParam, trajParam, workspaceFallback);
  if (url.pathname === '/api/trajectories') {
    const out = await listAgyTrajectories(simpleWs);
    sendJson(res, out.status, out.body);
    return true;
  }
  const simple = buildSimpleGetAction(url, simpleWs);
  if (!simple) return false;
  const out = await executeControlAction(simple);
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

const MUTATING_CTL_ACTIONS = new Set([...Object.values(POST_ROUTE_ACTIONS), 'send']);

function notifySidecarMutation(sseHub, action, workspace, trajectoryDir) {
  if (!sseHub || !MUTATING_CTL_ACTIONS.has(action)) return;
  if (workspace) sseHub.notifyWorkspace(workspace, action);
  else if (trajectoryDir) sseHub.notifyTrajectoriesChanged(action, { dirKeys: [trajectoryDir] });
}

async function executeScopedPostAction(res, url, action, body, workspaceFallback, sseHub) {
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
    sessionId: resolveConvId(body, url),
    payload: merged,
    currentHost: 'agy',
  });
  if (out.ok) notifySidecarMutation(sseHub, action, resolved.workspace, resolved.trajectoryDir);
  sendJson(res, out.status, out.body);
  return true;
}

async function serveCtlPost(req, res, url, workspaceFallback, sseHub) {
  const body = await readPostJson(req, res);
  if (!body) return true;
  if (typeof body !== 'object' || Array.isArray(body)) {
    sendJson(res, 400, { ok: false, error: 'Request body must be a JSON object.' });
    return true;
  }
  const action = typeof body.action === 'string' ? body.action.trim() : '';
  if (!action) {
    sendJson(res, 400, { ok: false, error: 'Missing control action.' });
    return true;
  }
  if (action === 'trajectory:delete') {
    return serveTrajectoryDeletePost(res, url, body, workspaceFallback, sseHub);
  }
  const traj = typeof body.trajectoryId === 'string' ? body.trajectoryId.trim() : '';
  const wsParam = body.workspace || url.searchParams.get('workspace') || '';
  if (action === 'list' || action === 'trajectory:jobs') {
    const out = await loadAgyBoard({
      wsParam,
      trajParam: traj,
      workspaceFallback,
      conv: resolveConvId(body, url),
      payload: body,
    });
    sendJson(res, out.status, out.body);
    return true;
  }
  if (action === 'trajectories:list') {
    const out = await listAgyTrajectories(resolveSimpleWorkspace(wsParam, traj, workspaceFallback));
    sendJson(res, out.status, out.body);
    return true;
  }
  if (GLOBAL_CONTROL_ACTIONS.has(action)) {
    const ws = resolveSimpleWorkspace(wsParam, traj, workspaceFallback);
    const out = await executeControlAction({
      action,
      workspace: ws,
      payload: body,
      currentHost: 'agy',
    });
    if (out.ok) notifySidecarMutation(sseHub, action, ws, null);
    sendJson(res, out.status, out.body);
    return true;
  }
  return executeScopedPostAction(res, url, action, body, workspaceFallback, sseHub);
}

async function servePostRoute(req, res, url, workspaceFallback, sseHub) {
  if (url.pathname === '/api/ctl') {
    return serveCtlPost(req, res, url, workspaceFallback, sseHub);
  }
  const action = POST_ROUTE_ACTIONS[url.pathname];
  if (!action) return false;
  const body = await readPostJson(req, res);
  if (!body) return true;
  if (action === 'trajectory:delete') {
    return serveTrajectoryDeletePost(res, url, body, workspaceFallback, sseHub);
  }
  return executeScopedPostAction(res, url, action, body, workspaceFallback, sseHub);
}

function listenOn(srv, portNum) {
  return new Promise((resolve, reject) => {
    srv.once('error', reject);
    srv.listen(portNum, BIND_HOST, () => resolve(srv.address()?.port || portNum));
  });
}

async function bindServerAvoidingBadPorts(server, listenPort) {
  if (listenPort !== 0) {
    await listenOn(server, listenPort);
    return;
  }
  const held = [];
  try {
    for (let attempt = 0; attempt < 24; attempt += 1) {
      const probe = net.createServer();
      const portNum = await listenOn(probe, 0);
      if (!isWhatwgBadPort(portNum)) {
        await new Promise((done) => probe.close(() => done()));
        await listenOn(server, portNum);
        return;
      }
      held.push(probe);
    }
    await listenOn(server, 0);
  } finally {
    for (const s of held) {
      try {
        s.close();
      } catch {}
    }
  }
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
      if (req.method === 'GET' && (await serveGetRoute(req, res, url, workspaceFallback))) {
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

  return bindServerAvoidingBadPorts(server, listenPort).then(() => {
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
