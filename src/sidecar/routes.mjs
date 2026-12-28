import {
  executeControlAction,
  isSteerAction,
  GLOBAL_CONTROL_ACTIONS,
  resolveControlWorkspace,
} from '../control-actions.mjs';
import { etagMatches } from '../board-cache.mjs';
import { createAgyDeletedProbe, reconcileDeletedHostSessions } from '../host-session-sync.mjs';
import { resolveTrajectoryDirById } from '../job-manage.mjs';
import { serveStaticAsset } from './static-cache.mjs';

const MAX_JSON_BODY_BYTES = 64 * 1024;
const SESSION_TITLES_TTL_MS = 30_000;
// An unreachable language server would otherwise stall every board/trajectory poll by 800ms.
const SESSION_TITLES_FAIL_COOLDOWN_MS = 20_000;
// Cap cold-start title wait so opening the sidebar never blocks behind a slow language server.
const SESSION_TITLES_COLD_WAIT_MS = 150;

let agySessionsCache = { at: 0, map: {}, liveIds: new Set() };
let agySessionsInFlight = null;

function deferAgyTitlesRetry(now) {
  agySessionsCache = {
    at: now - (SESSION_TITLES_TTL_MS - SESSION_TITLES_FAIL_COOLDOWN_MS),
    map: agySessionsCache.map,
    liveIds: agySessionsCache.liveIds,
  };
  return agySessionsCache;
}

function sameTitleMap(a, b) {
  const keys = Object.keys(b);
  if (keys.length !== Object.keys(a).length) return false;
  return keys.every((k) => a[k] === b[k]);
}

function refreshAgySessionsInBackground(lsAddr, csrf, sseHub) {
  if (agySessionsInFlight) return agySessionsInFlight;
  const now = Date.now();
  const prevMap = agySessionsCache.map;
  agySessionsInFlight = (async () => {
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
      agySessionsCache = { at: Date.now(), map, liveIds };
      if (sseHub && !sameTitleMap(prevMap, map)) {
        sseHub.notifyTrajectoriesChanged('session_titles');
      }
      return agySessionsCache;
    } catch {
      return deferAgyTitlesRetry(now);
    } finally {
      agySessionsInFlight = null;
    }
  })();
  return agySessionsInFlight;
}

// Stale-while-revalidate titles + live conversation ids: warm reads return in 0ms and cold reads
// wait at most 150ms before letting the UI paint, pushing SSE if fresher titles arrive later.
async function fetchAgySessions({ sseHub = null } = {}) {
  const lsAddr = String(process.env.ANTIGRAVITY_LS_ADDRESS || '').trim();
  const csrf = String(process.env.ANTIGRAVITY_CSRF_TOKEN || '').trim();
  if (!lsAddr || !csrf) return { at: 0, map: {}, liveIds: new Set() };
  const now = Date.now();
  if (now - agySessionsCache.at < SESSION_TITLES_TTL_MS) return agySessionsCache;
  const pending = refreshAgySessionsInBackground(lsAddr, csrf, sseHub);
  if (agySessionsCache.at > 0) return agySessionsCache;
  return Promise.race([
    pending,
    new Promise((resolve) =>
      setTimeout(() => resolve(agySessionsCache), SESSION_TITLES_COLD_WAIT_MS)
    ),
  ]);
}

// Deleted-session sweeping is background housekeeping: never block GET /api/board or
// /api/trajectories behind up to 8x600ms GetConversation probes; push SSE only on real prunes.
function scheduleDeletedAgySync({
  workspace,
  trajectoryDir = null,
  allWorkspaces = false,
  liveIds,
  sseHub = null,
}) {
  void reconcileDeletedHostSessions({
    host: 'agy',
    workspace,
    trajectoryDir,
    allWorkspaces,
    liveSessionIds: liveIds,
    probeDeleted: createAgyDeletedProbe(),
  })
    .then((res) => {
      if (sseHub && Array.isArray(res?.deleted) && res.deleted.length > 0) {
        sseHub.notifyTrajectoriesChanged('host_session_pruned');
      }
    })
    .catch(() => {});
}

export function sendJson(res, status, payload, headers = {}) {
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

async function loadAgyBoard({ wsParam, trajParam, workspaceFallback, conv, payload, sseHub }) {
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
  const agy = await fetchAgySessions({ sseHub });
  scheduleDeletedAgySync({
    workspace: resolved.workspace,
    trajectoryDir: resolved.trajectoryDir,
    liveIds: agy.liveIds,
    sseHub,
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

async function serveBoardGet(req, res, url, wsParam, trajParam, workspaceFallback, sseHub) {
  const conv =
    url.searchParams.get('conversationId') || process.env.ANTIGRAVITY_CONVERSATION_ID || null;
  const out = await loadAgyBoard({
    wsParam,
    trajParam,
    workspaceFallback,
    conv,
    sseHub,
    payload: { etag: req.headers['if-none-match'] ?? null },
  });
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
    sessionId: process.env.ANTIGRAVITY_CONVERSATION_ID || url.searchParams.get('conversationId'),
    payload: {
      id: url.searchParams.get('id') || '',
      trajectoryId: trajParam,
      executionId: url.searchParams.get('executionId') || undefined,
      mode: url.searchParams.get('mode') || undefined,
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

async function listAgyTrajectories(ws, sseHub = null) {
  const agy = await fetchAgySessions({ sseHub });
  scheduleDeletedAgySync({ workspace: ws, allWorkspaces: true, liveIds: agy.liveIds, sseHub });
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

export async function serveGetRoute(req, res, url, workspaceFallback, sseHub = null) {
  if (serveStaticAsset(req, res, url)) return true;
  if (req.method === 'HEAD') return false;
  const trajParam = String(url.searchParams.get('trajectoryId') || '').trim();
  const wsParam = url.searchParams.get('workspace') || '';
  if (url.pathname === '/api/board') {
    return serveBoardGet(req, res, url, wsParam, trajParam, workspaceFallback, sseHub);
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
    const out = await listAgyTrajectories(simpleWs, sseHub);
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

const MUTATING_CTL_ACTIONS = new Set([
  ...Object.values(POST_ROUTE_ACTIONS),
  'send',
  'steer',
  'fork',
  'flow:approve',
  'flow:cancel',
  'flow:rerun',
  'callback:retry',
  'session:note',
]);

function notifySidecarMutation(sseHub, action, workspace, trajectoryDir) {
  if (!sseHub || !MUTATING_CTL_ACTIONS.has(action)) return;
  if (workspace) sseHub.notifyWorkspace(workspace, action);
  else if (trajectoryDir) sseHub.notifyTrajectoriesChanged(action, { dirKeys: [trajectoryDir] });
}

const FAMILY_BOUND_CTL_ACTIONS = new Set([
  'flow:approve',
  'flow:cancel',
  'flow:rerun',
  'worktree:cleanup',
]);

async function executeScopedPostAction(res, url, action, body, workspaceFallback, sseHub) {
  const traj = typeof body.trajectoryId === 'string' ? body.trajectoryId.trim() : '';
  const queryWs = url.searchParams.get('workspace') || '';
  const merged = { ...body };
  if (!merged.id && !merged.jobId && url.searchParams.get('id')) {
    merged.id = url.searchParams.get('id');
  }
  if (isSteerAction(action)) {
    // 仅允许宿主绑定的仓库族；没有绑定目录的全局视图按已存轨迹解析。
    // 只读回执查询允许原工作目录已删除的历史轨迹回落，仍保持宿主与会话授权校验。
    const pinned = resolveControlWorkspace({ trajectoryId: traj, action });
    const receiptFallback = action === 'steer:receipt' && pinned.ok && pinned.workspace;
    if (!traj || !pinned.ok || (!receiptFallback && pinned.trajectoryDir) || !pinned.workspace) {
      sendJson(res, 409, { ok: false, reason: 'workspace_mismatch' });
      return true;
    }
    const sessionId = process.env.ANTIGRAVITY_CONVERSATION_ID || resolveConvId(body, url);
    const out = await executeControlAction({
      action,
      workspace: workspaceFallback || pinned.workspace,
      ...(receiptFallback && pinned.trajectoryDir ? { trajectoryDir: pinned.trajectoryDir } : {}),
      sessionId,
      currentHost: 'agy',
      steerAccess: { canSteer: true, global: !sessionId },
      payload: merged,
    });
    if (out.ok && out.body.claimed) notifySidecarMutation(sseHub, action, pinned.workspace, null);
    sendJson(res, out.status, out.body);
    return true;
  }
  if ((FAMILY_BOUND_CTL_ACTIONS.has(action) || merged.recoveryRevision) && workspaceFallback) {
    if (!merged.workspace && queryWs) merged.workspace = queryWs;
    const out = await executeControlAction({
      action,
      workspace: workspaceFallback,
      trajectoryDir: null,
      sessionId: process.env.ANTIGRAVITY_CONVERSATION_ID || resolveConvId(body, url),
      payload: merged,
      currentHost: 'agy',
    });
    if (out.ok) notifySidecarMutation(sseHub, action, workspaceFallback, null);
    sendJson(res, out.status, out.body);
    return true;
  }
  const resolved = resolveControlWorkspace({
    workspace: body.workspace || queryWs || '',
    trajectoryId: traj,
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
      sseHub,
    });
    sendJson(res, out.status, out.body);
    return true;
  }
  if (action === 'trajectories:list') {
    const out = await listAgyTrajectories(
      resolveSimpleWorkspace(wsParam, traj, workspaceFallback),
      sseHub
    );
    sendJson(res, out.status, out.body);
    return true;
  }
  if (GLOBAL_CONTROL_ACTIONS.has(action)) {
    const isFamilyBoundGlobal = action === 'worktree:preflight';
    const ws =
      isFamilyBoundGlobal && workspaceFallback
        ? workspaceFallback
        : resolveSimpleWorkspace(wsParam, traj, workspaceFallback);
    const queryWs = url.searchParams.get('workspace');
    const ctlPayload =
      isFamilyBoundGlobal && workspaceFallback && !body.workspace && queryWs
        ? { ...body, workspace: queryWs }
        : body;
    const out = await executeControlAction({
      action,
      workspace: ws,
      payload: ctlPayload,
      sessionId: resolveConvId(body, url),
      currentHost: 'agy',
    });
    if (out.ok) notifySidecarMutation(sseHub, action, ws, null);
    sendJson(res, out.status, out.body);
    return true;
  }
  return executeScopedPostAction(res, url, action, body, workspaceFallback, sseHub);
}

export async function servePostRoute(req, res, url, workspaceFallback, sseHub) {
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
