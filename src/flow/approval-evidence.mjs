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
import { frozenFlowSource, nativeFlow } from './native.mjs';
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

function nativeEvidence(rawJob, gates, byId, freshnessMemo, probe) {
  const source = frozenFlowSource(rawJob);
  if (!source) return null;
  const wf = rawJob.workflow;
  const sourceKeys = new Set(gates.flatMap(({ sources }) => [...sources]));
  const done = new Set(
    wf.stages.filter((s) => s.phase === 'done' && sourceKeys.has(s.key)).map((s) => s.key)
  );
  const jobs = [];
  const outputs = Object.create(null);
  const live = Object.create(null);
  const taskKeys = new Map();
  for (const task of Object.values(wf.tasks || {})) {
    if (!task?.stage_key) return null;
    if (!done.has(task.stage_key)) continue;
    // Legacy tasks without a bound child cannot use the strict execution-identity check.
    if (!task.task_key || !task.job_id || task.phase === 'skipped') return null;
    if (!taskKeys.has(task.stage_key)) taskKeys.set(task.stage_key, []);
    taskKeys.get(task.stage_key).push(task.task_key);
    const child = byId.get(task.job_id);
    if (!child || isStaleTaskExecution(task, child)) continue;
    const { id, flow_id, workflow_task, target, model, verification, cwd } = child;
    if (!flow_id || (workflow_task?.execution_seq != null && task.execution_seq == null))
      return null;
    const freshness = computeVerificationFreshness(verification, cwd, freshnessMemo);
    if (freshness === 'current' || freshness === 'stale') live[cwd] = freshnessMemo.get(cwd);
    const paths = collectDeltaPaths(child);
    // Stale verification paths belong to the task but not the legacy stage-wide file list.
    if (freshness === 'stale' && paths.length) return null;
    jobs.push({
      id,
      flow_id,
      workflow_task,
      target,
      model,
      verification,
      cwd,
      status: liveJobStatus(child, probe),
      workspace_delta: paths,
    });
    const stage = (outputs[task.stage_key] ??= Object.create(null));
    stage[task.task_key] = readTaskSummaryExcerpt(task, child);
  }
  const native = nativeFlow('approval_evidence', {
    source,
    job: { id: rawJob.id, workflow: wf },
    jobs,
    outputs,
    live,
  });
  if (native?.approvals?.length !== gates.length) return null;
  for (const [i, { stage, sources }] of gates.entries()) {
    const entry = native.approvals[i];
    if (entry.waiting_stage.key !== stage.key) return null;
    // Rust emits transitive verification dependencies in definition order, JS uses DFS.
    const byKey = new Map(entry.dependencies.map((dep) => [dep.key, dep]));
    if (byKey.size !== sources.size || [...sources].some((key) => !byKey.has(key))) return null;
    entry.dependencies = [...sources].map((key) => byKey.get(key));
    for (const dep of entry.dependencies) {
      const keys = taskKeys.get(dep.key) ?? [];
      if (keys.length !== dep.tasks.length || keys.some((k, i) => k !== dep.tasks[i].task_key))
        return null;
    }
    if (entry.verify_gate_blocked && sources.size > 1) {
      // When several checks fail, the public error names the first checkpoint slot.
      entry.verify_gate_blocked =
        missingVerification(wf, stage, null, byId, freshnessMemo) || entry.verify_gate_blocked;
    }
  }
  return native.approvals;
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
  const gates = [];
  for (const key of waiting) {
    const i = wf.stages.findIndex((stage) => stage.key === key);
    if (i < 0) continue;
    const stage = wf.stages[i];
    const sources = new Set(effectiveStageDependencies(wf, i));
    if (stage.verify_gate === 'required') {
      for (const source of verificationSourceStages(wf, key)) sources.add(source);
    }
    gates.push({ stage, sources });
  }
  if (!gates.length) return null;
  const evidenceByKey = new Map();
  const approvals =
    nativeEvidence(rawJob, gates, byId, freshnessMemo ?? new Map(), sharedProbe) ??
    gates.map(({ stage, sources }) => {
      const dependencies = [...sources].map((dep) => {
        if (!evidenceByKey.has(dep)) {
          evidenceByKey.set(dep, stageEvidence(wf, dep, byId, freshnessMemo, sharedProbe));
        }
        return evidenceByKey.get(dep);
      });
      const title = redactSensitiveText(stage.title || stage.key);
      const blocked = missingVerification(wf, stage, root, byId, freshnessMemo);
      return {
        waiting_stage: { key: stage.key, title },
        dependencies,
        ...(blocked && { verify_gate_blocked: blocked }),
      };
    });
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
