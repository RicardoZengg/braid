import path from 'node:path';
import { listAllTrajectories, resolveTrajectoryWorkspaceById } from '../src/job-manage.mjs';

// Global actions that still read or write ONE workspace: sessionless Workbench/Settings must
// resolve the active workspace instead of leaking the daemon `process.cwd()`.
const WORKSPACE_SCOPED_GLOBAL_ACTIONS = new Set([
  'trajectories:list',
  'trajectory:delete',
  'models',
  'settings:get',
  'settings:patch',
  'routing:status',
  'routing:preview',
  'doctor',
  'usage',
  'worktree:preflight',
]);

export function resolveSessionCwd(ctx, agent) {
  const fromHeader = agent?.session?.header?.cwd;
  if (typeof fromHeader === 'string' && fromHeader.trim()) return fromHeader;
  const fromPolicy = ctx.get?.('sandboxPolicy')?.workspaceRoot;
  if (typeof fromPolicy === 'string' && fromPolicy.trim()) return fromPolicy;
  return null;
}

export function resolveSessionId(agent) {
  const direct = agent?.session?.id || agent?.session?.header?.id || null;
  return typeof direct === 'string' && direct.trim() ? direct.trim() : null;
}

export function normalizeAbsoluteCwd(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return trimmed && path.isAbsolute(trimmed) ? trimmed : null;
}

export function extractDshSessionTitle(obj) {
  if (!obj || typeof obj !== 'object') return null;
  const raw =
    obj.header?.title ||
    obj.header?.customTitle ||
    obj.header?.name ||
    obj.title ||
    obj.name ||
    obj.header?.summary ||
    '';
  const clean = String(raw).trim();
  return clean ? clean.slice(0, 120) : null;
}

export function collectLiveDshTitles(ctx) {
  const map = {};
  const liveMap = ctx?.get?.('sessions');
  if (!liveMap || typeof liveMap.entries !== 'function') return map;
  for (const [id, sess] of liveMap.entries()) {
    const title = extractDshSessionTitle(sess);
    if (id && title) map[`dsh:${id}`] = title;
  }
  return map;
}

export async function resolveRecordedSessionCwd(ctx, sessionId) {
  const id = typeof sessionId === 'string' ? sessionId.trim() : '';
  if (!id) return null;
  const live = ctx.get?.('sessions')?.get?.(id);
  const liveCwd = normalizeAbsoluteCwd(live?.header?.cwd);
  if (liveCwd) return liveCwd;
  const persistence = ctx.get?.('sessionPersistence');
  if (typeof persistence?.stat !== 'function') return null;
  try {
    const stored = await persistence.stat(id);
    return normalizeAbsoluteCwd(stored?.header?.cwd);
  } catch {
    return null;
  }
}

export function sessionUpdatedAt(sess) {
  const header = sess?.header;
  const raw = sess?.updatedAt ?? sess?.updated_at ?? header?.updatedAt ?? header?.updated_at;
  const ms = typeof raw === 'number' ? raw : Date.parse(String(raw || ''));
  return Number.isFinite(ms) ? ms : 0;
}

/**
 * Sessionless fallback (DSH left sidebar `main` slot passes no `sessionId`): resolve the most
 * recently updated live session cwd, then the sandbox workspace root, then the newest trajectory.
 * Returns the resolved session id too, so the client can pin reads/writes to it.
 */
export function resolveLatestWorkspaceCwd(ctx) {
  const liveMap = ctx?.get?.('sessions');
  if (liveMap && typeof liveMap.entries === 'function') {
    let best = null;
    let bestId = null;
    let bestAt = -1;
    for (const [id, sess] of liveMap.entries()) {
      const cwd = normalizeAbsoluteCwd(sess?.header?.cwd);
      if (!cwd) continue;
      const at = sessionUpdatedAt(sess);
      if (at > bestAt) {
        best = cwd;
        bestId = id;
        bestAt = at;
      }
    }
    if (best) return { cwd: best, sessionId: bestId || null };
  }
  const policyCwd = normalizeAbsoluteCwd(ctx?.get?.('sandboxPolicy')?.workspaceRoot);
  if (policyCwd) return { cwd: policyCwd, sessionId: null };
  try {
    const trajs = listAllTrajectories();
    const newest = [...trajs].sort((a, b) =>
      String(b.last_activity_at || '').localeCompare(String(a.last_activity_at || ''))
    )[0];
    if (newest?.id) {
      return { cwd: resolveTrajectoryWorkspaceById(newest.id) || null, sessionId: null };
    }
  } catch {
    /* no trajectory storage yet */
  }
  return { cwd: null, sessionId: null };
}

export async function resolveGlobalActionCwd(connCtx, action, sessionId, payload) {
  const fromSession = sessionId ? await resolveRecordedSessionCwd(connCtx, sessionId) : null;
  if (fromSession || !WORKSPACE_SCOPED_GLOBAL_ACTIONS.has(action)) return fromSession;
  const trajId = String(payload?.trajectoryId || '').trim();
  return (
    (trajId ? resolveTrajectoryWorkspaceById(trajId) : null) ||
    resolveLatestWorkspaceCwd(connCtx).cwd ||
    null
  );
}

// Same session-isolation rules as `/api/braid/ctl`: never stream another session's workspace.
export async function resolveEventsStreamWorkspace(connCtx, url) {
  const trajectoryId = String(url.searchParams.get('trajectoryId') || '').trim();
  if (trajectoryId) {
    const trajCwd = resolveTrajectoryWorkspaceById(trajectoryId);
    if (!trajCwd) return { ok: false, status: 404, error: 'Unknown or invalid trajectoryId.' };
    return { ok: true, workspace: trajCwd };
  }
  const sessionId = String(url.searchParams.get('sessionId') || '').trim();
  if (sessionId) {
    const cwd = await resolveRecordedSessionCwd(connCtx, sessionId);
    if (!cwd) return { ok: false, status: 404, error: 'Unknown or unresolvable DSH session.' };
    return { ok: true, workspace: cwd };
  }
  const fallbackLatest = url.searchParams.get('fallbackLatest');
  if (fallbackLatest !== '1' && fallbackLatest !== 'true') {
    return { ok: false, status: 400, error: 'Missing sessionId.' };
  }
  const fallback = resolveLatestWorkspaceCwd(connCtx);
  if (!fallback.cwd) {
    return { ok: false, status: 404, error: 'Unknown or unresolvable DSH session.' };
  }
  return { ok: true, workspace: fallback.cwd };
}
