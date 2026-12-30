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
import { waitingStageKeys } from './flow/staged.mjs';
import {
  extractSessionRefsFromJobs,
  isJobVisibleToHost,
  resolveHostSessions,
} from './host-sessions.mjs';
import { liveJobStatus, loadTrajectoryJobs } from './job-store.mjs';
import { recoveryScope } from './recovery.mjs';
import { createWorkerProbe } from './process-tree.mjs';
import { resolveFamilyTrajectories } from './repo-family.mjs';
import {
  buildSessionTree,
  classifyWorktreePath,
  buildThreadSizeIndex,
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
  const rawJobs = visible.map(({ job }) => job);
  const byId = new Map();
  for (const job of rawJobs) byId.set(job.id, byId.has(job.id) ? null : job);
  const flowCounts = new Map();
  const groupedChildren = new Set();
  for (const job of rawJobs) {
    if (job.target !== 'flow' || !job.workflow) continue;
    const waiting = waitingStageKeys(job.workflow);
    const children = byId.get(job.id)
      ? collectFlowChildIds(rawJobs, job).filter((id) => byId.get(id))
      : [];
    const status = liveJobStatus(job, probe);
    const actionable =
      waiting.length > 0 ||
      job.verification ||
      job.report_reinject ||
      job.callback_receipts?.length ||
      job.workflow.phase === 'canceled' ||
      ['running', 'attention', 'error', 'crashed', 'canceled'].includes(status);
    if (!actionable && children.length === 0) continue;
    flowCounts.set(job, {
      flow_child_count: children.length,
      waiting_approval_count: waiting.length,
    });
    for (const id of children) groupedChildren.add(id);
  }
  const familyEntries = visible.filter(({ job }) =>
    job.target === 'flow' ? flowCounts.has(job) : !groupedChildren.has(job.id)
  );
  const turns = new Map();
  for (const { job, entry } of familyEntries) {
    if (!turns.has(entry.trajectory_dir)) turns.set(entry.trajectory_dir, []);
    turns.get(entry.trajectory_dir).push(job);
  }
  const threadSizes = new Map();
  for (const [dir, jobs] of turns) threadSizes.set(dir, buildThreadSizeIndex(jobs));
  const jobs = familyEntries.map(({ job, entry, snapshot }) => {
    const item = readBoardSummary(snapshot, () =>
      buildBoardJobItem(job, normalizedCaller, entry, probe, staleBusyThresholdMs, snapshot)
    );
    item.recovery.blocked ||= recoveryScope(job, currentHost, normalizedCaller);
    return {
      ...item,
      // Family rows (sibling worktree or nested repo) stay operable from the parent board.
      thread_size: threadSizes.get(entry.trajectory_dir).get(job.id) || 1,
      ...(flowCounts.get(job) || { flow_child_count: 0 }),
    };
  });
  jobs.sort(compareBoardJobs);
  const refs = extractSessionRefsFromJobs(jobs);
  const resolved = resolveHostSessions(refs, {
    liveTitles,
    currentHost,
  });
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
    updated_at: new Date().toISOString(),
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
