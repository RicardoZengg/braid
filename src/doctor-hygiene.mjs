import fs from 'node:fs';
import path from 'node:path';
import { die, durationToMs } from './cli-args.mjs';
import {
  collectActiveFlowIds,
  isJobProtectedFromPrune,
  liveJobStatus,
  loadState,
  pidAlive,
  repoRoot,
  unlinkJobArtifacts,
  updateState,
  workspaceStateDir,
} from './job-store.mjs';
import { deleteTrajectoryById, pruneEmptyTrajectories } from './trajectory-manage.mjs';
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
    const entries = fs.readdirSync(lockDir);
    const match = entries.length === 1 ? /^owner-(\d+)-/u.exec(entries[0]) : null;
    const ownerPid = match ? Number(match[1]) : null;
    const stale = ownerPid !== null && ownerPid > 1 && !pidAlive(ownerPid);
    return { present: true, stale, owner_pid: ownerPid };
  } catch {
    return { present: true, stale: false, owner_pid: null };
  }
}

export function inspectLocalHygiene(workspaceRoot = process.cwd()) {
  const root = repoRoot(workspaceRoot);
  const stateDir = workspaceStateDir(root);
  const state = loadState(root);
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
    jobs: { total: jobs.length, running, crashed, archived },
    state_lock: lock,
    managed_worktrees: wtSummary,
  };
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
  const cutoffMs = Date.now() - ms;
  const cutoffIso = new Date(cutoffMs).toISOString();
  const matched = [];
  let protectedCount = 0;

  const evalList = (jobs) => {
    matched.length = 0;
    protectedCount = 0;
    const activeFlowIds = collectActiveFlowIds(jobs);
    for (const j of jobs || []) {
      if (isJobProtectedFromPrune(j, activeFlowIds)) {
        protectedCount += 1;
        continue;
      }
      const ts = Date.parse(j.finished_at || j.started_at || '') || 0;
      if (ts > 0 && ts < cutoffMs) matched.push(j);
    }
  };

  if (dryRun) {
    evalList(loadState(root).jobs);
    return {
      ok: true,
      dry_run: true,
      workspace: root,
      cutoff_iso: cutoffIso,
      matched_ids: matched.map((j) => j.id),
      deleted_ids: [],
      protected_count: protectedCount,
    };
  }

  let deletedIds = [];
  updateState((state) => {
    evalList(state.jobs);
    const dropSet = new Set(matched.map((j) => j.id));
    if (dropSet.size === 0) return;
    for (const j of matched) {
      unlinkJobArtifacts(j);
      if (state.sessions) delete state.sessions[j.id];
    }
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
