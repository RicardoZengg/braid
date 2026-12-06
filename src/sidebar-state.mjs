import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { enabledAgentsMap, loadEffectiveConfig } from './config.mjs';
import {
  cancelFlowDescendants,
  cancelJobTree,
  cancelTrajectoryJobTree,
  hasRunningDescendants,
} from './commands/lifecycle.mjs';
import { stripDeliverableFooter } from './envelope.mjs';
import { diagnosticPacket, readTail } from './job-diagnostics.mjs';
import { buildWorkflowApprovalEvidence } from './flow/approval-evidence.mjs';
import { readFlowTraceSummary } from './flow/trace.mjs';
import { readJobEventTimeline } from './job-events-stream.mjs';
import { extractSessionRefsFromJobs, resolveHostSessions } from './host-sessions.mjs';
import { liveJobStatus, loadState, loadTrajectoryJobs, pidAlive, repoRoot } from './job-store.mjs';
import { excerpt } from './observation.mjs';
import { resolveFamilyTrajectories } from './repo-family.mjs';
import {
  buildFlowChildCountIndex,
  buildSessionTree,
  buildThreadSizeIndex,
  collectFlowChildIds,
  collectThreadJobIds,
  deriveProjectKey,
} from './session-tree.mjs';

export { collectFlowChildIds, collectThreadJobIds };
import { fileExistsRetry, readTextRetry } from './state-lock.mjs';
import { computeVerificationFreshness } from './verify-runner.mjs';
import { DEFAULT_CANCEL_GRACE_MS } from './worker-shared.mjs';

const PROMPT_PREVIEW_BYTES = 260;
const PROMPT_DETAIL_BYTES = 4096;
const PROMPT_DETAIL_FULL_BYTES = 32768;
const LATEST_TEXT_PREVIEW_BYTES = 320;
const RESULT_MAX_BYTES = 16384;
const RESULT_FULL_MAX_BYTES = 262144;
const LOG_TAIL_MAX_BYTES = 4096;
const DETAIL_ACTIVITIES_MAX = 40;
const MAX_SPEC_CACHE_ENTRIES = 500;
const specMetaCache = new Map();

export function resolveBoardWorkspace(workspaceInput) {
  let candidate = typeof workspaceInput === 'string' ? workspaceInput.trim() : '';
  if (candidate.startsWith('file://')) {
    try {
      candidate = fileURLToPath(candidate);
    } catch {
      candidate = decodeURIComponent(candidate.replace(/^file:\/\//i, ''));
    }
  }
  if (!candidate) return repoRoot(process.cwd());
  try {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      candidate = path.dirname(candidate);
    }
  } catch {}
  return repoRoot(candidate);
}

function readJsonSafe(filePath) {
  if (!filePath) return null;
  try {
    return JSON.parse(readTextRetry(filePath));
  } catch {
    return null;
  }
}

function readHeadBounded(filePath, byteLimit, { stripFooter = false } = {}) {
  if (!filePath) return { text: '', truncated: false };
  let fd;
  try {
    fd = fs.openSync(filePath, 'r');
    const size = fs.fstatSync(fd).size;
    if (size === 0) return { text: '', truncated: false };
    const readCap = Math.min(size, byteLimit * 4);
    const buf = Buffer.alloc(readCap);
    fs.readSync(fd, buf, 0, readCap, 0);
    const raw = buf.toString('utf8');
    // Machine footers (workspace delta / verify / flow profile) have dedicated UI panels.
    const text = stripFooter ? stripDeliverableFooter(raw, { keepWarning: true }) : raw;
    const ex = excerpt(text, byteLimit);
    return { text: ex.text, truncated: ex.truncated || size > readCap };
  } catch {
    return { text: '', truncated: false };
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function extractProgressText(progress) {
  const raw = progress?.latest_text;
  if (typeof raw === 'string') return raw;
  if (raw && typeof raw.text === 'string') return raw.text;
  return '';
}

function splitPromptEnvelope(rawPrompt) {
  const raw = String(rawPrompt || '').trim();
  if (!raw) return { clean: '', raw: '', envelope: '', hasEnvelope: false };
  const taskMatch = /\r?\n\r?\n\[Task\]\r?\n/u.exec(raw);
  if (taskMatch && raw.startsWith('[braid delegation context]')) {
    return {
      clean: raw.slice(taskMatch.index + taskMatch[0].length).trim(),
      raw,
      envelope: raw.slice(0, taskMatch.index).trim(),
      hasEnvelope: true,
    };
  }
  const followMatch = /^(\[braid follow-up \|[^\]]*\])\s*/u.exec(raw);
  if (followMatch) {
    return {
      clean: raw.slice(followMatch[0].length).trim(),
      raw,
      envelope: followMatch[1].trim(),
      hasEnvelope: true,
    };
  }
  const mdMatch = /^## Task\r?\n/mu.exec(raw);
  if (mdMatch && mdMatch.index > 0 && mdMatch.index < 600) {
    const preamble = raw.slice(0, mdMatch.index).trim();
    if (preamble) {
      return {
        clean: raw.slice(mdMatch.index + mdMatch[0].length).trim(),
        raw,
        envelope: preamble,
        hasEnvelope: true,
      };
    }
  }
  return { clean: raw, raw, envelope: '', hasEnvelope: false };
}

function extractCleanTaskPrompt(rawPrompt) {
  return splitPromptEnvelope(rawPrompt).clean;
}

function normalizeWhitespacePreview(rawPrompt, byteLimit) {
  const cleaned = extractCleanTaskPrompt(rawPrompt);
  const lines = cleaned
    .split(/\r?\n/u)
    .map((l) => l.trim())
    .filter(Boolean);
  for (const line of lines) {
    if (/^#+\s*(?:context|background|task|goal|summary|背景|任务|目标)\s*$/iu.test(line)) {
      continue;
    }
    const plain = line.replace(/^#+\s*/u, '').trim();
    if (plain.length > 1) return excerpt(plain, byteLimit).text;
  }
  const collapsed = cleaned.replace(/\s+/g, ' ').trim();
  return collapsed ? excerpt(collapsed, byteLimit).text : '';
}

function computeElapsedMs(startedAt, finishedAt, status) {
  const startMs = Date.parse(startedAt || '');
  if (!Number.isFinite(startMs)) return 0;
  const endMs = status === 'running' ? Date.now() : Date.parse(finishedAt || '') || Date.now();
  return Math.max(0, endMs - startMs);
}

function enrichTerminalFields(job, status) {
  const final =
    status !== 'running' && job.result_file ? readJsonSafe(`${job.result_file}.status.json`) : null;
  const pick = (k) => job[k] || final?.[k] || null;
  const rawDelta = Array.isArray(job.workspace_delta)
    ? job.workspace_delta
    : final?.workspace_delta;
  return {
    finishedAt: pick('finished_at'),
    reason: pick('reason'),
    branch: pick('branch'),
    usage: pick('usage'),
    workspaceDelta: Array.isArray(rawDelta) ? rawDelta : [],
  };
}

function readProgressToolCallTotal(progress) {
  const n = Number(progress?.total_tool_calls);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function extractBoardProgressSummary(progress) {
  const touchedFiles = Array.isArray(progress?.touched_files)
    ? progress.touched_files.slice(0, 8).map((f) => excerpt(String(f), 160).text)
    : [];
  const rawLatest = extractProgressText(progress);
  return {
    phase: progress?.phase || null,
    touched_files: touchedFiles,
    recent_activities: Array.isArray(progress?.recent_activities)
      ? progress.recent_activities.slice(-5)
      : [],
    latest_text: rawLatest ? excerpt(rawLatest, LATEST_TEXT_PREVIEW_BYTES).text : '',
    last_event_at: progress?.last_event_at || null,
    total_tool_calls: readProgressToolCallTotal(progress),
  };
}

function readCachedSpecMeta(specFile) {
  if (!specFile) return null;
  if (specMetaCache.has(specFile)) return specMetaCache.get(specFile);
  const spec = readJsonSafe(specFile);
  if (!spec) return null;
  const meta = {
    caller_host: spec.caller_host || null,
    caller_session_id: spec.caller_session_id || null,
    caller_session_title: spec.caller_session_title || null,
    root_caller: spec.root_caller || null,
    prompt_preview: normalizeWhitespacePreview(spec.prompt || '', PROMPT_PREVIEW_BYTES),
  };
  if (specMetaCache.size >= MAX_SPEC_CACHE_ENTRIES) specMetaCache.clear();
  specMetaCache.set(specFile, meta);
  return meta;
}

function findJobInFamily(workspace, jobId) {
  for (const entry of resolveFamilyTrajectories(workspace)) {
    const job = loadTrajectoryJobs(entry.trajectory_dir).find((j) => j.id === jobId);
    if (job) return { job, entry };
  }
  return null;
}

function extractCallerSummary(job, specMeta, normalizedCallerSessionId) {
  const callerHost = job.caller_host || specMeta?.caller_host || null;
  const callerSession = job.caller_session_id || specMeta?.caller_session_id || null;
  const callerTitle = job.caller_session_title || specMeta?.caller_session_title || null;
  const rootCaller = job.root_caller || specMeta?.root_caller || null;
  const rootSid = rootCaller?.session_id || callerSession;
  return {
    caller_host: callerHost,
    caller_session_id: callerSession,
    caller_session_title: callerTitle,
    ...(rootCaller ? { root_caller: rootCaller } : {}),
    caller_match: Boolean(
      normalizedCallerSessionId &&
      (callerSession === normalizedCallerSessionId || rootSid === normalizedCallerSessionId)
    ),
  };
}

const FLOW_SUMMARY_KEYS = ['flow_id', 'parent_job_id', 'flow_stage', 'flow_role'];

function extractFlowSummary(job, familyEntry) {
  const out = {
    workspace_root: familyEntry?.workspace_root || job.cwd || null,
    worktree_name: familyEntry && !familyEntry.is_primary ? familyEntry.worktree_name : null,
  };
  for (const key of FLOW_SUMMARY_KEYS) if (job[key]) out[key] = job[key];
  return out;
}

function extractJobLineageFields(job) {
  return {
    conversation_id: job.conversation_id || null,
    thread_id: job.thread_id || null,
    continued_from: job.continued_from || null,
    restarted_from: job.restarted_from || null,
    handed_off_from: job.handed_off_from || null,
    ...(job.verification ? { verification: job.verification } : {}),
    archived_at: job.archived_at || null,
    workflow_phase: job.workflow?.phase || null,
    ...(job.workflow ? { workflow: job.workflow } : {}),
  };
}

function buildBoardJobItem(job, normalizedCallerSessionId, familyEntry = null) {
  const status = liveJobStatus(job);
  const specMeta = readCachedSpecMeta(job.spec_file);
  const progress = readJsonSafe(job.progress_file);
  const { finishedAt, reason, branch, usage, workspaceDelta } = enrichTerminalFields(job, status);
  return {
    id: job.id,
    target: job.target,
    status,
    model: job.model || null,
    effort: job.effort || null,
    readonly: Boolean(job.readonly),
    permissions: job.permissions || 'unrestricted',
    branch,
    usage,
    total_cost_usd:
      typeof job.native?.total_cost_usd === 'number' ? job.native.total_cost_usd : null,
    worktree_path: job.worktree_path || null,
    worktree_branch: job.worktree_branch || null,
    workspace_delta_count: workspaceDelta.length,
    started_at: job.started_at || null,
    finished_at: finishedAt,
    elapsed_ms: computeElapsedMs(job.started_at, finishedAt, status),
    ...extractCallerSummary(job, specMeta, normalizedCallerSessionId),
    ...extractFlowSummary(job, familyEntry),
    prompt_preview: specMeta?.prompt_preview || '',
    ...extractBoardProgressSummary(progress),
    ...extractJobLineageFields(job),
    reason,
    has_result: fileExistsRetry(job.result_file),
  };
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

function collectFamilyJobs(workspace) {
  const seen = new Set();
  const entries = [];
  let primaryDir = null;
  for (const entry of resolveFamilyTrajectories(workspace)) {
    if (entry.is_primary && !primaryDir) primaryDir = entry.trajectory_dir;
    for (const job of loadTrajectoryJobs(entry.trajectory_dir)) {
      if (!job?.id || seen.has(job.id)) continue;
      seen.add(job.id);
      entries.push({ job, entry });
    }
  }
  // A primary dir without state.json (worktree-only or brand-new repo) must never be pinned.
  const dirs = [primaryDir, ...entries.map((item) => item.entry.trajectory_dir)];
  primaryDir = dirs.find((dir) => dir && fs.existsSync(path.join(dir, 'state.json'))) || null;
  return { entries, primaryDir };
}

function readWorkspaceEnabledAgents(workspace) {
  try {
    return enabledAgentsMap(loadEffectiveConfig({ workspaceRoot: workspace }).config);
  } catch {
    return enabledAgentsMap(null);
  }
}

function collectTrajectoryEntries(trajectoryDir, workspace) {
  return loadTrajectoryJobs(trajectoryDir)
    .filter((job) => job?.id)
    .map((job) => ({
      job,
      entry: {
        workspace_root: job.cwd || workspace || trajectoryDir,
        trajectory_dir: trajectoryDir,
        is_primary: true,
        worktree_name: null,
      },
    }));
}

// Legacy trajectories may have no workspace_root: never fall back to the daemon's cwd.
function resolveBoardRoot(workspaceInput, trajectoryDir) {
  const explicit = String(workspaceInput || '').trim();
  if (!trajectoryDir || explicit) return resolveBoardWorkspace(workspaceInput);
  return loadTrajectoryJobs(trajectoryDir).find((job) => job?.cwd)?.cwd || '';
}

export function listWorkspaceBoard(
  workspaceInput,
  { callerSessionId = null, currentHost = null, trajectoryDir = null, liveTitles = {} } = {}
) {
  const workspace = resolveBoardRoot(workspaceInput, trajectoryDir);
  const normalizedCaller =
    typeof callerSessionId === 'string' && callerSessionId.trim() ? callerSessionId.trim() : null;
  const { entries: familyEntries, primaryDir } = trajectoryDir
    ? { entries: collectTrajectoryEntries(trajectoryDir, workspace), primaryDir: trajectoryDir }
    : collectFamilyJobs(workspace);
  const rawJobs = familyEntries.map((item) => item.job);
  const threadSizes = buildThreadSizeIndex(rawJobs);
  const flowCounts = buildFlowChildCountIndex(rawJobs);
  const jobs = familyEntries.map(({ job, entry }) => {
    const item = buildBoardJobItem(job, normalizedCaller, entry);
    return {
      ...item,
      thread_size: threadSizes.get(job.id) || 1,
      flow_child_count: job.target === 'flow' ? flowCounts.get(job.id) || 0 : 0,
    };
  });
  jobs.sort(compareBoardJobs);
  const resolved = resolveHostSessions(extractSessionRefsFromJobs(jobs), {
    liveTitles,
    currentHost,
  });
  const sessionTree = buildSessionTree(jobs, {
    hostSessionsByKey: resolved.byKey,
    currentSessionId: normalizedCaller,
    currentHost,
  });
  return {
    workspace,
    // Pins sessionless workbench mutations to the workspace this list was rendered for.
    trajectory_id: primaryDir ? path.basename(primaryDir) : null,
    project: deriveProjectKey(workspace),
    caller_session_id: normalizedCaller,
    enabled_agents: readWorkspaceEnabledAgents(workspace),
    updated_at: new Date().toISOString(),
    session_titles: resolved.flat,
    host_sessions: resolved.byKey,
    session_tree: sessionTree,
    jobs,
  };
}

function sanitizeProgressDetail(progress) {
  if (!progress || typeof progress !== 'object') return null;
  const latest = extractProgressText(progress);
  const allActs = Array.isArray(progress.recent_activities) ? progress.recent_activities : [];
  return {
    phase: progress.phase || null,
    last_event_at: progress.last_event_at || null,
    touched_files: Array.isArray(progress.touched_files)
      ? progress.touched_files.slice(0, 25).map((f) => excerpt(String(f), 200).text)
      : [],
    recent_activities: allActs.slice(-5),
    activities: allActs.slice(-DETAIL_ACTIVITIES_MAX),
    latest_text: latest ? excerpt(latest, 2048, true).text : '',
    warnings: Array.isArray(progress.warnings) ? progress.warnings.slice(0, 5) : [],
  };
}

function extractPromptAndEnvelope(spec, full) {
  const split = splitPromptEnvelope(spec?.prompt || '');
  const runtimeEnv = typeof spec?.envelope === 'string' ? spec.envelope.trim() : '';
  const envParts = [];
  if (runtimeEnv) envParts.push(runtimeEnv);
  if (split.hasEnvelope && split.envelope && split.envelope !== runtimeEnv) {
    envParts.push(split.envelope);
  }
  const combinedEnv = envParts.join('\n\n');
  const promptCap = full ? PROMPT_DETAIL_FULL_BYTES : PROMPT_DETAIL_BYTES;
  const envelopeCap = full ? 16384 : 4096;
  return {
    combinedEnv,
    promptEx: excerpt(split.clean, promptCap),
    envelopeEx: combinedEnv ? excerpt(combinedEnv, envelopeCap) : { text: '' },
  };
}

function buildDetailThreadTurns(familyEntries, threadIds) {
  const byId = new Map(familyEntries.map((f) => [f.job.id, f.job]));
  return threadIds
    .map((id) => familyEntries.find((f) => f.job.id === id))
    .filter(Boolean)
    .map(({ job: tj, entry: te }) => {
      const t = buildBoardJobItem(tj, null, te);
      const src = t.handed_off_from ? byId.get(t.handed_off_from) : null;
      return {
        id: t.id,
        status: t.status,
        target: t.target,
        model: t.model,
        effort: t.effort,
        started_at: t.started_at,
        finished_at: t.finished_at,
        elapsed_ms: t.elapsed_ms,
        prompt_preview: t.prompt_preview,
        continued_from: t.continued_from,
        restarted_from: t.restarted_from,
        handed_off_from: t.handed_off_from,
        handed_off_from_target: src?.target || null,
        has_result: t.has_result,
      };
    })
    .sort((a, b) => String(a.started_at || '').localeCompare(String(b.started_at || '')));
}

function buildHandedOffFromMeta(rawJob, allRawJobs) {
  if (!rawJob?.handed_off_from) return null;
  const src = allRawJobs.find((j) => j.id === rawJob.handed_off_from) || null;
  return {
    id: rawJob.handed_off_from,
    target: src?.target || null,
    model: src?.model || null,
    status: src ? liveJobStatus(src) : null,
  };
}

export function readBoardJobDetail(
  workspaceInput,
  jobId,
  { full = false, trajectoryDir = null } = {}
) {
  const workspace = resolveBoardRoot(workspaceInput, trajectoryDir);
  const targetId = typeof jobId === 'string' ? jobId.trim() : '';
  if (!targetId) return { ok: false, workspace, job_id: null, error: 'Job ID is required.' };
  const { entries: familyEntries } = trajectoryDir
    ? { entries: collectTrajectoryEntries(trajectoryDir, workspace) }
    : collectFamilyJobs(workspace);
  const found = familyEntries.find((item) => item.job.id === targetId);
  if (!found) {
    return {
      ok: false,
      workspace,
      job_id: targetId,
      error: `No job "${targetId}" recorded in this workspace.`,
    };
  }
  const { job: rawJob, entry } = found;
  const allRawJobs = familyEntries.map((f) => f.job);
  const item = buildBoardJobItem(rawJob, null, entry);
  const spec = readJsonSafe(rawJob.spec_file);
  const progress = sanitizeProgressDetail(readJsonSafe(rawJob.progress_file));
  const { combinedEnv, promptEx, envelopeEx } = extractPromptAndEnvelope(spec, full);
  const resultEx = readHeadBounded(
    rawJob.result_file,
    full ? RESULT_FULL_MAX_BYTES : RESULT_MAX_BYTES,
    { stripFooter: true }
  );
  const { workspaceDelta } = enrichTerminalFields(rawJob, item.status);
  if (!item.branch && combinedEnv) {
    const bm = /^branch:\s*(.+)$/mu.exec(combinedEnv);
    if (bm && bm[1]) item.branch = bm[1].trim();
  }
  const enrichedRaw = { ...rawJob, finished_at: item.finished_at, reason: item.reason };
  const threadIds = collectThreadJobIds(allRawJobs, rawJob);
  const handedOffFromMeta = buildHandedOffFromMeta(rawJob, allRawJobs);
  // One workspace snapshot per detail build: every freshness probe reuses it.
  const freshnessMemo = new Map();
  const approvalEvidence = buildWorkflowApprovalEvidence(
    rawJob,
    familyEntries,
    workspace,
    freshnessMemo
  );
  const verifyExtra = rawJob.verification
    ? {
        verification: rawJob.verification,
        verification_freshness: computeVerificationFreshness(
          rawJob.verification,
          rawJob.cwd || workspace,
          freshnessMemo
        ),
      }
    : {};
  return {
    ok: true,
    workspace,
    job_id: item.id,
    full: Boolean(full),
    job: item,
    prompt: promptEx.text,
    prompt_truncated: promptEx.truncated,
    has_envelope: Boolean(combinedEnv),
    envelope: envelopeEx.text,
    workspace_delta: workspaceDelta.slice(0, 50),
    thread_job_ids: threadIds,
    thread_turns: buildDetailThreadTurns(familyEntries, threadIds),
    flow_child_ids: rawJob.target === 'flow' ? collectFlowChildIds(allRawJobs, rawJob) : [],
    flow_trace: readFlowTraceSummary(rawJob),
    ...(handedOffFromMeta ? { handed_off_from_meta: handedOffFromMeta } : {}),
    ...(rawJob.workflow ? { workflow: rawJob.workflow } : {}),
    ...(approvalEvidence ? { workflow_approval_evidence: approvalEvidence } : {}),
    ...verifyExtra,
    diagnostics: diagnosticPacket(enrichedRaw),
    progress,
    timeline: readJobEventTimeline(rawJob.events_file),
    result_text: resultEx.text,
    result_truncated: resultEx.truncated,
    log_tail: readTail(rawJob.log_file, LOG_TAIL_MAX_BYTES),
  };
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
