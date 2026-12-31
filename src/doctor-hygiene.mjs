import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { die, durationToMs } from './cli-args.mjs';
import { braidHomeDir, workspaceTrajectoryDir } from './config.mjs';
import {
  collectActiveFlowIds,
  isJobProtectedFromPrune,
  liveJobStatus,
  loadState,
  nativeCleanup,
  pidAlive,
  repoRoot,
  retryArtifactCleanup,
  updateState,
} from './job-store.mjs';
import { invokeNativeStateOp } from './native-core.mjs';
import {
  deleteTrajectoryById,
  inspectTrajectoryDeletion,
  inspectTrajectorySummaryMeta,
  pruneEmptyTrajectories,
  readTrajectoryStateStrict,
  resolveSafeTrajectoryDir,
  trajectoriesRootDir,
} from './trajectory-manage.mjs';
import { clearRepoFamilyCaches } from './repo-family.mjs';
import { replaceFile, withStateLock } from './state-lock.mjs';
import { listManagedWorktrees } from './worktree.mjs';

const DAY_MS = 24 * 60 * 60 * 1000;

export function parseRetentionMs(raw) {
  const s = String(raw || '').trim();
  const dayMatch = /^(\d+(?:\.\d+)?)\s*d$/iu.exec(s);
  if (dayMatch) return Math.round(Number(dayMatch[1]) * DAY_MS);
  return durationToMs(s);
}

function measureDirBytes(dirPath) {
  let total = 0;
  try {
    for (const ent of fs.readdirSync(dirPath, { withFileTypes: true })) {
      const full = path.join(dirPath, ent.name);
      if (ent.isDirectory()) total += measureDirBytes(full);
      else if (ent.isFile()) total += fs.statSync(full).size;
    }
  } catch {}
  return total;
}

function inspectStaleStateLock(stateDir) {
  const lockDir = path.join(stateDir, 'state.lock');
  if (!fs.existsSync(lockDir)) return { present: false, stale: false, owner_pid: null };
  try {
    if (fs.lstatSync(lockDir).isSymbolicLink()) {
      return { present: true, stale: false, owner_pid: null };
    }
    const entries = fs.readdirSync(lockDir);
    const match = entries.length === 1 ? /^owner-(\d+)-[a-f0-9-]+$/u.exec(entries[0]) : null;
    const ownerPid = match ? Number(match[1]) : null;
    const stale = ownerPid !== null && ownerPid > 1 && !pidAlive(ownerPid);
    return { present: true, stale, owner_pid: ownerPid };
  } catch {
    return { present: true, stale: false, owner_pid: null };
  }
}

export function inspectLocalHygiene(workspaceRoot = process.cwd()) {
  const root = repoRoot(workspaceRoot);
  const stateDir = workspaceTrajectoryDir(root);
  const stateResult = readTrajectoryStateStrict(stateDir);
  if (!stateResult.ok && stateResult.code !== 'no_state') throw new Error(stateResult.error);
  const state = stateResult.state || {};
  const jobs = Array.isArray(state.jobs) ? state.jobs : [];
  let running = 0;
  let crashed = 0;
  let archived = 0;
  for (const job of jobs) {
    const st = liveJobStatus(job);
    if (st === 'running') running += 1;
    else if (st === 'crashed') crashed += 1;
    if (job.archived_at) archived += 1;
  }
  const lock = inspectStaleStateLock(stateDir);
  let wtSummary = { total: 0, dirty: 0, missing: 0 };
  try {
    const wt = listManagedWorktrees(root);
    wtSummary = {
      total: wt.worktrees.length,
      dirty: wt.worktrees.filter((w) => w.dirty).length,
      missing: wt.worktrees.filter((w) => !w.exists).length,
    };
  } catch {}
  return {
    workspace: root,
    trajectory_bytes: measureDirBytes(stateDir),
    pending_artifacts: state.pending_artifacts?.length || 0,
    jobs: { total: jobs.length, running, crashed, archived },
    state_lock: lock,
    managed_worktrees: wtSummary,
  };
}

export function inspectDeadRepoIndexes() {
  const dir = path.join(braidHomeDir(), 'repo-index');
  if (!fs.existsSync(dir)) return [];
  const indexes = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
    const file = path.join(dir, entry.name);
    try {
      const raw = fs.readFileSync(file, 'utf8');
      const data = JSON.parse(raw);
      if (!Array.isArray(data?.trajectories)) continue;
      const alive = data.trajectories.filter(
        (item) => item?.trajectory_dir && fs.existsSync(item.trajectory_dir)
      );
      const dead = data.trajectories.length - alive.length;
      if (dead) indexes.push({ path: file, raw, data, alive, dead });
    } catch {}
  }
  return indexes;
}

function fixDeadRepoIndexes(dryRun) {
  const report = { matched_entries: 0, removed_entries: 0, removed_files: [], updated_files: [] };
  for (const index of inspectDeadRepoIndexes()) {
    report.matched_entries += index.dead;
    if (dryRun) continue;
    try {
      withStateLock(`${index.path}.lock`, () => {
        if (fs.readFileSync(index.path, 'utf8') !== index.raw) return;
        if (index.alive.length === 0) {
          fs.unlinkSync(index.path);
          report.removed_files.push(index.path);
        } else {
          const tmp = `${index.path}.tmp-${randomUUID()}`;
          try {
            fs.writeFileSync(
              tmp,
              JSON.stringify({ ...index.data, trajectories: index.alive }, null, 2) + '\n',
              { flag: 'wx' }
            );
            replaceFile(tmp, index.path);
          } finally {
            fs.rmSync(tmp, { force: true });
          }
          report.updated_files.push(index.path);
        }
        report.removed_entries += index.dead;
      });
    } catch {}
  }
  if (report.removed_entries) clearRepoFamilyCaches();
  return report;
}

function staleStateLocks(root) {
  const locks = [];
  const candidates = new Set([path.basename(workspaceTrajectoryDir(root))]);
  const dir = trajectoriesRootDir();
  if (fs.existsSync(dir)) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) candidates.add(entry.name);
    }
  }
  for (const id of candidates) {
    const safe = resolveSafeTrajectoryDir(id);
    if (!safe.ok) continue;
    const lock = inspectStaleStateLock(safe.trajDir);
    if (lock.stale)
      locks.push({ path: path.join(safe.trajDir, 'state.lock'), owner_pid: lock.owner_pid });
  }
  return locks;
}

function fixStaleStateLocks(locks, plan, dryRun) {
  const report = { matched: [], removed: [] };
  const allowed = plan && new Set(plan.stale_locks);
  for (const lock of locks) {
    const lockPath = lock.path;
    if ((allowed && !allowed.has(lockPath)) || pidAlive(lock.owner_pid)) continue;
    try {
      if (!fs.lstatSync(lockPath).isDirectory()) continue;
      const owners = fs.readdirSync(lockPath);
      const [owner] = owners;
      if (owners.length !== 1 || !owner.startsWith(`owner-${lock.owner_pid}-`)) continue;
      if (!fs.lstatSync(path.join(lockPath, owner)).isFile()) continue;
      report.matched.push(lock);
      if (!dryRun) {
        fs.unlinkSync(path.join(lockPath, owner));
        fs.rmdirSync(lockPath);
        report.removed.push(lockPath);
      }
    } catch {}
  }
  return report;
}

function inspectDoctorTrajectory(id, root) {
  const safe = resolveSafeTrajectoryDir(id);
  if (!safe.ok) return { reason: safe.code, error: safe.error };
  // 聚合 prune 会获取锁并回收旧锁；doctor 预览必须保持只读。
  if (fs.existsSync(path.join(safe.trajDir, 'state.lock'))) {
    return { reason: 'state_locked', error: 'Trajectory has a state.lock; skipped.' };
  }
  const state = readTrajectoryStateStrict(safe.trajDir);
  const meta = inspectTrajectorySummaryMeta(safe.trajDir, state, root);
  const reason = !meta.can_delete
    ? meta.delete_block_reason
    : meta.has_config
      ? 'has_config'
      : meta.extra_files.length
        ? 'has_extra_files'
        : null;
  return { ...meta, reason };
}

function fixEmptyTrajectories(root, dryRun, plan) {
  const report = { matched: [], removed: [], skipped: [] };
  const dir = trajectoriesRootDir();
  if (!fs.existsSync(dir)) return report;
  const allowed = plan && new Set(plan.empty_trajectories);
  const reasons = new Map(plan?.skipped.map(({ id, reason }) => [id, reason]));
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
    const id = entry.name;
    const check = inspectDoctorTrajectory(id, root);
    if (!check.reason && allowed && !allowed.has(id)) {
      check.reason = reasons.get(id) || 'concurrent_change';
      if (
        check.reason === 'read_error' &&
        !check.workspace_root &&
        inspectTrajectoryDeletion(id, { activeWorkspace: root }).can_delete
      )
        check.reason = null;
    }
    if (check.reason) {
      report.skipped.push({ id, ...check });
      continue;
    }
    report.matched.push({ id, workspace_root: check.workspace_root });
    if (dryRun) continue;
    const result = deleteTrajectoryById(id, { activeWorkspace: root, includeExtras: false });
    if (result.ok && result.deleted) report.removed.push(id);
    else
      report.skipped.push({
        id,
        reason: result.reason_code || 'delete_failed',
        error: result.error,
      });
  }
  return report;
}

function fixJobArtifacts(dryRun) {
  const report = { matched: [], removed: [], failed: [] };
  const dir = trajectoriesRootDir();
  if (!fs.existsSync(dir)) return report;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const safe = resolveSafeTrajectoryDir(entry.name);
    if (!safe.ok || fs.existsSync(path.join(safe.trajDir, 'state.lock'))) continue;
    const snapshot = readTrajectoryStateStrict(safe.trajDir);
    if (!snapshot.ok || !snapshot.state?.pending_artifacts?.length) continue;
    const result = retryArtifactCleanup(safe.trajDir, { dryRun });
    if (!result) continue;
    report.matched.push(...result.matched);
    report.removed.push(...result.removed);
    report.failed.push(...result.failed);
  }
  return report;
}

export function applyDoctorFixes(workspaceRoot = process.cwd(), { dryRun = false } = {}) {
  const root = repoRoot(workspaceRoot);
  const locks = staleStateLocks(root);
  const planFixes = () =>
    invokeNativeStateOp('doctor_fix_plan', {
      home: path.resolve(braidHomeDir()),
      active: path.resolve(root),
      deadPids: locks.map((lock) => lock.owner_pid),
    });
  let plan = planFixes();
  // Order matters: dead locks first (they block empty-trajectory deletion), then the
  // trajectories, then repo-index entries that point at the deleted dirs.
  const staleLocks = fixStaleStateLocks(locks, plan, Boolean(dryRun));
  const jobArtifacts = fixJobArtifacts(Boolean(dryRun));
  if (plan && (staleLocks.removed.length || jobArtifacts.removed.length)) plan = planFixes();
  const emptyTrajectories = fixEmptyTrajectories(root, Boolean(dryRun), plan);
  const deadRepoIndexes = fixDeadRepoIndexes(Boolean(dryRun));
  return {
    ok: true,
    dry_run: Boolean(dryRun),
    workspace: root,
    job_artifacts: jobArtifacts,
    empty_trajectories: emptyTrajectories,
    stale_locks: staleLocks,
    dead_repo_indexes: deadRepoIndexes,
    total_fixable:
      jobArtifacts.matched.length +
      emptyTrajectories.matched.length +
      staleLocks.matched.length +
      deadRepoIndexes.matched_entries,
    total_applied:
      jobArtifacts.removed.length +
      emptyTrajectories.removed.length +
      staleLocks.removed.length +
      deadRepoIndexes.removed_entries,
    manual_guidance: [
      'Managed worktrees (including dirty worktrees) require manual review and removal.',
      'Trajectory config.json and unknown extra files are preserved; review skipped records.',
      'Stale global model overrides require manual config changes; doctor never rewrites them.',
    ],
  };
}

export function planDoctorFixes(workspaceRoot = process.cwd()) {
  return applyDoctorFixes(workspaceRoot, { dryRun: true });
}

export function pruneExpiredJobs(
  workspaceRoot = process.cwd(),
  { olderThan = '30d', dryRun = false } = {}
) {
  const ms = parseRetentionMs(olderThan);
  if (!Number.isFinite(ms) || ms <= 0) {
    return {
      ok: false,
      error: `Invalid --older-than duration "${olderThan}" (e.g. 7d, 30d, 12h).`,
    };
  }
  const root = repoRoot(workspaceRoot);
  const now = Date.now();
  const cutoffMs = now - ms;
  const cutoffIso = new Date(cutoffMs).toISOString();
  let matched = [];
  let protectedCount = 0;

  const evalList = (jobs) => {
    // On apply we already own state.lock. Publish the native selection and its
    // artifact identities together via updateState, without taking a second lock.
    if (jobs?.length) {
      const plan = nativeCleanup('retention_prune', workspaceTrajectoryDir(root), jobs, {
        olderThanMs: ms,
        now,
        dryRun: true,
      });
      if (plan) {
        matched = plan.matched_ids;
        protectedCount = plan.protected_count;
        return;
      }
    }
    const activeFlowIds = collectActiveFlowIds(jobs);
    for (const j of jobs || []) {
      if (isJobProtectedFromPrune(j, activeFlowIds)) {
        protectedCount += 1;
        continue;
      }
      const ts = Date.parse(j.finished_at || j.started_at || '') || 0;
      if (ts > 0 && ts < cutoffMs) matched.push(j.id);
    }
  };

  if (dryRun) {
    evalList(loadState(root).jobs);
    return {
      ok: true,
      dry_run: true,
      workspace: root,
      cutoff_iso: cutoffIso,
      matched_ids: matched,
      deleted_ids: [],
      protected_count: protectedCount,
    };
  }

  let deletedIds = [];
  updateState((state) => {
    evalList(state.jobs);
    const dropSet = new Set(matched);
    if (dropSet.size === 0) return;
    state.jobs = (state.jobs || []).filter((j) => !dropSet.has(j.id));
    deletedIds = [...dropSet];
  }, root);

  return {
    ok: true,
    dry_run: false,
    workspace: root,
    cutoff_iso: cutoffIso,
    matched_ids: deletedIds,
    deleted_ids: deletedIds,
    protected_count: protectedCount,
  };
}

function printPruneEmptyWorkspaces(res, json) {
  if (json) {
    process.stdout.write(JSON.stringify(res, null, 2) + '\n');
    return;
  }
  const verb = res.dry_run ? 'Would remove' : 'Removed';
  const count = res.dry_run ? res.matched.length : res.deleted.length;
  process.stdout.write(
    `${verb} ${count} empty workspace trajectory record(s) (skipped ${res.skipped.length}).\n`
  );
  for (const item of res.skipped) {
    if (item.reason === 'has_config' || item.reason === 'has_extra_files') {
      process.stdout.write(`  skipped ${item.id}: ${item.error}\n`);
    }
  }
}

function runPruneSingleTrajectory(opts) {
  if (typeof opts.trajectory !== 'string' || !opts.trajectory.trim()) {
    die('`braid prune --trajectory <id>` requires a trajectory id.');
  }
  const res = deleteTrajectoryById(opts.trajectory.trim(), {
    activeWorkspace: repoRoot(process.cwd()),
    includeExtras: Boolean(opts.force),
    dryRun: Boolean(opts.dryRun),
  });
  if (!res.ok) die(res.error || 'Prune trajectory failed');
  if (opts.json) {
    process.stdout.write(JSON.stringify(res, null, 2) + '\n');
    return;
  }
  const verb = res.dry_run ? 'Would remove' : 'Removed';
  process.stdout.write(`${verb} workspace trajectory "${res.id}".\n`);
}

export function cmdPrune(opts) {
  if (opts.trajectory !== undefined) {
    runPruneSingleTrajectory(opts);
    return;
  }
  if (opts.emptyWorkspaces) {
    if (!opts.all) {
      die(
        '`braid prune --empty-workspaces` requires `--all` to confirm scanning all trajectories.'
      );
    }
    const res = pruneEmptyTrajectories({
      activeWorkspace: repoRoot(process.cwd()),
      dryRun: Boolean(opts.dryRun),
    });
    printPruneEmptyWorkspaces(res, Boolean(opts.json));
    return;
  }
  const res = pruneExpiredJobs(process.cwd(), {
    olderThan: opts.olderThan || '30d',
    dryRun: Boolean(opts.dryRun),
  });
  if (!res.ok) die(res.error || 'Prune failed');
  if (opts.json) {
    process.stdout.write(JSON.stringify(res, null, 2) + '\n');
    return;
  }
  const verb = res.dry_run ? 'Would prune' : 'Pruned';
  const count = res.dry_run ? res.matched_ids.length : res.deleted_ids.length;
  process.stdout.write(
    `${verb} ${count} job(s) older than ${res.cutoff_iso} ` +
      `(protected ${res.protected_count} active/archived/workflow job(s)).\n`
  );
}
