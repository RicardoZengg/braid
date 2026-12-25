import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
  braidHomeDir,
  globalConfigFilePath,
  loadEffectiveConfig,
  realpathNative,
} from './config.mjs';
import { detectDshConfigDrift } from './dsh-config-drift.mjs';
import { checkAllInstalledContracts } from './contract-check.mjs';
import { loadJobMap, readJobWorkspaceDiff, resolveTargetWorkspace } from './job-diff.mjs';
import { isJobVisibleToHost } from './host-sessions.mjs';
import {
  collectActiveFlowIds,
  liveJobStatus,
  loadTrajectoryJobs,
  repoRoot,
  updateState,
  updateTrajectoryState,
} from './job-store.mjs';
import { deriveProjectKey } from './session-tree.mjs';
import {
  cancelBoardJob,
  collectFlowChildIds,
  collectThreadJobIds,
  resolveBoardWorkspace,
} from './sidebar-state.mjs';
import { discoverAllTargets } from './targets.mjs';
import {
  deleteTrajectoryById,
  inspectTrajectoryDeletion,
  inspectTrajectorySummaryMeta,
  readTrajectoryStateStrict,
  readTrajectoryWorkspaceMeta,
  resolveSafeTrajectoryDir,
} from './trajectory-manage.mjs';

export { deleteTrajectoryById, inspectTrajectoryDeletion };
export { readJobWorkspaceDiff };

function normalizeIds(rawIds) {
  const list = Array.isArray(rawIds) ? rawIds : rawIds ? [rawIds] : [];
  const out = [];
  const seen = new Set();
  for (const item of list) {
    const id = typeof item === 'string' ? item.trim() : '';
    if (id && !seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}

function expandDeleteTargets(requestedIds, byId, allJobs, { includeThread, includeFlowChildren }) {
  const expanded = new Set();
  const notFound = [];
  for (const id of requestedIds) {
    const hit = byId.get(id);
    if (!hit) {
      notFound.push(id);
      continue;
    }
    expanded.add(id);
    if (includeThread) {
      for (const relId of collectThreadJobIds(allJobs, hit.job)) expanded.add(relId);
    }
    if (includeFlowChildren && hit.job.target === 'flow') {
      for (const childId of collectFlowChildIds(allJobs, hit.job)) expanded.add(childId);
    }
  }
  return { expanded: [...expanded], notFound };
}

async function resolveDeletableByRoot(expandedIds, byId, cancelRunning, trajectoryDir = null) {
  const byRoot = new Map();
  const skippedRunning = [];
  for (const id of expandedIds) {
    const hit = byId.get(id);
    if (!hit) continue;
    const root = hit.entry.workspace_root;
    const status = liveJobStatus(hit.job);
    if (status === 'running') {
      if (!cancelRunning) {
        skippedRunning.push({ id, target: hit.job.target, status });
        continue;
      }
      const canceled = await cancelBoardJob(root, id, { trajectoryDir });
      if (!canceled.ok || canceled.status === 'running') {
        skippedRunning.push({
          id,
          target: hit.job.target,
          status: canceled.status || 'running',
          error: canceled.message || 'Failed to stop running job.',
        });
        continue;
      }
    }
    if (!byRoot.has(root)) byRoot.set(root, new Set());
    byRoot.get(root).add(id);
  }
  return { byRoot, skippedRunning };
}

export async function deleteWorkspaceJobs(
  workspaceInput,
  {
    ids = [],
    includeThread = false,
    includeFlowChildren = false,
    cancelRunning = false,
    trajectoryDir = null,
  } = {}
) {
  const requested = normalizeIds(ids);
  if (!requested.length) {
    return {
      ok: false,
      error: 'At least one job id is required.',
      deleted: [],
      skipped_running: [],
      not_found: [],
    };
  }
  const workspace = resolveTargetWorkspace(workspaceInput, trajectoryDir);
  const { byId, allJobs } = loadJobMap(workspace, trajectoryDir);
  const { expanded, notFound } = expandDeleteTargets(requested, byId, allJobs, {
    includeThread: Boolean(includeThread),
    includeFlowChildren: Boolean(includeFlowChildren),
  });
  const { byRoot, skippedRunning } = await resolveDeletableByRoot(
    expanded,
    byId,
    Boolean(cancelRunning),
    trajectoryDir
  );

  const deleted = [];
  for (const [root, idSet] of byRoot.entries()) {
    const mutate = (state) => {
      const kept = [];
      const gone = [];
      const activeFlows = collectActiveFlowIds(state.jobs);
      for (const job of state.jobs || []) {
        if (!idSet.has(job.id)) {
          kept.push(job);
          continue;
        }
        if (
          liveJobStatus(job) === 'running' ||
          activeFlows.has(job.id) ||
          activeFlows.has(job.workflow_task?.flow_id) ||
          activeFlows.has(job.parent_job_id)
        ) {
          skippedRunning.push({ id: job.id, target: job.target, status: liveJobStatus(job) });
          kept.push(job);
          continue;
        }
        gone.push(job.id);
      }
      state.jobs = kept;
      return gone;
    };
    const removed = trajectoryDir
      ? updateTrajectoryState(trajectoryDir, mutate)
      : updateState(mutate, root);
    deleted.push(...removed);
  }

  return {
    ok: notFound.length < requested.length || deleted.length > 0 || skippedRunning.length > 0,
    workspace,
    deleted,
    skipped_running: skippedRunning,
    not_found: notFound,
  };
}

export function archiveWorkspaceJobs(
  workspaceInput,
  {
    ids = [],
    includeThread = true,
    includeFlowChildren = false,
    archived = true,
    trajectoryDir = null,
  } = {}
) {
  const requested = normalizeIds(ids);
  if (!requested.length) {
    return { ok: false, error: 'At least one job id is required.', updated: [], not_found: [] };
  }
  const workspace = resolveTargetWorkspace(workspaceInput, trajectoryDir);
  const { byId, allJobs } = loadJobMap(workspace, trajectoryDir);
  const { expanded, notFound } = expandDeleteTargets(requested, byId, allJobs, {
    includeThread: Boolean(includeThread),
    includeFlowChildren: Boolean(includeFlowChildren),
  });
  const byRoot = new Map();
  for (const id of expanded) {
    const hit = byId.get(id);
    if (!hit) continue;
    const root = hit.entry.workspace_root;
    if (!byRoot.has(root)) byRoot.set(root, new Set());
    byRoot.get(root).add(id);
  }
  const stamp = archived ? new Date().toISOString() : null;
  const updated = [];
  for (const [root, idSet] of byRoot.entries()) {
    const mutate = (state) => {
      const done = [];
      for (const job of state.jobs || []) {
        if (!idSet.has(job.id)) continue;
        if (stamp) job.archived_at = stamp;
        else delete job.archived_at;
        done.push(job.id);
      }
      return done;
    };
    const changed = trajectoryDir
      ? updateTrajectoryState(trajectoryDir, mutate)
      : updateState(mutate, root);
    updated.push(...changed);
  }
  return {
    ok: updated.length > 0 || notFound.length < requested.length,
    workspace,
    archived: Boolean(archived),
    updated,
    not_found: notFound,
  };
}

const TRAJECTORY_BYTES_TTL_MS = 10_000;
const trajectoryBytesCache = new Map();

function measureDirBytesCached(trajDir) {
  const now = Date.now();
  let mtime = 0;
  try {
    mtime = fs.statSync(path.join(trajDir, 'state.json')).mtimeMs;
  } catch {}
  const hit = trajectoryBytesCache.get(trajDir);
  if (hit && hit.mtime === mtime && now - hit.at < TRAJECTORY_BYTES_TTL_MS) return hit.bytes;
  const bytes = measureDirBytes(trajDir);
  trajectoryBytesCache.set(trajDir, { at: now, mtime, bytes });
  return bytes;
}

function measureDirBytes(dirPath) {
  let total = 0;
  let entries;
  try {
    entries = fs.readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const entry of entries) {
    const full = path.join(dirPath, entry.name);
    if (entry.isDirectory()) total += measureDirBytes(full);
    else if (entry.isFile()) {
      try {
        total += fs.statSync(full).size;
      } catch {}
    }
  }
  return total;
}

function summarizeTrajectoryDir(dirName, trajDir, activeWorkspace, currentHost = null) {
  const stateRes = readTrajectoryStateStrict(trajDir);
  const jobs = stateRes.ok ? stateRes.state.jobs : loadTrajectoryJobs(trajDir);
  const scoped = Boolean(currentHost) && jobs.length > 0;
  const visibleJobs = scoped ? jobs.filter((job) => isJobVisibleToHost(job, currentHost)) : jobs;
  if (scoped && visibleJobs.length === 0) return null;
  const counts = {
    total: visibleJobs.length,
    running: 0,
    done: 0,
    error: 0,
    canceled: 0,
    attention: 0,
  };
  let lastActivityAt = null;
  for (const job of visibleJobs) {
    const st = liveJobStatus(job);
    if (st === 'running') counts.running += 1;
    else if (st === 'done') counts.done += 1;
    else if (st === 'canceled') counts.canceled += 1;
    else if (st === 'attention') counts.attention += 1;
    else counts.error += 1;
    const stamp = job.finished_at || job.started_at || null;
    if (stamp && (!lastActivityAt || stamp > lastActivityAt)) lastActivityAt = stamp;
  }
  const meta = inspectTrajectorySummaryMeta(trajDir, stateRes, activeWorkspace);
  return {
    id: dirName,
    trajectory_dir: trajDir,
    workspace_root: meta.workspace_root,
    workspace_exists: meta.workspace_exists,
    project: deriveProjectKey(meta.workspace_root),
    is_active: meta.is_active,
    has_config: meta.has_config,
    extra_files: meta.extra_files,
    can_delete: meta.can_delete,
    can_delete_with_extras: meta.can_delete_with_extras,
    delete_block_reason: meta.delete_block_reason,
    bytes: measureDirBytesCached(trajDir),
    last_activity_at: lastActivityAt,
    archived: visibleJobs.filter((j) => Boolean(j.archived_at)).length,
    ...counts,
  };
}

export function listAllTrajectories({ activeWorkspace = null, currentHost = null } = {}) {
  const rootDir = path.join(braidHomeDir(), 'trajectories');
  if (!fs.existsSync(rootDir)) return [];
  let activeResolved = null;
  if (activeWorkspace) {
    try {
      activeResolved = realpathNative(resolveBoardWorkspace(activeWorkspace));
    } catch {
      activeResolved = path.resolve(activeWorkspace);
    }
  }
  const items = [];
  for (const entry of fs.readdirSync(rootDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    if (entry.name.startsWith('.')) continue; // 删除隔离目录 `.trash-*`
    const trajDir = path.join(rootDir, entry.name);
    if (!fs.existsSync(path.join(trajDir, 'state.json'))) continue;
    const summary = summarizeTrajectoryDir(entry.name, trajDir, activeResolved, currentHost);
    if (summary) items.push(summary);
  }
  items.sort((a, b) => {
    if (a.is_active !== b.is_active) return a.is_active ? -1 : 1;
    return String(b.last_activity_at || '').localeCompare(String(a.last_activity_at || ''));
  });
  return items;
}

export function resolveTrajectoryDirById(trajectoryId) {
  const safe = resolveSafeTrajectoryDir(trajectoryId);
  if (!safe.ok) return null;
  return fs.existsSync(path.join(safe.trajDir, 'state.json')) ? safe.trajDir : null;
}

export function hasTrajectoryById(trajectoryId) {
  return Boolean(resolveTrajectoryDirById(trajectoryId));
}

export function resolveTrajectoryWorkspaceById(trajectoryId, { includeJobCwd = false } = {}) {
  const trajDir = resolveTrajectoryDirById(trajectoryId);
  if (!trajDir) return null;
  const root = readTrajectoryWorkspaceMeta(trajDir).workspace_root;
  if (root || !includeJobCwd) return root;
  return loadTrajectoryJobs(trajDir).find((job) => job?.cwd)?.cwd || null;
}

export function runEnvironmentDoctor({ workspaceRoot = null } = {}) {
  const targets = discoverAllTargets();
  const { allOk, contracts } = checkAllInstalledContracts(targets);
  // The active workspace wins over the daemon's cwd, so sessionless doctor reads the project
  // the caller is looking at instead of whatever directory the process happened to start in.
  const loaded = loadEffectiveConfig({ workspaceRoot: workspaceRoot || repoRoot() });
  return {
    ok: true,
    all_contracts_ok: allOk,
    checked_at: new Date().toISOString(),
    targets,
    contracts,
    dsh_config_drift: detectDshConfigDrift({ braidConfig: loaded.config }),
  };
}

export function openGlobalConfigFile({ dryRun = false } = {}) {
  const configPath = globalConfigFilePath();
  try {
    if (!fs.existsSync(configPath)) {
      fs.mkdirSync(path.dirname(configPath), { recursive: true });
      fs.writeFileSync(configPath, '{}\n', 'utf8');
    }
  } catch (err) {
    return { ok: false, path: configPath, fallback: 'inline', error: err.message };
  }
  if (dryRun) return { ok: true, path: configPath, dry_run: true };
  try {
    const cmd =
      process.platform === 'win32'
        ? 'explorer.exe'
        : process.platform === 'darwin'
          ? 'open'
          : 'xdg-open';
    const child = spawn(cmd, [configPath], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    child.on('error', () => {});
    child.unref();
    return { ok: true, path: configPath };
  } catch (err) {
    return { ok: false, path: configPath, fallback: 'inline', error: err.message };
  }
}
