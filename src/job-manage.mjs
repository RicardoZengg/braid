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
import { gitBranch, sh } from './envelope.mjs';
import { gitHeadSha, readGitDiff } from './flow/git-delta.mjs';
import {
  liveJobStatus,
  loadTrajectoryJobs,
  normalizeWorkspaceDeltaPath,
  repoRoot,
  unlinkJobArtifacts,
  updateState,
  updateTrajectoryState,
} from './job-store.mjs';
import { excerpt } from './observation.mjs';
import { resolveFamilyTrajectories } from './repo-family.mjs';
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

const MAX_DIFF_VIEW_BYTES = 64 * 1024;
const MAX_UNTRACKED_PREVIEW_BYTES = 16 * 1024;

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

function loadFamilyJobMap(workspace) {
  const byId = new Map();
  const allJobs = [];
  for (const entry of resolveFamilyTrajectories(workspace)) {
    for (const job of loadTrajectoryJobs(entry.trajectory_dir)) {
      if (!job?.id || byId.has(job.id)) continue;
      byId.set(job.id, { job, entry });
      allJobs.push(job);
    }
  }
  return { byId, allJobs };
}

// Single-trajectory map for legacy dirs whose workspace hash no longer resolves.
function loadTrajectoryJobMap(trajectoryDir, workspaceRoot) {
  const byId = new Map();
  const allJobs = [];
  for (const job of loadTrajectoryJobs(trajectoryDir)) {
    if (!job?.id || byId.has(job.id)) continue;
    byId.set(job.id, {
      job,
      entry: {
        workspace_root: workspaceRoot || job.cwd || trajectoryDir,
        trajectory_dir: trajectoryDir,
        is_primary: true,
        worktree_name: null,
      },
    });
    allJobs.push(job);
  }
  return { byId, allJobs };
}

function resolveTargetWorkspace(workspaceInput, trajectoryDir) {
  if (!trajectoryDir) return resolveBoardWorkspace(workspaceInput);
  const cwd =
    workspaceInput ||
    loadTrajectoryJobs(trajectoryDir).find((job) => job?.cwd)?.cwd ||
    trajectoryDir;
  return resolveBoardWorkspace(cwd);
}

function loadJobMap(workspace, trajectoryDir) {
  return trajectoryDir
    ? loadTrajectoryJobMap(trajectoryDir, workspace)
    : loadFamilyJobMap(workspace);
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
      for (const job of state.jobs || []) {
        if (!idSet.has(job.id)) {
          kept.push(job);
          continue;
        }
        if (liveJobStatus(job) === 'running') {
          skippedRunning.push({ id: job.id, target: job.target, status: 'running' });
          kept.push(job);
          continue;
        }
        unlinkJobArtifacts(job);
        if (state.sessions) delete state.sessions[job.id];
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

function summarizeTrajectoryDir(dirName, trajDir, activeWorkspace) {
  const stateRes = readTrajectoryStateStrict(trajDir);
  const jobs = stateRes.ok ? stateRes.state.jobs : loadTrajectoryJobs(trajDir);
  const counts = { total: jobs.length, running: 0, done: 0, error: 0, canceled: 0, attention: 0 };
  let lastActivityAt = null;
  for (const job of jobs) {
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
    archived: jobs.filter((j) => Boolean(j.archived_at)).length,
    ...counts,
  };
}

export function listAllTrajectories({ activeWorkspace = null } = {}) {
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
    items.push(summarizeTrajectoryDir(entry.name, trajDir, activeResolved));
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

function readJsonQuiet(filePath) {
  if (!filePath) return null;
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function normalizeJobFilePath(raw, root) {
  let s = String(raw || '').replace(/[\r\n]+$/u, '');
  if (!s.trim()) return '';
  s = s.replace(/^[ MADRCU?!]{2}\s+/u, '').trim();
  const arrow = s.indexOf(' -> ');
  if (arrow >= 0) s = s.slice(arrow + 4).trim();
  s = s.replace(/^["']|["']$/gu, '');
  if (!s) return '';
  if (path.isAbsolute(s) && root) {
    const rel = path.relative(root, s);
    if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) s = rel;
    else return '';
  }
  return normalizeWorkspaceDeltaPath(s);
}

function collectJobCandidateFiles(job, root) {
  const finalMeta = job.result_file ? readJsonQuiet(`${job.result_file}.status.json`) : null;
  const progress = readJsonQuiet(job.progress_file);
  const rawList = [
    ...(Array.isArray(job.workspace_delta) ? job.workspace_delta : []),
    ...(Array.isArray(finalMeta?.workspace_delta) ? finalMeta.workspace_delta : []),
    ...(Array.isArray(progress?.touched_files) ? progress.touched_files : []),
  ];
  const seen = new Set();
  const files = [];
  for (const item of rawList) {
    const clean = normalizeJobFilePath(item, root);
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    files.push(clean);
    if (files.length >= 50) break;
  }
  return files;
}

function buildUntrackedDiffChunk(root, relFile, budget) {
  if (budget < 128) return '';
  const abs = path.resolve(root, relFile);
  const rootPrefix = root.endsWith(path.sep) ? root : root + path.sep;
  if (!abs.startsWith(rootPrefix)) return '';
  try {
    const st = fs.lstatSync(abs);
    if (!st.isFile() || st.size > MAX_UNTRACKED_PREVIEW_BYTES) return '';
    const buf = fs.readFileSync(abs);
    if (buf.includes(0)) return '';
    const lines = buf.toString('utf8').split(/\r?\n/u);
    if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
    const header =
      `diff --git a/${relFile} b/${relFile}\n` +
      `new file\n--- /dev/null\n+++ b/${relFile}\n@@ -0,0 +1,${lines.length} @@\n`;
    const body = lines.map((l) => `+${l}`).join('\n');
    return excerpt(`${header}${body}`, budget).text;
  } catch {
    return '';
  }
}

function parseUnifiedDiffStats(diffText) {
  const perFile = new Map();
  let cur = null;
  let totalAdded = 0;
  let totalRemoved = 0;
  for (const line of String(diffText || '').split(/\r?\n/u)) {
    const hdr = /^diff --git a\/(.+?) b\/(.+)$/u.exec(line);
    if (hdr) {
      cur = hdr[2];
      if (!perFile.has(cur)) perFile.set(cur, { path: cur, added: 0, removed: 0 });
      continue;
    }
    if (!cur) continue;
    if (line.startsWith('+') && !line.startsWith('+++')) {
      perFile.get(cur).added += 1;
      totalAdded += 1;
    } else if (line.startsWith('-') && !line.startsWith('---')) {
      perFile.get(cur).removed += 1;
      totalRemoved += 1;
    }
  }
  return {
    fileStats: [...perFile.values()],
    totals: { files: perFile.size, added: totalAdded, removed: totalRemoved },
  };
}

function appendUntrackedDiffChunks(diff, root, files, covered) {
  let out = diff;
  for (const f of files) {
    if (covered.has(f)) continue;
    const remain = MAX_DIFF_VIEW_BYTES - Buffer.byteLength(out, 'utf8');
    if (remain < 256) return { diff: out, truncated: true };
    const chunk = buildUntrackedDiffChunk(root, f, remain);
    if (chunk) out = out ? `${out}\n${chunk}` : chunk;
  }
  return { diff: out, truncated: false };
}

export function readJobWorkspaceDiff(workspaceInput, jobId, { trajectoryDir = null } = {}) {
  const workspace = resolveTargetWorkspace(workspaceInput, trajectoryDir);
  const id = typeof jobId === 'string' ? jobId.trim() : '';
  if (!id) return { ok: false, workspace, job_id: null, error: 'Job ID is required.' };
  const { byId } = loadJobMap(workspace, trajectoryDir);
  const found = byId.get(id);
  if (!found) {
    return {
      ok: false,
      workspace,
      job_id: id,
      error: `No job "${id}" recorded in this workspace.`,
    };
  }
  const job = found.job;
  const cwd = job.cwd || workspace;
  const root = repoRoot(cwd);
  const files = collectJobCandidateFiles(job, root);
  const liveHead = gitHeadSha(root);
  let baseHead = liveHead;
  if (job.base_head && liveHead) {
    const chk = sh('git', ['--no-optional-locks', 'cat-file', '-e', `${job.base_head}^{commit}`], {
      cwd: root,
    });
    if (chk.code === 0) baseHead = job.base_head;
  }
  const branch = job.branch || gitBranch(cwd) || null;
  let diff =
    baseHead && files.length > 0 ? readGitDiff(root, baseHead, files, MAX_DIFF_VIEW_BYTES) : '';
  const initialStats = parseUnifiedDiffStats(diff);
  const covered = new Set(initialStats.fileStats.map((f) => f.path));
  let truncated = diff.includes('... [diff truncated]');
  if (baseHead && !truncated) {
    const appended = appendUntrackedDiffChunks(diff, root, files, covered);
    diff = appended.diff;
    truncated = appended.truncated;
  }
  const parsed = parseUnifiedDiffStats(diff);
  return {
    ok: true,
    workspace,
    job_id: job.id,
    is_git: Boolean(baseHead),
    branch,
    base_head: baseHead,
    files,
    file_stats: parsed.fileStats,
    totals: parsed.totals,
    diff,
    truncated,
  };
}

export function runEnvironmentDoctor() {
  const targets = discoverAllTargets();
  const { allOk, contracts } = checkAllInstalledContracts(targets);
  const loaded = loadEffectiveConfig({ workspaceRoot: repoRoot() });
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
