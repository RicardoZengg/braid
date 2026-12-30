import fs from 'node:fs';
import { stripDeliverableFooter } from '../envelope.mjs';
import { redactSensitiveText } from '../guardrails.mjs';
import { extractWorkspaceDeltaPaths, liveJobStatus } from '../job-store.mjs';
import { excerpt } from '../observation.mjs';
import { createWorkerProbe } from '../process-tree.mjs';
import { readTextRetry } from '../state-lock.mjs';
import { computeVerificationFreshness, verificationResult } from '../verify-runner.mjs';
import {
  collectChildObservations,
  isStaleTaskExecution,
  missingVerification,
  readVerifiedStageResult,
} from './checkpoint.mjs';
import {
  effectiveStageDependencies,
  verificationSourceStages,
  waitingStageKeys,
} from './staged.mjs';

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

function indexChildren(rawJob, familyEntries, root, probe) {
  const children =
    familyEntries || Object.values(collectChildObservations(rawJob.id, root, { probe }));
  const byId = new Map();
  for (const { job } of children) {
    if (!job?.id || (job.flow_id && job.flow_id !== rawJob.id)) continue;
    // 同名子任务无法仅凭 task.job_id 消歧，不用最后一条覆盖原始证据。
    byId.set(job.id, byId.has(job.id) ? null : job);
  }
  return byId;
}

function buildVerificationSummary(job, freshnessMemo) {
  const v = job?.verification;
  if (!v) return null;
  return {
    ok: verificationResult(v),
    exit_code: v.exit_code ?? null,
    command: redactSensitiveText(v.command || ''),
    duration_ms: v.duration_ms ?? null,
    verified_at: v.verified_at ?? null,
    freshness: computeVerificationFreshness(v, job?.cwd, freshnessMemo),
  };
}

function summarizeStageTask(taskKey, task, job, freshnessMemo, probe) {
  const seq = job?.workflow_task?.execution_seq;
  const stale = isStaleTaskExecution(task, job) || Boolean(task.job_id && !job);
  if (stale) job = null;
  const verification = buildVerificationSummary(job, freshnessMemo);
  const summary = stale ? '' : readTaskSummaryExcerpt(task, job);
  let issue = null;
  if (stale || verification?.freshness === 'stale') issue = 'stale';
  else if (verification?.ok === false) issue = 'verification_failed';
  else if (verification && (verification.ok !== true || verification.freshness !== 'current'))
    issue = 'verification_missing';
  else if (task.verify && job?.verification?.command !== task.verify)
    issue = 'verification_missing';
  else if (!summary) issue = 'missing';
  return {
    task_key: taskKey,
    job_id: task.job_id || null,
    execution_seq: task.execution_seq ?? seq ?? null,
    target: job?.target || task.target || null,
    model: job?.model || null,
    status: job ? liveJobStatus(job, probe) : task.phase || 'missing',
    summary_excerpt: summary,
    changed_files: collectDeltaPaths(job).slice(0, MAX_TASK_FILES),
    verification,
    ...(issue ? { issue } : {}),
  };
}

function stageEvidence(wf, key, byId, freshnessMemo, probe) {
  const stage = wf.stages.find((s) => s.key === key);
  const tasks = [];
  const files = new Set();
  if (stage?.phase === 'done') {
    for (const [slot, task] of Object.entries(wf.tasks || {})) {
      if (!slot.startsWith(key + '/')) continue;
      const job = byId.get(task.job_id);
      const item = summarizeStageTask(slot.slice(key.length + 1), task, job, freshnessMemo, probe);
      tasks.push(item);
      if (item.issue !== 'stale') {
        for (const path of collectDeltaPaths(job)) files.add(redactSensitiveText(path));
      }
    }
  }
  return {
    key,
    title: redactSensitiveText(stage?.title || key),
    phase: stage?.phase || 'missing',
    ...(stage?.fallback_routed ? { fallback_routed: true } : {}),
    tasks,
    changed_files: [...files].slice(0, MAX_TOTAL_FILES),
    changed_files_total: files.size,
  };
}

export function buildWorkflowApprovalEvidence(
  rawJob,
  familyEntries,
  root,
  freshnessMemo = new Map(),
  probe
) {
  const wf = rawJob?.workflow;
  const waiting = waitingStageKeys(wf);
  if (!waiting.length || !Array.isArray(wf.stages)) return null;
  const sharedProbe = probe || createWorkerProbe();
  const byId = indexChildren(rawJob, familyEntries, root, sharedProbe);
  const evidenceByKey = new Map();
  const approvals = [];
  for (const key of waiting) {
    const i = wf.stages.findIndex((stage) => stage.key === key);
    if (i < 0) continue;
    const stage = wf.stages[i];
    const sources = new Set(effectiveStageDependencies(wf, i));
    if (stage.verify_gate === 'required') {
      for (const source of verificationSourceStages(wf, key)) sources.add(source);
    }
    const dependencies = [...sources].map((dep) => {
      if (!evidenceByKey.has(dep)) {
        evidenceByKey.set(dep, stageEvidence(wf, dep, byId, freshnessMemo, sharedProbe));
      }
      return evidenceByKey.get(dep);
    });
    const title = redactSensitiveText(wf.stages[i].title || key);
    const blocked = missingVerification(wf, stage, root, byId, freshnessMemo);
    approvals.push({
      waiting_stage: { key, title },
      dependencies,
      ...(blocked && { verify_gate_blocked: blocked }),
    });
  }
  if (!approvals.length) return null;
  // 旧客户端只读取第一个待审阶段的单前驱字段。
  const primary = approvals[0];
  const files = [...new Set(primary.dependencies.flatMap((dep) => dep.changed_files))];
  const verifications = primary.dependencies.flatMap((stage) =>
    stage.tasks
      .filter((task) => task.verification)
      .map((task) => ({
        stage_key: stage.key,
        task_key: task.task_key,
        job_id: task.job_id,
        ...task.verification,
      }))
  );
  return {
    approvals,
    waiting_stage: primary.waiting_stage,
    previous_stage: primary.dependencies[0] || null,
    changed_files: files.slice(0, MAX_TOTAL_FILES),
    changed_files_total:
      primary.dependencies.length === 1
        ? primary.dependencies[0].changed_files_total
        : files.length,
    verifications,
  };
}
