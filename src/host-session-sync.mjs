import fs from 'node:fs';
import {
  globalConfigFilePath,
  loadEffectiveConfig,
  trajectoryConfigFilePath,
  workspaceConfigCandidates,
} from './config.mjs';
import { normalizeHostId } from './host-registry.mjs';
import {
  hasCodexRolloutFile,
  isSafeSessionId,
  listCodexStateDbs,
  loadDatabaseSync,
  openCodexStateDbReadOnly,
  resolveCodexHome,
} from './host-sessions.mjs';
import { deleteWorkspaceJobs, listAllTrajectories } from './job-manage.mjs';
import { liveJobStatus, loadTrajectoryJobs } from './job-store.mjs';
import { invokeNativeStateOp } from './native-core.mjs';
import { resolveFamilyTrajectories } from './repo-family.mjs';
import { resolveJobRootCaller } from './session-tree.mjs';

const MAX_PROBES_PER_SCAN = 8;
const LIVE_TTL_MS = 30_000;
const DEFAULT_MIN_INTERVAL_MS = 15_000;
const CLI_SESSION_KEY = '__cli__';

const liveUntil = new Map();
const lastRunAt = new Map();
const inFlight = new Map();

/** Test hook: forget the live/throttle/in-flight bookkeeping of this process. */
export function clearHostSessionSyncCache() {
  liveUntil.clear();
  lastRunAt.clear();
  inFlight.clear();
}

/**
 * Antigravity probe: only a 404 whose body names `not_found` proves the conversation is gone.
 * An archived conversation still answers 200, and every transport hiccup stays "unknown".
 */
export function createAgyDeletedProbe({
  lsAddr = process.env.ANTIGRAVITY_LS_ADDRESS,
  csrf = process.env.ANTIGRAVITY_CSRF_TOKEN,
  fetchImpl = fetch,
  timeoutMs = 600,
} = {}) {
  const addr = String(lsAddr || '').trim();
  const token = String(csrf || '').trim();
  if (!addr || !token) return async () => false;
  return async (sessionId) => {
    try {
      const res = await fetchImpl(`http://${addr}/product.v1.ConversationService/GetConversation`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Connect-Protocol-Version': '1',
          'x-antigravity-csrf-token': token,
        },
        body: JSON.stringify({ conversationId: sessionId }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (res?.status !== 404) return false;
      const text = String(await res.text()).trim();
      let code = null;
      try {
        code = JSON.parse(text)?.code ?? null;
      } catch {}
      const body = code === 'not_found' ? code : text;
      return (
        invokeNativeStateOp('host_sync_reconcile', {
          host: 'agy',
          session: sessionId,
          fact: { status: res.status, body },
        })?.deleted ?? body.includes('not_found')
      );
    } catch {
      return false;
    }
  };
}

// A missing session is only believable when the persistence layer is demonstrably wired up.
function persistenceTrusted(persistence, liveSessions) {
  if (typeof persistence?.list === 'function') return true;
  if ((persistence?.sessions?.size || 0) > 0) return true;
  return (liveSessions?.size || 0) > 0;
}

/** DSH probe: `stat` must resolve empty (or ENOENT) on a trustworthy store to count as deleted. */
export function createDshDeletedProbe(connCtx) {
  return async (sessionId) => {
    try {
      const liveSessions = connCtx?.get?.('sessions');
      if (liveSessions?.has?.(sessionId)) return false;
      const persistence = connCtx?.get?.('sessionPersistence');
      if (typeof persistence?.stat !== 'function') return false;
      let stored;
      let failure = null;
      try {
        stored = await persistence.stat(sessionId);
      } catch (err) {
        failure = err;
      }
      if (stored) return false;
      const fact = {
        list: typeof persistence.list === 'function',
        stored_count: persistence.sessions?.size || 0,
        live_count: liveSessions?.size || 0,
        live: false,
        stat: failure ? (failure.code === 'ENOENT' ? 'ENOENT' : 'error') : 'empty',
        message: String(failure?.message || ''),
      };
      const native = invokeNativeStateOp('host_sync_reconcile', {
        host: 'dsh',
        session: sessionId,
        fact,
      });
      if (native) return native.deleted;
      if (!failure) return persistenceTrusted(persistence, liveSessions);
      const message = String(failure?.message || '').toLowerCase();
      const missing =
        failure?.code === 'ENOENT' ||
        message.includes('not_found') ||
        message.includes('not found');
      return missing && persistenceTrusted(persistence, liveSessions);
    } catch {
      return false;
    }
  };
}

/**
 * Codex probe: a thread is gone only when every state DB is readable with the recognized schema,
 * at least one DB has rows, none still lists the thread (archived rows stay listed), and no
 * rollout file remains on disk. Any uncertainty keeps the thread.
 */
export function createCodexDeletedProbe({ codexHome = null, databaseSync = undefined } = {}) {
  return async (sessionId) => {
    try {
      if (!isSafeSessionId(sessionId)) return false;
      const DatabaseSync = databaseSync === undefined ? loadDatabaseSync() : databaseSync;
      if (!DatabaseSync) return false;
      const home = resolveCodexHome(codexHome);
      const dbPaths = listCodexStateDbs(home);
      if (dbPaths.length === 0) return false;
      let trustedCount = 0;
      const databases = [];
      for (const dbPath of dbPaths) {
        let db;
        try {
          db = openCodexStateDbReadOnly(dbPath, DatabaseSync);
          const columns = db.prepare('PRAGMA table_info(threads)').all();
          if (!Array.isArray(columns) || !columns.some((column) => column?.name === 'id')) {
            return false;
          }
          const hasRows = Boolean(db.prepare('SELECT 1 FROM threads LIMIT 1').get());
          if (hasRows) trustedCount += 1;
          if (db.prepare('SELECT 1 FROM threads WHERE id = ? LIMIT 1').get(sessionId)) return false;
          databases.push({ readable: true, has_id: true, has_rows: hasRows, contains: false });
        } catch {
          return false;
        } finally {
          try {
            db?.close();
          } catch {}
        }
      }
      if (trustedCount === 0) return false;
      const rollout = hasCodexRolloutFile(sessionId, home);
      const native = invokeNativeStateOp('host_sync_reconcile', {
        host: 'codex',
        session: sessionId,
        fact: {
          databases,
          rollout_exists: Boolean(rollout.exists),
          rollout_error: Boolean(rollout.error),
        },
      });
      if (native) return native.deleted;
      return !rollout.exists && !rollout.error;
    } catch {
      return false;
    }
  };
}

export const HOST_DELETED_PROBES = Object.freeze({
  agy: createAgyDeletedProbe,
  codex: createCodexDeletedProbe,
  dsh: createDshDeletedProbe,
});

export function getHostDeletedProbeFactory(hostId) {
  const id = normalizeHostId(hostId);
  return id && Object.hasOwn(HOST_DELETED_PROBES, id) ? HOST_DELETED_PROBES[id] : null;
}

// `loadEffectiveConfig` silently skips a corrupt layer, so a broken file has to be caught here:
// an unreadable opt-out must never be read as "pruning is allowed".
function configLayerIntact(file) {
  if (!file || !fs.existsSync(file)) return true;
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return Boolean(parsed) && typeof parsed === 'object' && !Array.isArray(parsed);
  } catch {
    return false;
  }
}

// Every layer `loadEffectiveConfig` reads: global, trajectory and the first workspace file.
function configLayersIntact(workspaceRoot) {
  const workspaceLayer = workspaceConfigCandidates(workspaceRoot).find((file) =>
    fs.existsSync(file)
  );
  return [globalConfigFilePath(), trajectoryConfigFilePath(workspaceRoot), workspaceLayer].every(
    configLayerIntact
  );
}

// A global sweep (`allWorkspaces`) must honour each target's own opt-out, and every uncertainty
// (unknown origin, unreadable config) means "keep": the sweep only deletes where it is invited.
function isPruneAllowedForTarget(target) {
  const workspaceRoot = target?.workspace_root;
  if (!workspaceRoot) return false;
  // An offline workspace (unmounted disk) hides its opt-out config too: read it as "keep".
  if (target.workspace_exists === false || !fs.existsSync(workspaceRoot)) return false;
  if (!configLayersIntact(workspaceRoot)) return false;
  try {
    const { config } = loadEffectiveConfig({ workspaceRoot });
    return config?.pruneDeletedHostSessions !== false;
  } catch {
    return false;
  }
}

function scopeCacheKey(host, { workspace, trajectoryDir, allWorkspaces }) {
  if (allWorkspaces) return `${host}|*`;
  return `${host}|${trajectoryDir || workspace || ''}`;
}

function listScanTargets({ workspace, trajectoryDir, allWorkspaces }) {
  if (allWorkspaces) {
    return listAllTrajectories().map((item) => ({
      workspace_root: item.workspace_root || null,
      workspace_exists: item.workspace_exists,
      trajectory_dir: item.trajectory_dir,
    }));
  }
  if (trajectoryDir) return [{ workspace_root: workspace || null, trajectory_dir: trajectoryDir }];
  if (!workspace) return [];
  return resolveFamilyTrajectories(workspace);
}

// One bucket per (trajectory, root session): deletes land per trajectory, probes per session.
function collectSessionGroups(targets, host) {
  const groups = new Map();
  for (const target of targets) {
    const trajDir = target?.trajectory_dir;
    if (!trajDir) continue;
    for (const job of loadTrajectoryJobs(trajDir)) {
      if (!job?.id || liveJobStatus(job) === 'running') continue;
      const { host: jobHost, sessionId } = resolveJobRootCaller(job);
      if (jobHost !== host || sessionId === CLI_SESSION_KEY) continue;
      if (!isSafeSessionId(sessionId)) continue;
      const key = `${trajDir}\n${sessionId}`;
      if (!groups.has(key)) groups.set(key, { target, host, sessionId, ids: [] });
      groups.get(key).ids.push(job.id);
    }
  }
  return groups;
}

function isKnownLive(cacheKey, nowMs) {
  const until = liveUntil.get(cacheKey);
  if (until === undefined) return false;
  if (nowMs < until) return true;
  liveUntil.delete(cacheKey);
  return false;
}

async function probeSession(cacheKey, sessionId, options, nowMs) {
  let deleted;
  try {
    deleted = (await options.probeDeleted(sessionId)) === true;
  } catch {
    deleted = false;
  }
  // A "not deleted" answer is re-checked after the TTL, which also rotates the 8-probe window
  // so a long tail of stale ids still gets its turn.
  if (!deleted) liveUntil.set(cacheKey, nowMs + LIVE_TTL_MS);
  return deleted;
}

async function resolveDeletedSessions(groups, host, options, nowMs) {
  const verdicts = new Map();
  let probes = 0;
  for (const group of groups.values()) {
    if (verdicts.has(group.sessionId)) continue;
    const cacheKey = `${host}\n${group.sessionId}`;
    const inLiveList = options.liveSessionIds?.has?.(group.sessionId);
    if (inLiveList) liveUntil.set(cacheKey, nowMs + LIVE_TTL_MS);
    if (inLiveList || isKnownLive(cacheKey, nowMs)) {
      verdicts.set(group.sessionId, false);
      continue;
    }
    if (probes >= MAX_PROBES_PER_SCAN) break;
    probes += 1;
    verdicts.set(group.sessionId, await probeSession(cacheKey, group.sessionId, options, nowMs));
  }
  const native = invokeNativeStateOp('host_sync_reconcile', {
    host,
    verdicts: [...verdicts].filter(([, gone]) => gone),
  });
  if (native) return new Set(native.sessions);
  const deleted = new Set();
  for (const [sessionId, gone] of verdicts) {
    if (gone) deleted.add(sessionId);
  }
  return deleted;
}

async function deleteSessionJobs(groups, deletedSessions) {
  const byTrajectory = new Map();
  for (const group of groups.values()) {
    if (!deletedSessions.has(group.sessionId)) continue;
    const trajDir = group.target.trajectory_dir;
    if (!byTrajectory.has(trajDir)) {
      byTrajectory.set(trajDir, { target: group.target, host: group.host, ids: [] });
    }
    byTrajectory.get(trajDir).ids.push(...group.ids);
  }
  const deleted = [];
  for (const [trajDir, { target, host, ids }] of byTrajectory) {
    const res = await deleteWorkspaceJobs(target.workspace_root || null, {
      ids,
      includeThread: true,
      cancelRunning: false,
      trajectoryDir: trajDir,
      authorize(job) {
        const caller = resolveJobRootCaller(job);
        return (
          caller.host === host &&
          deletedSessions.has(caller.sessionId) &&
          isPruneAllowedForTarget(target)
        );
      },
    });
    if (Array.isArray(res?.deleted)) deleted.push(...res.deleted);
  }
  return deleted;
}

async function runReconcile(host, options, nowMs) {
  const targets = listScanTargets(options).filter((target) => isPruneAllowedForTarget(target));
  if (targets.length === 0) return { ok: true, skipped: true, deleted: [] };
  const groups = collectSessionGroups(targets, host);
  if (groups.size === 0) return { ok: true, deleted: [], sessions: [] };
  const sessions = await resolveDeletedSessions(groups, host, options, nowMs);
  if (sessions.size === 0) return { ok: true, deleted: [], sessions: [] };
  return {
    ok: true,
    deleted: await deleteSessionJobs(groups, sessions),
    sessions: [...sessions],
  };
}

/**
 * Drop the delegated jobs of host conversations that no longer exist — archived turns included,
 * running ones always spared. Every uncertainty (no probe, timeout, odd status, other host) means
 * "keep": the sweep only acts on a positive deletion signal.
 */
export async function reconcileDeletedHostSessions(options = {}) {
  const host = normalizeHostId(options.host);
  if (!host || typeof options.probeDeleted !== 'function') return { ok: true, deleted: [] };
  const key = scopeCacheKey(host, options);
  const running = inFlight.get(key);
  if (running) return running;
  const nowMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
  const minIntervalMs = Number.isFinite(options.minIntervalMs)
    ? options.minIntervalMs
    : DEFAULT_MIN_INTERVAL_MS;
  const last = lastRunAt.get(key);
  if (minIntervalMs > 0 && last !== undefined && nowMs - last < minIntervalMs) {
    return { ok: true, throttled: true, deleted: [] };
  }
  lastRunAt.set(key, nowMs);
  const run = runReconcile(host, options, nowMs).finally(() => inFlight.delete(key));
  inFlight.set(key, run);
  return run;
}
