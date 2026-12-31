import fs from 'node:fs';
import path from 'node:path';
import { braidHomeDir, realpathNative, workspaceTrajectoryDir } from './config.mjs';
import {
  collectActiveFlowIds,
  liveJobStatus,
  retryArtifactCleanup,
  settleArtifacts,
} from './job-store.mjs';
import { invokeNativeStateOp, resolveCoreBackend } from './native-core.mjs';
import { lookupWorkspaceRootInRepoIndex, removeTrajectoryFromRepoIndex } from './repo-family.mjs';
import { readTextRetry, withStateLock, withStoreLock } from './state-lock.mjs';

const SAFE_TRAJ_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,160}$/u;

export function trajectoriesRootDir() {
  return path.join(braidHomeDir(), 'trajectories');
}

function normalizePathCompare(p) {
  if (!p) return '';
  let resolved = path.resolve(p);
  try {
    resolved = realpathNative(resolved);
  } catch {}
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

export function isValidTrajectoryId(trajectoryId) {
  if (typeof trajectoryId !== 'string') return false;
  const id = trajectoryId.trim();
  if (!id || id !== trajectoryId) return false;
  if (id === '.' || id === '..') return false;
  return SAFE_TRAJ_ID_RE.test(id);
}

function verifyCanonicalTrajectoryChild(canonRoot, id) {
  const candidate = path.join(canonRoot, id);
  let lstat;
  try {
    lstat = fs.lstatSync(candidate);
  } catch (err) {
    const notFound = err?.code === 'ENOENT';
    return {
      ok: false,
      status: notFound ? 404 : 500,
      code: notFound ? 'not_found' : 'stat_error',
      error: notFound ? `Trajectory "${id}" not found.` : err?.message || 'IO error.',
    };
  }
  if (lstat.isSymbolicLink() || !lstat.isDirectory()) {
    return {
      ok: false,
      status: 400,
      code: 'unsafe_path',
      error: `Refusing to operate on symbolic link or non-directory trajectory "${id}".`,
    };
  }
  let canonCandidate;
  try {
    canonCandidate = realpathNative(candidate);
  } catch (err) {
    return { ok: false, status: 400, code: 'unsafe_path', error: err?.message || 'Unsafe path.' };
  }
  const rel = path.relative(canonRoot, canonCandidate);
  const relMatches =
    process.platform === 'win32' ? rel.toLowerCase() === id.toLowerCase() : rel === id;
  if (!rel || !relMatches || rel.startsWith('..') || path.isAbsolute(rel)) {
    return {
      ok: false,
      status: 400,
      code: 'unsafe_path',
      error: `Refusing to operate outside trajectories root for "${id}".`,
    };
  }
  return { ok: true, id, trajDir: canonCandidate };
}

export function resolveSafeTrajectoryDir(trajectoryId) {
  const id = typeof trajectoryId === 'string' ? trajectoryId.trim() : '';
  if (!isValidTrajectoryId(id)) {
    return { ok: false, status: 400, code: 'invalid_id', error: 'Invalid trajectoryId.' };
  }
  const rootDir = trajectoriesRootDir();
  let canonRoot;
  try {
    canonRoot = realpathNative(rootDir);
  } catch (err) {
    const notFound = err?.code === 'ENOENT';
    return {
      ok: false,
      status: notFound ? 404 : 500,
      code: notFound ? 'not_found' : 'root_error',
      error: notFound ? `Trajectory "${id}" not found.` : err?.message || 'IO error.',
    };
  }
  return verifyCanonicalTrajectoryChild(canonRoot, id);
}

export function readTrajectoryStateStrict(trajDir) {
  const file = path.join(trajDir, 'state.json');
  let raw;
  try {
    raw = readTextRetry(file);
  } catch (err) {
    if (err?.code === 'ENOENT') {
      return { ok: false, code: 'no_state', error: 'Trajectory is missing state.json.' };
    }
    return { ok: false, code: 'read_error', error: err?.message || 'Failed to read state.json.' };
  }
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, code: 'corrupt_state', error: 'Trajectory state.json is not an object.' };
    }
    if (!Array.isArray(parsed.jobs)) {
      return { ok: false, code: 'corrupt_state', error: 'Trajectory state.json jobs is invalid.' };
    }
    return { ok: true, state: parsed };
  } catch {
    return {
      ok: false,
      code: 'corrupt_state',
      error: 'Trajectory state.json contains corrupted JSON; refusing deletion.',
    };
  }
}

export function checkWorkspaceExistsOnDisk(workspaceRoot) {
  if (!workspaceRoot || typeof workspaceRoot !== 'string') return null;
  try {
    return fs.statSync(workspaceRoot).isDirectory();
  } catch (err) {
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') return false;
    return null;
  }
}

export function readTrajectoryWorkspaceMeta(trajDir, stateObj = null) {
  let state = stateObj;
  if (!state) {
    const strict = readTrajectoryStateStrict(trajDir);
    if (strict.ok) state = strict.state;
  }
  let workspaceRoot =
    typeof state?.workspace_root === 'string' && state.workspace_root.trim()
      ? state.workspace_root.trim()
      : null;
  if (!workspaceRoot) workspaceRoot = lookupWorkspaceRootInRepoIndex(trajDir);
  if (!workspaceRoot && Array.isArray(state?.jobs)) {
    for (let i = state.jobs.length - 1; i >= 0; i -= 1) {
      const cwd = state.jobs[i]?.cwd;
      if (typeof cwd === 'string' && cwd.trim()) {
        workspaceRoot = cwd.trim();
        break;
      }
    }
  }
  return {
    workspace_root: workspaceRoot,
    workspace_exists: checkWorkspaceExistsOnDisk(workspaceRoot),
  };
}

export function isActiveTrajectoryMatch(trajDir, workspaceRoot, activeWorkspace) {
  if (!activeWorkspace) return false;
  const activeTraj = workspaceTrajectoryDir(activeWorkspace);
  if (normalizePathCompare(trajDir) === normalizePathCompare(activeTraj)) return true;
  if (
    workspaceRoot &&
    normalizePathCompare(workspaceRoot) === normalizePathCompare(activeWorkspace)
  ) {
    return true;
  }
  return false;
}

export function scanTrajectoryExtras(trajDir) {
  let hasConfig = false;
  const extraFiles = [];
  const orphanSpecs = [];
  try {
    for (const ent of fs.readdirSync(trajDir, { withFileTypes: true })) {
      const name = ent.name;
      if (
        name === 'state.json' ||
        name.startsWith('state.json.tmp-') ||
        name === 'state.lock' ||
        name.startsWith('state.lock.') ||
        name === 'jobs'
      ) {
        continue;
      }
      if (name === 'config.json') hasConfig = true;
      extraFiles.push(name);
    }
  } catch {}
  try {
    for (const name of fs.readdirSync(path.join(trajDir, 'jobs'))) {
      if (name.endsWith('.spec.json')) orphanSpecs.push(name);
    }
  } catch {}
  return { hasConfig, extraFiles, orphanSpecs };
}

function evaluateDeletionSafety({
  id,
  trajDir,
  stateRes,
  extras,
  activeWorkspace,
  includeExtras,
  probe,
}) {
  if (!stateRes.ok) {
    return {
      ok: false,
      status: stateRes.code === 'no_state' ? 404 : 409,
      can_delete: false,
      reason_code: stateRes.code,
      error: stateRes.error,
    };
  }
  const state = stateRes.state;
  const jobs = state.jobs;
  const meta = readTrajectoryWorkspaceMeta(trajDir, state);
  const isActive = isActiveTrajectoryMatch(trajDir, meta.workspace_root, activeWorkspace);
  const base = {
    id,
    trajectory_dir: trajDir,
    workspace_root: meta.workspace_root,
    workspace_exists: meta.workspace_exists,
    is_active: isActive,
    has_config: extras.hasConfig,
    extra_files: extras.extraFiles,
  };
  if (isActive) {
    return {
      ok: false,
      status: 409,
      can_delete: false,
      reason_code: 'active_workspace',
      error: 'Cannot delete the currently active workspace trajectory.',
      ...base,
    };
  }
  if (jobs.length > 0) {
    const hasRunning = jobs.some((j) => liveJobStatus(j, probe) === 'running');
    const activeFlows = collectActiveFlowIds(jobs);
    const reasonCode = hasRunning
      ? 'has_running_jobs'
      : activeFlows.size > 0
        ? 'active_workflow'
        : 'not_empty';
    return {
      ok: false,
      status: 409,
      can_delete: false,
      reason_code: reasonCode,
      error: hasRunning
        ? 'Trajectory still has running job(s); stop and remove jobs first.'
        : `Trajectory still has ${jobs.length} job(s); clear jobs first.`,
      ...base,
    };
  }
  if (extras.orphanSpecs.length > 0) {
    return {
      ok: false,
      status: 409,
      can_delete: false,
      reason_code: 'launching_job',
      error: 'Trajectory has an in-flight or unrecorded job spec; refusing deletion.',
      ...base,
    };
  }
  if (!includeExtras && (extras.hasConfig || extras.extraFiles.length > 0)) {
    const code = extras.hasConfig ? 'has_config' : 'has_extra_files';
    return {
      ok: false,
      status: 409,
      can_delete: false,
      reason_code: code,
      error: extras.hasConfig
        ? 'Trajectory contains config.json; explicit confirmation is required to delete it.'
        : `Trajectory contains extra file(s) (${extras.extraFiles.join(', ')}); confirm to delete.`,
      ...base,
    };
  }
  return { ok: true, status: 200, can_delete: true, reason_code: null, ...base };
}

export function inspectTrajectorySummaryMeta(trajDir, stateRes, activeWorkspace = null, probe) {
  const extras = scanTrajectoryExtras(trajDir);
  const meta = readTrajectoryWorkspaceMeta(trajDir, stateRes.ok ? stateRes.state : null);
  const isActive = isActiveTrajectoryMatch(trajDir, meta.workspace_root, activeWorkspace);
  // `can_delete` mirrors the default `trajectory:delete` call (includeExtras: false), which
  // refuses when config/extras exist; `can_delete_with_extras` is the explicit-confirm path.
  const base = { id: path.basename(trajDir), trajDir, stateRes, extras, activeWorkspace, probe };
  const evalRes = evaluateDeletionSafety({ ...base, includeExtras: false });
  const withExtras = evaluateDeletionSafety({ ...base, includeExtras: true });
  return {
    workspace_root: meta.workspace_root,
    workspace_exists: meta.workspace_exists,
    is_active: isActive,
    has_config: extras.hasConfig,
    extra_files: extras.extraFiles,
    can_delete: evalRes.can_delete,
    delete_block_reason: evalRes.can_delete ? null : evalRes.reason_code,
    can_delete_with_extras: withExtras.can_delete,
  };
}

// A malformed sibling index can block native root lookup for an unbound legacy
// state. Distinguish this case from an I/O error; never waive an unreadable file.
function hasMalformedRepoIndex() {
  const dir = path.join(braidHomeDir(), 'repo-index');
  let malformed = false;
  try {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
      const raw = readTextRetry(path.join(dir, entry.name));
      try {
        JSON.parse(raw);
      } catch {
        malformed = true;
      }
    }
  } catch {
    return false;
  }
  return malformed;
}

function bareLegacyState(trajDir, state, locked = false) {
  return (
    state?.jobs.length === 0 &&
    !state.workspace_root &&
    !state.pending_artifacts?.length &&
    fs
      .readdirSync(trajDir)
      .every((name) => name === 'state.json' || (locked && name === 'state.lock'))
  );
}

function nativeTrajectory(safe, activeWorkspace, includeExtras, dryRun) {
  if (resolveCoreBackend() === 'js') return null;
  const { id, trajDir } = safe;
  const payload = {
    home: path.resolve(braidHomeDir()),
    name: id,
    active: path.resolve(activeWorkspace || process.cwd()),
    includeExtras: Boolean(includeExtras),
  };
  const stateRes = readTrajectoryStateStrict(trajDir);
  const check = evaluateDeletionSafety({
    id,
    trajDir,
    stateRes,
    extras: scanTrajectoryExtras(trajDir),
    activeWorkspace,
    includeExtras,
  });
  if (
    !dryRun &&
    check.ok &&
    stateRes.state.pending_artifacts?.length &&
    !fs.existsSync(path.join(trajDir, 'state.lock'))
  ) {
    retryArtifactCleanup(trajDir);
  }
  const plan = invokeNativeStateOp('trajectory_delete_plan', payload);
  if (!plan) return null;
  if (!check.ok) return check;
  if (
    plan.reason_code === 'read_error' &&
    !check.workspace_root &&
    bareLegacyState(trajDir, stateRes.state) &&
    hasMalformedRepoIndex()
  ) {
    return check;
  }
  if (plan.can_delete && dryRun) return check;
  const result = plan.can_delete
    ? invokeNativeStateOp('trajectory_delete', payload, { mode: 'rust' })
    : plan;
  if (result.deleted) return deletedTrajectory(check);
  const reason = result.reason_code || 'delete_failed';
  return {
    ...check,
    ok: false,
    can_delete: false,
    status:
      reason === 'not_found' || reason === 'no_state'
        ? 404
        : reason === 'delete_failed'
          ? 500
          : 409,
    reason_code: reason,
    error: `Cannot remove trajectory "${id}": ${reason}.`,
    ...(result.quarantine ? { partial: true, quarantine: result.quarantine } : {}),
  };
}

export function inspectTrajectoryDeletion(
  trajectoryId,
  { activeWorkspace = null, includeExtras = false } = {}
) {
  const safe = resolveSafeTrajectoryDir(trajectoryId);
  if (!safe.ok) return { ...safe, can_delete: false, reason_code: safe.code };
  const native = nativeTrajectory(safe, activeWorkspace, includeExtras, true);
  if (native) return native;
  const lockPath = path.join(safe.trajDir, 'state.lock');
  return withStateLock(lockPath, () =>
    evaluateDeletionSafety({
      id: safe.id,
      trajDir: safe.trajDir,
      stateRes: readTrajectoryStateStrict(safe.trajDir),
      extras: scanTrajectoryExtras(safe.trajDir),
      activeWorkspace,
      includeExtras: Boolean(includeExtras),
    })
  );
}

export function deleteTrajectoryById(
  trajectoryId,
  { activeWorkspace = null, includeExtras = false, dryRun = false } = {}
) {
  const safe = resolveSafeTrajectoryDir(trajectoryId);
  if (!safe.ok) return { ...safe, can_delete: false, deleted: false, dry_run: Boolean(dryRun) };
  const trajDir = safe.trajDir;
  let quarantined = null;
  let inspection;
  try {
    const native = nativeTrajectory(safe, activeWorkspace, includeExtras, dryRun);
    if (native && (dryRun || !native.can_delete || native.deleted)) {
      return { deleted: false, dry_run: Boolean(dryRun), ...native };
    }
    // Only the bare legacy case needs the host's per-index check under the native lock.
    const lock = native ? withStoreLock : withStateLock;
    inspection = lock(path.join(trajDir, 'state.lock'), () => {
      const stateRes = readTrajectoryStateStrict(trajDir);
      if (native && !bareLegacyState(trajDir, stateRes.state, true)) {
        return {
          ok: false,
          status: 409,
          can_delete: false,
          reason_code: 'concurrent_change',
          error: 'Trajectory changed during deletion; refusing to remove it.',
        };
      }
      if (
        !dryRun &&
        stateRes.ok &&
        !stateRes.state.jobs.length &&
        Array.isArray(stateRes.state.pending_artifacts) &&
        stateRes.state.pending_artifacts.length
      ) {
        settleArtifacts(path.join(trajDir, 'state.json'), stateRes.state);
      }
      const check = evaluateDeletionSafety({
        id: safe.id,
        trajDir,
        stateRes,
        extras: scanTrajectoryExtras(trajDir),
        activeWorkspace,
        includeExtras: Boolean(includeExtras),
      });
      if (!check.ok || !check.can_delete || dryRun) return check;
      // 持锁后原子改名隔离；并发写入只能落到已不存在的原路径。
      const trash = path.join(
        path.dirname(trajDir),
        `.trash-${safe.id}-${process.pid}-${Date.now()}`
      );
      try {
        fs.renameSync(trajDir, trash);
      } catch (err) {
        const detail = err?.code || err?.message || 'unknown error';
        return {
          ...check,
          ok: false,
          status: 409,
          can_delete: false,
          reason_code: 'concurrent_change',
          error: `Trajectory changed during deletion; refusing to remove it (${detail}).`,
        };
      }
      quarantined = trash;
      return check;
    });
  } catch (err) {
    const notFound = err?.code === 'ENOENT';
    return {
      ok: false,
      status: notFound ? 404 : 500,
      deleted: false,
      id: safe.id,
      trajectory_dir: trajDir,
      error: notFound
        ? `Trajectory "${safe.id}" not found.`
        : err?.message || `Failed to lock trajectory "${safe.id}".`,
    };
  }
  if (!inspection.ok || !inspection.can_delete) {
    return { ...inspection, deleted: false, dry_run: Boolean(dryRun) };
  }
  if (dryRun) return { ...inspection, deleted: false, dry_run: true };
  try {
    fs.rmSync(quarantined, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  } catch (err) {
    try {
      // Never resurrect a deadlocked live-PID lock from the quarantined copy.
      fs.rmSync(path.join(quarantined, 'state.lock'), { recursive: true, force: true });
      fs.renameSync(quarantined, trajDir);
    } catch {}
    return {
      ok: false,
      status: 500,
      deleted: false,
      partial: fs.existsSync(trajDir),
      id: inspection.id,
      trajectory_dir: trajDir,
      error: err?.message || `Failed to remove trajectory "${inspection.id}".`,
    };
  }
  return deletedTrajectory(inspection);
}

function deletedTrajectory(inspection) {
  const trajDir = inspection.trajectory_dir;
  const indexRemoved = removeTrajectoryFromRepoIndex(trajDir);
  return {
    ok: true,
    status: 200,
    deleted: true,
    dry_run: false,
    id: inspection.id,
    trajectory_dir: trajDir,
    workspace_root: inspection.workspace_root,
    workspace_exists: inspection.workspace_exists,
    has_config: inspection.has_config,
    extra_files: inspection.extra_files,
    repo_index_removed: indexRemoved,
  };
}

export function pruneEmptyTrajectories({ activeWorkspace = null, dryRun = false } = {}) {
  const rootDir = trajectoriesRootDir();
  if (!fs.existsSync(rootDir)) {
    return { ok: true, dry_run: Boolean(dryRun), deleted: [], matched: [], skipped: [] };
  }
  const matched = [];
  const deleted = [];
  const skipped = [];
  for (const ent of fs.readdirSync(rootDir, { withFileTypes: true })) {
    if (!ent.isDirectory() && !ent.isSymbolicLink()) continue;
    if (ent.name.startsWith('.')) continue; // 删除隔离目录 `.trash-*`
    const id = ent.name;
    const check = inspectTrajectoryDeletion(id, { activeWorkspace, includeExtras: false });
    if (!check.can_delete) {
      skipped.push({
        id,
        reason: check.reason_code || check.code || 'blocked',
        error: check.error || null,
        has_config: Boolean(check.has_config),
        extra_files: check.extra_files || [],
      });
      continue;
    }
    matched.push({
      id: check.id,
      workspace_root: check.workspace_root,
      workspace_exists: check.workspace_exists,
    });
    if (!dryRun) {
      const res = deleteTrajectoryById(id, {
        activeWorkspace,
        includeExtras: false,
        dryRun: false,
      });
      if (res.ok && res.deleted) deleted.push(res.id);
      else skipped.push({ id, reason: 'delete_failed', error: res.error || 'Delete failed' });
    }
  }
  return { ok: true, dry_run: Boolean(dryRun), matched, deleted, skipped };
}
