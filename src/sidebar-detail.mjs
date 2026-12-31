import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildIncrementalJobDetail,
  guardStaleBusy,
  compactReportReinject,
  normalizeWhitespacePreview,
  pickLiveStateFields,
  readJsonCached,
  readResultSummaryCached,
  resolveBoardLiveState,
  sanitizeProgressDetail,
  splitPromptEnvelope,
  stripMarkdownPreview,
  summarizeBoardProgress,
  summarizeCallbackReceipts,
} from './board-cache.mjs';
import { braidHomeDir, isSameDirPath, workspaceTrajectoryDir } from './config.mjs';
import { invokeNativeReadonlyQuery, resolveCoreBackend } from './native-core.mjs';
import {
  applyJobUsageTelemetry,
  describeUsageTelemetry,
  summarizeThreadUsage,
} from './context-window.mjs';
import { currentReport, recoveryEvidence, recoveryScope, recoverySummary } from './recovery.mjs';
import { steerCapability, steerExecutionId } from './steer.mjs';
import { DRIVERS } from './drivers/index.mjs';
import { stripDeliverableFooter } from './envelope.mjs';
import { buildWorkflowApprovalEvidence } from './flow/approval-evidence.mjs';
import { readFlowTraceSummary } from './flow/trace.mjs';
import { diagnosticPacket, readTail } from './job-diagnostics.mjs';
import { readJobEventTimeline } from './job-events-stream.mjs';
import { createWorkerProbe } from './process-tree.mjs';
import {
  currentExecution,
  currentCallbacks,
  hasCurrentResult,
  inspectJob,
  jobMonitor,
  liveJobStatus,
  loadTrajectoryJobs,
  repoRoot,
} from './job-store.mjs';
import { excerpt } from './observation.mjs';
import { resolveFamilyTrajectories } from './repo-family.mjs';
import { collectFlowChildIds, collectThreadJobIds } from './session-tree.mjs';
import { computeVerificationFreshness } from './verify-runner.mjs';

const PROMPT_PREVIEW_BYTES = 260;
const PROMPT_DETAIL_BYTES = 4096;
const PROMPT_DETAIL_FULL_BYTES = 32768;
const RESULT_MAX_BYTES = 16384;
const RESULT_FULL_MAX_BYTES = 262144;
const LOG_TAIL_MAX_BYTES = 4096;
const FLOW_SUMMARY_KEYS = ['flow_id', 'parent_job_id', 'flow_stage', 'flow_role'];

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

// Legacy trajectories may have no workspace_root: never fall back to the daemon's cwd.
export function resolveBoardRoot(workspaceInput, trajectoryDir) {
  const explicit = String(workspaceInput || '').trim();
  if (!trajectoryDir || explicit) return resolveBoardWorkspace(workspaceInput);
  return loadTrajectoryJobs(trajectoryDir).find((job) => job?.cwd)?.cwd || '';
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

function computeElapsedMs(startedAt, finishedAt, status) {
  const startMs = Date.parse(startedAt || '');
  if (!Number.isFinite(startMs)) return 0;
  const endMs = status === 'running' ? Date.now() : Date.parse(finishedAt || '') || Date.now();
  return Math.max(0, endMs - startMs);
}

function enrichTerminalFields(job, status, snapshot) {
  const final =
    status !== 'running' && job.result_file
      ? currentExecution(job, readJsonCached(`${job.result_file}.status.json`, snapshot))
      : null;
  const pick = (k) => job[k] || final?.[k] || null;
  const rawDelta = Array.isArray(job.workspace_delta)
    ? job.workspace_delta
    : final?.workspace_delta;
  return {
    finishedAt: pick('finished_at'),
    reason: pick('reason'),
    branch: pick('branch'),
    usage: pick('usage'),
    verification: currentExecution(job, job.verification) || final?.verification || null,
    workspaceDelta: Array.isArray(rawDelta) ? rawDelta : [],
  };
}

export function readNativeTelemetry(job) {
  return DRIVERS[job?.target]?.readNativeTelemetry?.(job) ?? null;
}

function readCachedSpecMeta(specFile, snapshot) {
  if (!specFile) return null;
  const spec = readJsonCached(specFile, snapshot);
  if (!spec) return null;
  return {
    caller_host: spec.caller_host || null,
    caller_session_id: spec.caller_session_id || null,
    caller_session_title: spec.caller_session_title || null,
    root_caller: spec.root_caller || null,
    prompt_preview: normalizeWhitespacePreview(spec.prompt || '', PROMPT_PREVIEW_BYTES),
  };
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
    forked_from: job.forked_from || null,
    worktree_base_commit: job.worktree_base_commit || null,

    archived_at: job.archived_at || null,
    workflow_phase: job.workflow?.phase || null,
    ...(job.workflow ? { workflow: job.workflow } : {}),
  };
}

export function buildBoardJobItem(
  job,
  normalizedCallerSessionId,
  familyEntry = null,
  probe,
  thresholdMs,
  snapshot,
  inspection
) {
  const record = job;
  job = { ...job, ...(inspection ?? inspectJob(job, probe)), report_reinject: currentReport(job) };
  const { status } = job;
  const specMeta = readCachedSpecMeta(job.spec_file, snapshot);
  const progress = currentExecution(job, readJsonCached(job.progress_file, snapshot));
  const progressSummary = summarizeBoardProgress(progress);
  const hasResult = hasCurrentResult(job);
  // Settled cards show the lead of the finished result; running cards keep the live tail.
  const latestText =
    status === 'running'
      ? progressSummary.latest_text
      : (hasResult && readResultSummaryCached(job.result_file, undefined, snapshot)) ||
        stripMarkdownPreview(progressSummary.latest_text);
  const { finishedAt, reason, branch, usage, workspaceDelta, verification } = enrichTerminalFields(
    job,
    status,
    snapshot
  );
  const nativeTelemetry = snapshot ? snapshot.nativeTelemetry : readNativeTelemetry(job);
  const effectiveUsage = usage || progress?.usage || nativeTelemetry?.usage || null;
  const item = {
    id: job.id,
    trajectory_id: familyEntry?.trajectory_dir ? path.basename(familyEntry.trajectory_dir) : null,
    ...(verification ? { verification } : {}),
    execution_id: steerExecutionId(job),
    ...(status === 'running' ? { steer_capability: steerCapability(job) } : {}),
    target: job.target,
    status,
    ...jobMonitor(job),
    worker_state: job.worker_check?.state,
    worker_reason: job.worker_check?.reason,
    execution_started_at: job.execution_started_at,
    model: job.model || null,
    effort: job.effort || null,
    readonly: Boolean(job.readonly),
    permissions: job.permissions || 'unrestricted',
    branch,
    total_cost_usd:
      typeof job.native?.total_cost_usd === 'number' ? job.native.total_cost_usd : null,
    worktree_path: job.worktree_path || null,
    worktree_branch: job.worktree_branch || null,
    worktree_status: job.worktree_status ?? null,
    needs_cleanup: typeof job.needs_cleanup === 'boolean' ? job.needs_cleanup : null,
    workspace_delta_count: workspaceDelta.length,
    started_at: job.started_at || null,
    finished_at: finishedAt,
    elapsed_ms: computeElapsedMs(job.started_at, finishedAt, status),
    ...extractCallerSummary(job, specMeta, normalizedCallerSessionId),
    ...extractFlowSummary(job, familyEntry),
    prompt_preview: specMeta?.prompt_preview || '',
    ...progressSummary,
    latest_text: latestText,
    // Both must follow the progress spread: a settled job unlinks progress.json, and its
    // terminal usage/live state would otherwise be clobbered by `null` / `'initializing'`.
    ...describeUsageTelemetry({
      target: job.target,
      model: job.model,
      usage: effectiveUsage,
      nativeCostUsd: job.native?.total_cost_usd,
      nativeTelemetry,
    }),
    live_state: resolveBoardLiveState(job, status, progress),
    ...extractJobLineageFields(job),
    reason,
    has_result: hasResult,
    failure_certainty: job.failure_certainty || null,
    report_reinject: compactReportReinject(job.report_reinject),
    callback_receipts: summarizeCallbackReceipts(currentCallbacks(job)),
  };
  guardStaleBusy(item, record, { thresholdMs });
  item.recovery = recoverySummary(record, item);
  return item;
}

export function collectFamilyJobs(workspace) {
  const seen = new Set();
  const entries = [];
  let primaryDir = null;
  const native =
    resolveCoreBackend() !== 'js' &&
    fs.existsSync(workspace) &&
    !process.env.GIT_DIR &&
    !process.env.GIT_WORK_TREE
      ? invokeNativeReadonlyQuery('query.trajectories', { home: braidHomeDir(), root: workspace })
      : null;
  for (const entry of native?.trajectories ?? resolveFamilyTrajectories(workspace)) {
    if (entry.is_primary && !primaryDir) primaryDir = entry.trajectory_dir;
    for (const job of loadTrajectoryJobs(entry.trajectory_dir, { strict: true })) {
      const key = JSON.stringify([entry.trajectory_dir, job?.id]);
      if (!job?.id || seen.has(key)) continue;
      seen.add(key);
      entries.push({ job, entry });
    }
  }
  // A primary dir without state.json (worktree-only or brand-new repo) must never be pinned.
  const dirs = [primaryDir, ...entries.map((item) => item.entry.trajectory_dir)];
  primaryDir = dirs.find((dir) => dir && fs.existsSync(path.join(dir, 'state.json'))) || null;
  return { entries, primaryDir };
}

export function collectTrajectoryEntries(trajectoryDir, workspace, jobFilter) {
  return loadTrajectoryJobs(trajectoryDir, { strict: true })
    .filter((job) => job?.id && (!jobFilter || jobFilter(job)))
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

export function extractPromptAndEnvelope(spec, full) {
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

export function buildDetailThreadTurns(familyEntries, threadIds, probe = createWorkerProbe()) {
  const byId = new Map(familyEntries.map((f) => [f.job.id, f.job]));
  const turns = threadIds
    .map((id) => familyEntries.find((f) => f.job.id === id))
    .filter(Boolean)
    .map(({ job: tj, entry: te }) => {
      const t = buildBoardJobItem(tj, null, te, probe);
      if (!t.usage) {
        const prior = readJobEventTimeline(tj.events_file).telemetry;
        if (prior?.usage) applyJobUsageTelemetry(t, tj, null, prior);
      }
      const src = t.handed_off_from ? byId.get(t.handed_off_from) : null;
      return {
        id: t.id,
        execution_id: t.execution_id,
        trajectory_id: t.trajectory_id,
        recovery: t.recovery,
        caller_session_id: t.caller_session_id,
        root_caller: t.root_caller,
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
        usage_stats: t.usage_stats,
        callback_receipts: currentCallbacks(tj),
        report_reinject: currentReport(tj),
        workflow_phase: tj.workflow?.phase || null,
        reason: tj.reason || null,
        execution_seq: tj.workflow?.execution_seq ?? 1,
      };
    })
    .sort((a, b) => String(a.started_at || '').localeCompare(String(b.started_at || '')));
  return { turns, usage: turns.length > 1 ? summarizeThreadUsage(turns) : null };
}

function buildLineageSourceMeta(rawJob, allRawJobs, field, probe) {
  const sourceId = rawJob?.[field];
  if (!sourceId) return null;
  const src = allRawJobs.find((j) => j.id === sourceId) || null;
  return {
    id: sourceId,
    target: src?.target || null,
    model: src?.model || null,
    status: src ? liveJobStatus(src, probe) : null,
  };
}

export function buildHandedOffFromMeta(rawJob, allRawJobs, probe) {
  return buildLineageSourceMeta(rawJob, allRawJobs, 'handed_off_from', probe);
}

export function buildForkedFromMeta(rawJob, allRawJobs, probe) {
  return buildLineageSourceMeta(rawJob, allRawJobs, 'forked_from', probe);
}

// `null` keeps the caller on the full (unchanged) response shape; only live polls go incremental.
export function readIncrementalDetail({ workspace, rawJob, item, sinceOffset, timelineOnly }) {
  const requestedOffset = Math.max(0, Math.floor(Number(sinceOffset) || 0));
  if (!timelineOnly && requestedOffset === 0) return null;
  return buildIncrementalJobDetail({
    workspace,
    rawJob,
    jobId: item.id,
    item,
    // Compact progress only: the 40-entry activity log belongs to the full snapshot.
    progress: {
      ...pickLiveStateFields(item),
      phase: item.phase,
      last_event_at: item.last_event_at,
      total_tool_calls: item.total_tool_calls,
      latest_text: item.latest_text,
    },
    eventsFile: rawJob.events_file,
    requestedOffset,
  });
}

export function extractReinjectFields(job) {
  return {
    report_reinject: currentReport(job),
    callback_receipts: currentCallbacks(job),
    callback_receipt_history: Array.isArray(job.callback_receipt_history)
      ? job.callback_receipt_history
      : [],
    report_reinject_history: Array.isArray(job.report_reinject_history)
      ? job.report_reinject_history
      : [],
  };
}

export function readBoardJobDetail(
  workspaceInput,
  jobId,
  {
    full = false,
    trajectoryDir = null,
    sinceOffset,
    timelineOnly,
    jobFilter,
    trajectoryId,
    executionId,
    currentHost,
    sessionId,
    probe = createWorkerProbe(),
  } = {}
) {
  const workspace = resolveBoardRoot(workspaceInput, trajectoryDir);
  const targetId = typeof jobId === 'string' ? jobId.trim() : '';
  if (!targetId) return { ok: false, workspace, job_id: null, error: 'Job ID is required.' };
  const { entries: familyEntries } = trajectoryDir
    ? { entries: collectTrajectoryEntries(trajectoryDir, workspace, jobFilter) }
    : collectFamilyJobs(workspace);
  const matches = familyEntries.filter(
    ({ job, entry }) =>
      job.id === targetId &&
      (!trajectoryId || path.basename(entry.trajectory_dir) === trajectoryId) &&
      (!executionId || steerExecutionId(job) === executionId)
  );
  const found = matches.length === 1 ? matches[0] : null;
  if (!found) {
    return {
      ok: false,
      workspace,
      job_id: targetId,
      error: `No job "${targetId}" recorded in this workspace.`,
    };
  }
  const { job: rawJob, entry } = found;
  const threadEntries = familyEntries.filter(
    (f) => f.entry.trajectory_dir === entry.trajectory_dir
  );
  const allRawJobs = threadEntries.map((f) => f.job);
  const item = buildBoardJobItem(rawJob, null, entry, probe);
  const scope = recoveryScope(rawJob, currentHost, sessionId);
  item.recovery.blocked ||= scope;
  const incremental = readIncrementalDetail({
    workspace,
    rawJob,
    item,
    sinceOffset,
    timelineOnly,
  });
  if (incremental) return incremental;
  const timeline = readJobEventTimeline(rawJob.events_file);
  applyJobUsageTelemetry(item, rawJob, readNativeTelemetry(rawJob), timeline.telemetry);
  const spec = readJsonCached(rawJob.spec_file);
  const progress = sanitizeProgressDetail(
    currentExecution(rawJob, readJsonCached(rawJob.progress_file))
  );
  const resultEx = readHeadBounded(
    item.has_result ? rawJob.result_file : null,
    full ? RESULT_FULL_MAX_BYTES : RESULT_MAX_BYTES,
    { stripFooter: true }
  );
  const native = resolveCoreBackend() !== 'js';
  let detail = null;
  if (native) {
    const withStatus = (job, fallback) =>
      typeof job.status === 'string' ? job : { ...job, status: fallback };
    const row = {
      job: withStatus(rawJob, item.status),
      inspection: { status: item.status },
      spec,
      result: resultEx.text,
    };
    const final = rawJob.result_file && readJsonCached(`${rawJob.result_file}.status.json`);
    if (final) row.final = final;
    detail = invokeNativeReadonlyQuery('query.detail', {
      workspace,
      trajectory: item.trajectory_id,
      now: new Date().toISOString(),
      entries: threadEntries.map(({ job }) =>
        job === rawJob ? row : { job: withStatus(job, inspectJob(job, probe).status) }
      ),
      detail: { id: targetId, full: Boolean(full) },
    });
    if (item.usage) {
      const context = invokeNativeReadonlyQuery('query.context', {
        target: item.target,
        model: item.model ?? '',
        usage: item.usage,
        officialContext: readNativeTelemetry(rawJob)?.context_window ?? null,
      });
      if (context) item.context_window = context.context_window;
    }
  }
  const prompt = detail ?? extractPromptAndEnvelope(spec, full);
  const envelope = detail ? detail.envelope : prompt.combinedEnv;
  if (!item.branch && envelope) {
    const bm = /^branch:\s*(.+)$/mu.exec(envelope);
    if (bm && bm[1]) item.branch = bm[1].trim();
  }
  const enrichedRaw = { ...rawJob, finished_at: item.finished_at, reason: item.reason };
  const threadIds = detail?.thread_job_ids ?? collectThreadJobIds(allRawJobs, rawJob);
  const threadTurns = buildDetailThreadTurns(threadEntries, threadIds, probe);
  const handedOffFromMeta = buildHandedOffFromMeta(rawJob, allRawJobs, probe);
  const forkedFromMeta = buildForkedFromMeta(rawJob, allRawJobs, probe);
  // One workspace snapshot per detail build: every freshness probe reuses it.
  const freshnessMemo = new Map();
  let evidenceEntries = familyEntries;
  if (trajectoryDir && rawJob.target === 'flow' && workspace) {
    try {
      if (isSameDirPath(workspaceTrajectoryDir(repoRoot(workspace)), trajectoryDir)) {
        evidenceEntries = collectFamilyJobs(workspace).entries;
      }
    } catch (error) {
      if (error?.category) throw error;
    }
  }
  const approvalEvidence = buildWorkflowApprovalEvidence(
    rawJob,
    evidenceEntries,
    workspace,
    freshnessMemo,
    probe
  );
  const verifyExtra = item.verification
    ? {
        verification: item.verification,
        verification_freshness: computeVerificationFreshness(
          item.verification,
          rawJob.cwd,
          freshnessMemo
        ),
      }
    : {};
  item.recovery = recoverySummary(rawJob, item, verifyExtra.verification_freshness ?? null);
  const recovery = recoveryEvidence(
    rawJob,
    item,
    spec,
    evidenceEntries.map((f) => f.job),
    probe,
    approvalEvidence,
    scope
  );
  if (native) {
    // Launch permissions and channel checks still require the host's fresh identity/config probes.
    const preview = invokeNativeReadonlyQuery('recovery.preview', {
      job: typeof rawJob.status === 'string' ? rawJob : { ...rawJob, status: item.status },
      facts: {
        observed_at: recovery.checked_at,
        worker_check: item.worker_check ?? null,
        scope: scope ?? null,
        spec,
        approval_revision: recovery.approval_revision,
        approvals: (approvalEvidence?.approvals ?? []).map((a) => ({
          waiting_stage: { key: a.waiting_stage.key },
          verify_gate_blocked: Boolean(a.verify_gate_blocked),
        })),
      },
    });
    if (preview) {
      recovery.can_reconcile = preview.can_reconcile;
      recovery.blocked_stages = preview.blocked_stages;
      recovery.spec_available = preview.spec_available;
    }
  }
  item.recovery.blocked ||= scope;
  return {
    ok: true,
    workspace,
    recovery,
    job_id: item.id,
    full: Boolean(full),
    job: item,
    prompt: detail?.prompt ?? prompt.promptEx.text,
    prompt_truncated: detail?.prompt_truncated ?? prompt.promptEx.truncated,
    has_envelope: detail?.has_envelope ?? Boolean(envelope),
    envelope: detail?.envelope ?? prompt.envelopeEx.text,
    workspace_delta:
      detail?.workspace_delta ??
      enrichTerminalFields(rawJob, item.status).workspaceDelta.slice(0, 50),
    thread_job_ids: threadIds,
    thread_turns: threadTurns.turns,
    thread_usage: threadTurns.usage,
    flow_child_ids:
      rawJob.target === 'flow'
        ? collectFlowChildIds(
            evidenceEntries.map((f) => f.job),
            rawJob
          )
        : [],
    flow_trace: readFlowTraceSummary(rawJob),
    ...(handedOffFromMeta ? { handed_off_from_meta: handedOffFromMeta } : {}),
    ...(forkedFromMeta ? { forked_from_meta: forkedFromMeta } : {}),
    ...(rawJob.workflow ? { workflow: rawJob.workflow } : {}),
    ...extractReinjectFields(rawJob),
    ...(approvalEvidence ? { workflow_approval_evidence: approvalEvidence } : {}),
    ...verifyExtra,
    diagnostics: diagnosticPacket(enrichedRaw, {
      status: item.status,
      worker_check: item.worker_check,
    }),
    progress,
    timeline,
    result_text: detail?.result_text ?? resultEx.text,
    result_truncated: resultEx.truncated || Boolean(detail?.result_truncated),
    log_tail: readTail(rawJob.log_file, LOG_TAIL_MAX_BYTES),
  };
}
