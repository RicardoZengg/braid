import fs from 'node:fs';
import { stripDeliverableFooter } from '../envelope.mjs';
import { redactSensitiveText } from '../guardrails.mjs';
import { extractWorkspaceDeltaPaths, liveJobStatus } from '../job-store.mjs';
import { excerpt } from '../observation.mjs';
import { readTextRetry } from '../state-lock.mjs';
import { computeVerificationFreshness } from '../verify-runner.mjs';
import { readVerifiedStageResult } from './checkpoint.mjs';
import { taskSlotKey } from './staged.mjs';

const MAX_EXCERPT_BYTES = 280;
const MAX_TASK_FILES = 12;
const MAX_TOTAL_FILES = 25;

function readTaskSummaryExcerpt(tState, job) {
  let raw = '';
  if (tState?.result_ref) {
    try {
      const val = readVerifiedStageResult(tState.result_ref);
      raw = typeof val === 'string' ? val : JSON.stringify(val ?? '');
    } catch {}
  }
  if (!raw && job?.result_file && fs.existsSync(job.result_file)) {
    try {
      raw = stripDeliverableFooter(readTextRetry(job.result_file));
    } catch {}
  }
  // Redact BEFORE excerpting: a PEM block or token straddling the byte cap would otherwise
  // leave its raw prefix in the evidence.
  const clean = redactSensitiveText(String(raw || ''))
    .replace(/\s+/gu, ' ')
    .trim();
  return clean ? excerpt(clean, MAX_EXCERPT_BYTES).text : '';
}

function collectDeltaPaths(job) {
  return extractWorkspaceDeltaPaths(job);
}

function findPriorDoneStage(stages, waitingStageKey) {
  const idx = stages.findIndex(
    (s) => s.phase === 'waiting_approval' || (waitingStageKey && s.key === waitingStageKey)
  );
  if (idx <= 0) return null;
  for (let i = idx - 1; i >= 0; i -= 1) {
    if (stages[i].phase === 'done') return stages[i];
  }
  return null;
}

function indexFlowStageChildren(familyEntries, flowId, stageKey) {
  const byJobId = new Map();
  const bySlot = new Map();
  for (const { job } of familyEntries || []) {
    if (!job?.id) continue;
    byJobId.set(job.id, job);
    if (job.flow_id === flowId && job.flow_stage === stageKey && job.flow_role) {
      bySlot.set(taskSlotKey(stageKey, job.flow_role), job);
    }
  }
  return { byJobId, bySlot };
}

function buildVerificationSummary(job, fallbackWorkspace, freshnessMemo) {
  const v = job?.verification;
  if (!v) return null;
  return {
    ok: Boolean(v.ok),
    exit_code: v.exit_code ?? null,
    command: redactSensitiveText(v.command || ''),
    duration_ms: v.duration_ms ?? null,
    freshness: computeVerificationFreshness(v, job?.cwd || fallbackWorkspace, freshnessMemo),
  };
}

function summarizeStageTask(taskKey, tState, job, fallbackWorkspace, freshnessMemo) {
  const changed = collectDeltaPaths(job);
  return {
    task_key: taskKey,
    job_id: job?.id || tState?.job_id || null,
    target: job?.target || tState?.target || null,
    model: job?.model || null,
    status: job ? liveJobStatus(job) : tState?.phase || 'done',
    summary_excerpt: readTaskSummaryExcerpt(tState, job),
    changed_files: changed.slice(0, MAX_TASK_FILES),
    verification: buildVerificationSummary(job, fallbackWorkspace, freshnessMemo),
  };
}

function collectPreviousStageEvidence(
  rawJob,
  previous,
  familyEntries,
  fallbackWorkspace,
  freshnessMemo
) {
  const { byJobId, bySlot } = indexFlowStageChildren(familyEntries, rawJob.id, previous.key);
  const prefix = `${previous.key}/`;
  const tasks = [];
  const allFiles = [];
  const verifications = [];

  for (const [slot, tState] of Object.entries(rawJob.workflow?.tasks || {})) {
    if (!slot.startsWith(prefix)) continue;
    const taskKey = slot.slice(prefix.length);
    const job = (tState?.job_id ? byJobId.get(tState.job_id) : null) || bySlot.get(slot) || null;
    const summary = summarizeStageTask(taskKey, tState, job, fallbackWorkspace, freshnessMemo);
    tasks.push(summary);
    for (const fp of collectDeltaPaths(job)) {
      if (!allFiles.includes(fp)) allFiles.push(fp);
    }
    if (summary.verification) {
      verifications.push({ task_key: taskKey, job_id: summary.job_id, ...summary.verification });
    }
  }
  return { tasks, allFiles, verifications };
}

export function buildWorkflowApprovalEvidence(
  rawJob,
  familyEntries,
  fallbackWorkspace,
  freshnessMemo = null
) {
  const wf = rawJob?.workflow;
  if (!wf || wf.phase !== 'waiting_approval' || !Array.isArray(wf.stages)) return null;
  const waitingStage =
    wf.stages.find((s) => s.phase === 'waiting_approval' || s.key === wf.waiting_stage) || null;
  if (!waitingStage) return null;
  const waitingMeta = { key: waitingStage.key, title: waitingStage.title || waitingStage.key };
  const previous = findPriorDoneStage(wf.stages, waitingStage.key);
  if (!previous) {
    return {
      waiting_stage: waitingMeta,
      previous_stage: null,
      changed_files: [],
      changed_files_total: 0,
      verifications: [],
    };
  }
  const { tasks, allFiles, verifications } = collectPreviousStageEvidence(
    rawJob,
    previous,
    familyEntries,
    fallbackWorkspace,
    freshnessMemo
  );
  return {
    waiting_stage: waitingMeta,
    previous_stage: { key: previous.key, title: previous.title || previous.key, tasks },
    changed_files: allFiles.slice(0, MAX_TOTAL_FILES),
    changed_files_total: allFiles.length,
    verifications,
  };
}
