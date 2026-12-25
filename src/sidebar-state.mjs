import path from 'node:path';
import { computeBoardEtag, guardStaleBusy, readBoardPreferences } from './board-cache.mjs';
import {
  cancelFlowDescendants,
  cancelJobTree,
  cancelTrajectoryJobTree,
  hasRunningDescendants,
} from './commands/lifecycle.mjs';
import { waitingStageKeys } from './flow/staged.mjs';
import {
  extractSessionRefsFromJobs,
  isJobVisibleToHost,
  resolveHostSessions,
} from './host-sessions.mjs';
import {
  liveJobStatus,
  loadState,
  loadTrajectoryJobs,
  maybePruneExpiredJobs,
  pidAlive,
} from './job-store.mjs';
import { resolveFamilyTrajectories } from './repo-family.mjs';
import {
  buildSessionTree,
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
  resolveBoardRoot,
  resolveBoardWorkspace,
} from './sidebar-detail.mjs';
import { DEFAULT_CANCEL_GRACE_MS } from './worker-shared.mjs';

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

export function listWorkspaceBoard(
  workspaceInput,
  {
    callerSessionId = null,
    currentHost = null,
    jobFilter = null,
    trajectoryDir = null,
    liveTitles = {},
    staleBusyThresholdMs = undefined,
  } = {}
) {
  const workspace = resolveBoardRoot(workspaceInput, trajectoryDir);
  // Opening the board is the only trigger when a workspace went quiet: sweep expired jobs here.
  if (!trajectoryDir && workspace) maybePruneExpiredJobs(workspace);
  const normalizedCaller =
    typeof callerSessionId === 'string' && callerSessionId.trim() ? callerSessionId.trim() : null;
  const { entries: allFamilyEntries, primaryDir } = trajectoryDir
    ? {
        entries: collectTrajectoryEntries(trajectoryDir, workspace, jobFilter),
        primaryDir: trajectoryDir,
      }
    : collectFamilyJobs(workspace);
  const visible = allFamilyEntries.filter(({ job }) => isJobVisibleToHost(job, currentHost));
  const rawJobs = visible.map(({ job }) => job);
  const flowCounts = new Map();
  const groupedChildren = new Set();
  for (const job of rawJobs) {
    if (job.target !== 'flow' || !job.workflow) continue;
    const waiting = waitingStageKeys(job.workflow);
    const children = collectFlowChildIds(rawJobs, job);
    const status = liveJobStatus(job);
    const actionable =
      waiting.length > 0 ||
      job.workflow.phase === 'canceled' ||
      ['running', 'attention', 'error'].includes(status);
    if (!actionable && children.length === 0) continue;
    flowCounts.set(job.id, {
      flow_child_count: children.length,
      waiting_approval_count: waiting.length,
    });
    for (const id of children) groupedChildren.add(id);
  }
  const familyEntries = visible.filter(({ job }) =>
    job.target === 'flow' ? flowCounts.has(job.id) : !groupedChildren.has(job.id)
  );
  const threadSizes = buildThreadSizeIndex(familyEntries.map(({ job }) => job));
  const jobs = familyEntries.map(({ job, entry }) => {
    const item = buildBoardJobItem(job, normalizedCaller, entry);
    guardStaleBusy(item, job, { thresholdMs: staleBusyThresholdMs });
    return {
      ...item,
      // Family rows (sibling worktree or nested repo) stay operable from the parent board.
      trajectory_id: entry?.trajectory_dir ? path.basename(entry.trajectory_dir) : null,
      thread_size: threadSizes.get(job.id) || 1,
      ...(flowCounts.get(job.id) || { flow_child_count: 0 }),
    };
  });
  jobs.sort(compareBoardJobs);
  const resolved = resolveHostSessions(extractSessionRefsFromJobs(jobs), {
    liveTitles,
    currentHost,
  });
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
    project: deriveProjectKey(workspace),
    caller_session_id: normalizedCaller,
    ...readBoardPreferences(workspace),
    updated_at: new Date().toISOString(),
    session_titles: resolved.flat,
    host_sessions: resolved.byKey,
    session_notes: sessionNotes,
    session_tree: sessionTree,
    jobs,
  };
  return { ...board, etag: computeBoardEtag(board) };
}

const cancelFail = (id, status, message, extra) => ({
  ok: false,
  job_id: id,
  status,
  message,
  ...extra,
});

async function awaitJobTermination(workspace, targetId, waitMs) {
  const deadline = Date.now() + Math.max(0, waitMs);
  let lastDescError = null;
  while (Date.now() < deadline) {
    const { failed } = cancelFlowDescendants(targetId, workspace);
    if (failed.length) lastDescError = failed.map((e) => `${e.id}: ${e.error}`).join('; ');
    const current = (loadState(workspace).jobs || []).find((j) => j.id === targetId);
    const status = current ? liveJobStatus(current) : 'canceled';
    const settled =
      status !== 'running' &&
      !pidAlive(current?.pid) &&
      !hasRunningDescendants(targetId, workspace);
    if (settled) {
      const msg =
        status === 'canceled' ? `Canceled job ${targetId}.` : `Job ${targetId} is ${status}.`;
      return { ok: true, job_id: targetId, status, message: msg };
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  if (lastDescError) {
    return cancelFail(targetId, 'running', `Failed to cancel descendant job(s): ${lastDescError}`);
  }
  const hasDesc = hasRunningDescendants(targetId, workspace);
  const tail = hasDesc ? 'descendant job(s) are still running.' : 'worker has not exited yet.';
  return cancelFail(
    targetId,
    'running',
    `Cancellation requested for job ${targetId}, but ${tail}`,
    {
      cancel_requested: true,
    }
  );
}

function tryCancelJobTree(targetId, targetWorkspace) {
  try {
    return cancelJobTree(targetId, targetWorkspace);
  } catch (err) {
    return { ok: false, status: null, error: err?.message || 'Failed to request cancellation.' };
  }
}

export async function cancelBoardJob(
  workspaceInput,
  jobId,
  { waitMs = DEFAULT_CANCEL_GRACE_MS, trajectoryDir = null } = {}
) {
  const targetId = typeof jobId === 'string' ? jobId.trim() : '';
  if (!targetId) return cancelFail(null, null, 'Job ID is required.');
  if (trajectoryDir) return cancelTrajectoryJobTree(trajectoryDir, targetId, { waitMs });
  const workspace = resolveBoardWorkspace(workspaceInput);
  const targetWorkspace = findJobInFamily(workspace, targetId)?.entry?.workspace_root || workspace;
  const req = tryCancelJobTree(targetId, targetWorkspace);
  if (!req.ok) return cancelFail(targetId, req.status || null, req.error || 'Unable to cancel.');
  const hasDesc =
    Boolean(req.descendants?.length) || hasRunningDescendants(targetId, targetWorkspace);
  if (!req.changed && !hasDesc) {
    const message = `Job ${targetId} is not running (status: ${req.status}).`;
    return { ok: true, job_id: targetId, status: req.status, message };
  }
  return awaitJobTermination(targetWorkspace, targetId, waitMs);
}
