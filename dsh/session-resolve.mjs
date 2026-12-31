import path from 'node:path';

// Global actions that still read or write ONE workspace: sessionless Workbench/Settings must
// resolve the active workspace instead of leaking the daemon `process.cwd()`.
const GLOBAL_ACTIONS = new Set([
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
  'worktree:list',
  'config',
  'open-config',
  'routing:reset',
  'update:check',
  'update:apply',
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
 * recently updated live session cwd, then the sandbox workspace root. Only Rust reads trajectories.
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
  return { cwd: policyCwd, sessionId: null };
}

const FALLBACK_READS = new Set(['list', 'detail', 'diff', 'export-markdown', 'handoff-summary']);

// Never resolve a write against a moving "latest" workspace. Pins are validated by the sidecar.
export async function resolveControlScope(ctx, payload, newestWorkspace) {
  const { action, sessionId, trajectoryId } = payload;
  const global = GLOBAL_ACTIONS.has(action);
  const cwd = sessionId ? await resolveRecordedSessionCwd(ctx, sessionId) : null;
  if (sessionId && !cwd && (!global || action === 'worktree:preflight')) {
    return { status: 404, error: 'Unknown or unresolvable DSH session.' };
  }
  if (
    action === 'send' &&
    !trajectoryId &&
    typeof payload.workspace === 'string' &&
    payload.workspace.trim()
  ) {
    const explicit = normalizeAbsoluteCwd(payload.workspace);
    return explicit
      ? { cwd: explicit }
      : { status: 400, error: 'Enter an absolute workspace path.' };
  }
  if (cwd || (trajectoryId && action !== 'trajectory:delete')) return { cwd };
  if (!global && payload.fallbackLatest !== true)
    return { status: 400, error: 'Missing sessionId.' };
  if (!global && !FALLBACK_READS.has(action)) {
    return { status: 400, error: 'Mutating actions need a sessionId or trajectoryId.' };
  }
  const latest = resolveLatestWorkspaceCwd(ctx);
  return {
    cwd: latest.cwd || (await newestWorkspace()),
    fallback: !global,
    resolved: latest.sessionId,
  };
}
