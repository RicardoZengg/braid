import path from 'node:path';
import {
  boardDigest,
  boardFileStamp,
  computeBoardEtag,
  etagMatches,
  indexMissingProgress,
  readBoardPreferences,
  readBoardSummary,
} from './board-cache.mjs';
import { cancelAndWait } from './commands/cancel-tree.mjs';
import {
  extractSessionRefsFromJobs,
  isJobVisibleToHost,
  resolveHostSessions,
} from './host-sessions.mjs';
import { inspectJob, loadTrajectoryJobs } from './job-store.mjs';
import { invokeNativeReadonlyQuery } from './native-core.mjs';
import { recoveryScope } from './recovery.mjs';
import { createWorkerProbe } from './process-tree.mjs';
import { resolveFamilyTrajectories } from './repo-family.mjs';
import {
  buildSessionTree,
  classifyWorktreePath,
  collectFlowChildIds,
  collectThreadJobIds,
  deriveProjectKey,
  readSessionNotes,
} from './session-tree.mjs';
import {
  buildBoardJobItem,
  buildDetailThreadTurns,
  buildForkedFromMeta,
  buildHandedOffFromMeta,
  collectFamilyJobs,
  collectTrajectoryEntries,
  extractPromptAndEnvelope,
  extractReinjectFields,
  readBoardJobDetail,
  readIncrementalDetail,
  readNativeTelemetry,
  resolveBoardRoot,
  resolveBoardWorkspace,
} from './sidebar-detail.mjs';

export {
  buildDetailThreadTurns,
  buildForkedFromMeta,
  buildHandedOffFromMeta,
  collectFlowChildIds,
  collectThreadJobIds,
  extractPromptAndEnvelope,
  extractReinjectFields,
  readBoardJobDetail,
  readIncrementalDetail,
  resolveBoardWorkspace,
};

function findJobInFamily(workspace, jobId) {
  for (const entry of resolveFamilyTrajectories(workspace)) {
    const job = loadTrajectoryJobs(entry.trajectory_dir).find((j) => j.id === jobId);
    if (job) return { job, entry };
  }
  return null;
}

function compareBoardJobs(a, b) {
  const aRank = a.status === 'running' ? 0 : 1;
  const bRank = b.status === 'running' ? 0 : 1;
  if (aRank !== bRank) return aRank - bRank;
  const aTime = Date.parse(a.started_at || '') || 0;
  const bTime = Date.parse(b.started_at || '') || 0;
  if (bTime !== aTime) return bTime - aTime;
  return String(b.id || '').localeCompare(String(a.id || ''));
}

// Only settled inputs can skip a projection. Running jobs always re-probe their workers.
const boardVersions = new Map();
function snapshotBoardJobs(entries, caller) {
  const settled = entries.filter(({ job }) =>
    ['done', 'attention', 'error', 'canceled', 'crashed'].includes(job.status)
  );
  const files = indexMissingProgress(settled);
  for (const row of settled) {
    const { job, entry } = row;
    try {
      const nativeTelemetry = readNativeTelemetry(job);
      const stamp = boardDigest([
        job,
        entry,
        caller,
        boardFileStamp(job.spec_file, files),
        boardFileStamp(job.progress_file, files),
        boardFileStamp(job.result_file, files),
        boardFileStamp(job.result_file && job.result_file + '.status.json', files),
        nativeTelemetry,
      ]);
      const key = JSON.stringify([entry.trajectory_dir, job.id]);
      row.snapshot = { files, key, stamp, nativeTelemetry, valid: true };
    } catch {
      // An unverifiable file is not a missing file. Use the original retry-aware read path.
    }
  }
}

function settledVersion(entries, scope) {
  if (entries.some(({ snapshot }) => !snapshot)) return null;
  const roots = new Set();
  const stamps = entries.map(({ entry, snapshot }) => {
    if (entry.worktree_name) roots.add(entry.workspace_root);
    return snapshot.stamp;
  });
  return boardDigest([scope, stamps, Array.from(roots, classifyWorktreePath)]);
}

export function listWorkspaceBoard(
  workspaceInput,
  {
    callerSessionId = null,
    currentHost = null,
    jobFilter = null,
    trajectoryDir = null,
    liveTitles = {},
    ifNoneMatch = undefined,
    staleBusyThresholdMs = undefined,
    probe = createWorkerProbe(),
  } = {}
) {
  const workspace = resolveBoardRoot(workspaceInput, trajectoryDir);
  const normalizedCaller =
    typeof callerSessionId === 'string' && callerSessionId.trim() ? callerSessionId.trim() : null;
  const { entries: allFamilyEntries, primaryDir } = trajectoryDir
    ? {
        entries: collectTrajectoryEntries(trajectoryDir, workspace, jobFilter),
        primaryDir: trajectoryDir,
      }
    : collectFamilyJobs(workspace);
  const visible = allFamilyEntries.filter(({ job }) => isJobVisibleToHost(job, currentHost));
  const noteDirs = [];
  const addNoteDir = (dir) => {
    if (dir && !noteDirs.includes(dir)) noteDirs.push(dir);
  };
  addNoteDir(primaryDir);
  for (const item of allFamilyEntries) addNoteDir(item.entry?.trajectory_dir);
  const sessionNotes = {};
  for (const dir of noteDirs) {
    const notes = readSessionNotes(dir);
    for (const [key, note] of Object.entries(notes)) {
      if (!(key in sessionNotes)) sessionNotes[key] = note;
    }
  }
  const prefs = readBoardPreferences(workspace);
  const project = deriveProjectKey(workspace);
  if (!jobFilter) snapshotBoardJobs(visible, normalizedCaller);
  const version =
    ifNoneMatch === undefined || jobFilter
      ? null
      : settledVersion(visible, [
          workspace,
          primaryDir,
          trajectoryDir,
          currentHost,
          normalizedCaller,
          project,
          prefs,
          sessionNotes,
        ]);
  const cached = version && boardVersions.get(version);
  if (cached && etagMatches(ifNoneMatch, cached.etag)) {
    const titles = resolveHostSessions(cached.refs, { liveTitles, currentHost });
    if (boardDigest(titles) === cached.titles) return { not_modified: true, etag: cached.etag };
  }
  const now = new Date().toISOString();
  const native = invokeNativeReadonlyQuery('query.board', {
    workspace,
    now,
    trajectory: primaryDir ? path.basename(primaryDir) : null,
    session_id: normalizedCaller,
    project,
    preferences: prefs,
    entries: visible.map((row) => {
      const { job, entry } = row;
      row.inspection = inspectJob(job, probe);
      const { status, worker_check = null } = row.inspection;
      return { job, trajectory: entry.trajectory_dir, inspection: { status, worker_check } };
    }),
  });
  const grouped = nativeGroups(native.jobs, visible);
  const jobs = grouped.map(({ job, entry, snapshot, counts, inspection }) => {
    const item = readBoardSummary(snapshot, () =>
      buildBoardJobItem(
        job,
        normalizedCaller,
        entry,
        probe,
        staleBusyThresholdMs,
        snapshot,
        inspection
      )
    );
    item.recovery.blocked ||= recoveryScope(job, currentHost, normalizedCaller);
    return { ...item, ...counts };
  });
  // Host titles, live recovery scopes and locale ordering are part of the public ETag.
  jobs.sort(compareBoardJobs);
  const refs = extractSessionRefsFromJobs(jobs);
  const resolved = resolveHostSessions(refs, { liveTitles, currentHost });
  const sessionTree = buildSessionTree(jobs, {
    hostSessionsByKey: resolved.byKey,
    currentSessionId: normalizedCaller,
    currentHost,
    sessionNotes,
  });
  const board = {
    workspace,
    // Pins sessionless workbench mutations to the workspace this list was rendered for.
    trajectory_id: primaryDir ? path.basename(primaryDir) : null,
    project,
    caller_session_id: normalizedCaller,
    ...prefs,
    updated_at: now,
    session_titles: resolved.flat,
    host_sessions: resolved.byKey,
    session_notes: sessionNotes,
    session_tree: sessionTree,
    jobs,
  };
  const etag = computeBoardEtag(board);
  if (version && visible.every(({ snapshot }) => snapshot.valid)) {
    boardVersions.set(version, { etag, refs, titles: boardDigest(resolved) });
    if (boardVersions.size > 32) boardVersions.delete(boardVersions.keys().next().value);
  }
  return { ...board, etag };
}

function nativeGroups(jobs, visible) {
  const rows = new Map(
    visible.map((row) => [JSON.stringify([row.entry.trajectory_dir, row.job.id]), row])
  );
  return jobs.map(
    ({ trajectory_id, id, thread_size, flow_child_count, waiting_approval_count }) => ({
      ...rows.get(JSON.stringify([trajectory_id, id])),
      counts: {
        thread_size,
        flow_child_count,
        ...(waiting_approval_count != null && { waiting_approval_count }),
      },
    })
  );
}

const cancelFail = (id, status, message, extra) => ({
  ok: false,
  job_id: id,
  status,
  message,
  ...extra,
});

export async function cancelBoardJob(
  workspaceInput,
  jobId,
  { waitMs, trajectoryDir = null, ...probeOptions } = {}
) {
  const targetId = typeof jobId === 'string' ? jobId.trim() : '';
  if (!targetId) return cancelFail(null, null, 'Job ID is required.');
  try {
    const workspace = trajectoryDir ? null : resolveBoardWorkspace(workspaceInput);
    const found = workspace ? findJobInFamily(workspace, targetId) : null;
    return await cancelAndWait(targetId, found?.entry.workspace_root || workspace, {
      ...probeOptions,
      ...(waitMs !== undefined ? { waitMs } : {}),
      trajectoryDir,
      expected: probeOptions.expected ?? found?.job,
    });
  } catch (err) {
    return cancelFail(targetId, null, err.message);
  }
}
