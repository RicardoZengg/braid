import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { workspaceStateDir } from '../workspace-paths.mjs';
import { FlowError } from './errors.mjs';
import { frozenFlowSource, nativeFlow, nativeState } from './native.mjs';
import {
  atomicJSON,
  collectFamilyJobs,
  familyDirs,
  inspectJob,
  liveJobStatus,
  loadState,
  lookupJob,
  readTextRetry,
  sameWorker,
  stripDeliverableFooter,
  updateState,
  updateTrajectoryState,
} from './state.mjs';
import {
  computeAffectedStages,
  effectiveStageDependencies,
  normalizeWaitingStages,
  stageIsolationInfo,
  taskSlotKey,
  verificationSourceStages,
} from './staged.mjs';

export function buildInitialWorkflowState(def) {
  const native = nativeFlow('normalize_staged', () => ({ source: JSON.stringify(def) }));
  if (native && native.initial.definition_hash === def.definitionHash) {
    return orderedWorkflow(native.initial, def);
  }
  const stages = def.stages.map((s, i) => {
    const iso = stageIsolationInfo(s);
    return {
      key: s.key,
      title: s.title,
      requires_approval: Boolean(s.requiresApproval),
      verify_gate: s.verifyGate || null,
      depends_on: effectiveStageDependencies(def, i),
      phase: 'pending',
      approved_at: null,
      approved_via: null,
      error: null,
      started_at: null,
      finished_at: null,
      readonly: iso.readonly,
      worktrees: iso.worktrees,
      ...(iso.maxRetries > 1 ? { max_retries: iso.maxRetries } : {}),
    };
  });
  const tasks = {};
  for (const s of def.stages) {
    for (const t of s.tasks) {
      tasks[taskSlotKey(s.key, t.key)] = {
        stage_key: s.key,
        task_key: t.key,
        target: t.target,
        ...(t.verify ? { verify: t.verify } : {}),
        pool: t.pool,
        phase: 'pending',
        job_id: null,
        result_ref: null,
        error: null,
      };
    }
  }
  return {
    version: 1,
    definition_hash: def.definitionHash,
    phase: 'running',
    waiting_stage: null,
    waiting_stages: [],
    execution_seq: 1,
    pools: { ...(def.pools || {}) },
    stages,
    tasks,
    error: null,
  };
}

export function persistFrozenWorkflowSpec(specFile, def) {
  if (!specFile || !fs.existsSync(specFile)) return;
  const spec = JSON.parse(fs.readFileSync(specFile, 'utf8'));
  if (spec.workflow_definition) return;
  spec.workflow_definition = {
    stages: def.stages,
    pools: def.pools,
    definitionHash: def.definitionHash,
    ...(def.parallelStages === true ? { parallelStages: true } : {}),
    ...(def.onBranchFail ? { onBranchFail: def.onBranchFail } : {}),
  };
  atomicJSON(specFile, spec);
}

// serde_json sorts map keys; consumers enumerate task slots in declaration order.
function orderedWorkflow(workflow, def) {
  const tasks = {};
  for (const stage of def.stages) {
    for (const task of stage.tasks) {
      const slot = taskSlotKey(stage.key, task.key);
      tasks[slot] = workflow.tasks[slot];
    }
  }
  return { ...workflow, tasks, pools: { ...def.pools } };
}

export function readWorkflowCheckpoint(flowId, def, root) {
  const view = nativeFlow('checkpoint_read', () => ({
    dir: workspaceStateDir(root),
    id: flowId,
    source: JSON.stringify(def),
  }));
  return view ? orderedWorkflow(view.job.workflow, def) : lookupJob(flowId, root)?.job?.workflow;
}

export function ensureWorkflowCheckpoint(flowId, def, specFile, root) {
  persistFrozenWorkflowSpec(specFile, def);
  const saved = nativeFlow('checkpoint_save', () => ({
    dir: workspaceStateDir(root),
    id: flowId,
    source: JSON.stringify(def),
    definitionHash: def.definitionHash,
  }));
  if (saved) return orderedWorkflow(saved.workflow, def);
  return updateState((state) => {
    const job = (state.jobs || []).find((j) => j.id === flowId);
    if (!job) {
      throw new FlowError('unknown_flow', {
        why: `Flow job "${flowId}" not found in state.json.`,
        expected: 'an existing flow job id',
        nextSteps: ['braid flow list'],
      });
    }
    if (job.workflow) {
      if (job.workflow.definition_hash !== def.definitionHash) {
        throw new FlowError('staged_flow_conflict', {
          why:
            `Workflow definition drifted on disk (expected hash ` +
            `${job.workflow.definition_hash}, got ${def.definitionHash}); refusing to resume ` +
            `under modified stages.`,
          expected: job.workflow.definition_hash,
          nextSteps: [
            'restore the workflow file that started this flow, or start a new flow',
            `braid flow trace ${flowId}`,
          ],
        });
      }
      return job.workflow;
    }
    job.workflow = buildInitialWorkflowState(def);
    return job.workflow;
  }, root);
}

// `expectedSeq` is the generation this writer owns; a newer resume bumps it, so writes are stale.
export function saveWorkflowCheckpoint(flowId, workflow, root, { expectedSeq = null } = {}) {
  return updateState((state) => {
    const job = (state.jobs || []).find((j) => j.id === flowId);
    if (!job) return null;
    if (expectedSeq !== null) {
      const plan = nativeFlow('checkpoint_save', () => ({
        current: { execution_seq: job.workflow?.execution_seq, stages: job.workflow?.stages },
        workflow: { stages: workflow.stages },
        expectedSeq,
      }));
      if (plan ? plan.stale : (job.workflow?.execution_seq ?? 1) !== expectedSeq)
        return { stale: true };
      // A parallel approval may have landed between the worker's read and save.
      if (
        plan?.approvalChanged ??
        job.workflow?.stages?.some(
          (stage) =>
            stage.approved_at && !workflow.stages.some((s) => s.key === stage.key && s.approved_at)
        )
      )
        return { approvalChanged: true, workflow: job.workflow };
    }
    job.workflow = workflow;
    return job.workflow;
  }, root);
}

function sameFlowSnapshot(job, expected) {
  return (
    sameWorker(job, expected) &&
    job.status === expected.status &&
    job.permissions === expected.permissions &&
    job.readonly === expected.readonly &&
    job.caller_host === expected.caller_host &&
    job.caller_session_id === expected.caller_session_id &&
    JSON.stringify(job.root_caller) === JSON.stringify(expected.root_caller) &&
    JSON.stringify(job.workflow) === JSON.stringify(expected.workflow)
  );
}

// Store takes state.lock itself and compares its version (parent, children, outputs
// and evidence) inside the transaction. Never call it inside updateState.
function controlCheckpoint(job, root, action, stage, def, { pinned = true } = {}) {
  const source = def ? JSON.stringify(def) : frozenFlowSource(job);
  if (!source || !job?.workflow || job.target !== 'flow') return null;
  const dir = workspaceStateDir(root);
  const family = familyDirs(root);
  const live = new Map();
  if (stage && (action === 'approve' || action === 'resume')) {
    const gate = job.workflow.stages.find((s) => s.key === stage);
    if (
      gate?.phase !== 'waiting_approval' ||
      gate.approved_at ||
      missingVerification(job.workflow, gate, root, null, live)
    )
      return null;
  }
  const scope = { dir, family, source, id: job.id, live: Object.fromEntries(live) };
  const conflict = {
    ok: false,
    conflict: true,
    error: 'Flow execution changed. Refresh the flow.',
  };
  const maxAttempts = pinned ? 1 : 4;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const expected = nativeFlow('checkpoint_read', scope);
    if (!expected) return null;
    if (pinned) {
      if (!isDeepStrictEqual(expected.job, job)) return conflict;
    } else if (
      !sameWorker(expected.job, job) ||
      expected.job.status !== job.status ||
      expected.job.workflow?.execution_seq !== job.workflow?.execution_seq ||
      expected.job.workflow?.phase !== job.workflow?.phase
    ) {
      return conflict;
    }
    try {
      return nativeFlow('checkpoint_control', { ...scope, expected, action, stage });
    } catch (err) {
      if (err.category !== 'stale_evidence') throw err;
      if (attempt + 1 >= maxAttempts) return conflict;
    }
  }
  return conflict;
}

/**
 * Cancel a staged flow checkpoint. Bumping `execution_seq` first makes any in-flight worker's
 * next checkpoint write stale, so a late worker can never clobber the canceled record.
 */
export function cancelStagedWorkflowCheckpoint(
  flowId,
  root,
  { trajectoryDir = null, expected = null, snapshot = null } = {}
) {
  if (!trajectoryDir) {
    const job = lookupJob(flowId, root)?.job;
    const status = job && liveJobStatus(job);
    if (
      job?.workflow &&
      (!expected || (sameWorker(job, expected) && job.status === expected.status)) &&
      (!snapshot || sameFlowSnapshot(job, snapshot)) &&
      job.workflow.phase !== 'canceled' &&
      ((status === 'running' && job.pid) ||
        (status === 'attention' && job.workflow.phase === 'waiting_approval'))
    ) {
      const canceled = controlCheckpoint(job, root, 'cancel', undefined, undefined, {
        pinned: Boolean(expected || snapshot),
      });
      if (canceled?.conflict)
        return { ok: false, error: 'Flow execution changed; recheck before canceling.' };
      if (canceled) {
        const { execution_seq, cancelJobIds } = canceled;
        // A new rerun may already own the result path. Publish only for this generation.
        updateState((state) => {
          const current = state.jobs.find((j) => j.id === flowId);
          if (
            current?.workflow?.execution_seq !== execution_seq ||
            current.workflow.phase !== 'canceled'
          )
            return;
          if (current.status === 'canceled') current.reason = 'canceled';
          publishCancellation(current, canceled.job.cancel_requested_at);
        }, root);
        return {
          ok: true,
          already_terminal: false,
          flow_id: flowId,
          status: canceled.job.status,
          workflow_phase: 'canceled',
          execution_seq,
          was_running: status === 'running',
          child_job_ids: [...new Set(cancelJobIds.filter(Boolean))],
        };
      }
    }
  }
  const cancel = (state) => {
    const job = (state.jobs || []).find((j) => j.id === flowId);
    if (!job) return { ok: false, notFound: true, error: `Flow job "${flowId}" not found.` };
    if (
      (snapshot && !sameFlowSnapshot(job, snapshot)) ||
      (expected && (!sameWorker(job, expected) || job.status !== expected.status))
    )
      return { ok: false, error: 'Flow execution changed; recheck before canceling.' };
    const status = liveJobStatus(job);
    const isPausedApproval = status === 'attention' && job.workflow?.phase === 'waiting_approval';
    const isCancelable = status === 'running' || isPausedApproval;
    if (!isCancelable) {
      return {
        ok: true,
        already_terminal: true,
        flow_id: flowId,
        status,
        workflow_phase: job.workflow?.phase || null,
        execution_seq: job.workflow?.execution_seq || null,
        was_running: false,
      };
    }
    if (job.workflow?.phase === 'canceled' && status === 'running') {
      return {
        ok: true,
        was_running: true,
        flow_id: flowId,
        status,
        execution_seq: job.workflow.execution_seq,
      };
    }
    const childJobIds = [];
    for (const task of Object.values(job.workflow?.tasks || {})) {
      if (
        task?.job_id &&
        ['running', 'claimed'].includes(task.phase) &&
        !childJobIds.includes(task.job_id)
      ) {
        childJobIds.push(task.job_id);
      }
    }
    const canceledAt = new Date().toISOString();
    if (job.workflow) {
      const wf = job.workflow;
      archiveDeliveryReceipts(job, Number(wf.execution_seq) || 1);
      wf.execution_seq = (Number(wf.execution_seq) || 1) + 1;
      delete wf.resume_claim_token;
      delete wf.resume_claimed_at;
      delete wf.gate_blocked;
      wf.phase = 'canceled';
      wf.waiting_stage = null;
      wf.waiting_stages = [];
      wf.error = 'Canceled by user.';
      for (const stage of wf.stages || []) {
        if (['running', 'waiting_approval', 'claimed'].includes(stage.phase)) {
          stage.finished_at ||= canceledAt;
          stage.phase = 'canceled';
        }
      }
      for (const task of Object.values(wf.tasks || {})) {
        if (['running', 'claimed'].includes(task.phase)) task.phase = 'canceled';
      }
      publishCancellation(job, canceledAt);
    }
    if (status !== 'running') {
      job.status = 'canceled';
      job.reason = 'canceled';
      job.finished_at = new Date().toISOString();
    }
    return {
      ok: true,
      already_terminal: false,
      flow_id: flowId,
      status: liveJobStatus(job),
      workflow_phase: job.workflow?.phase || null,
      execution_seq: job.workflow?.execution_seq || null,
      was_running: status === 'running',
      child_job_ids: childJobIds,
    };
  };
  return trajectoryDir ? updateTrajectoryState(trajectoryDir, cancel) : updateState(cancel, root);
}

function publishCancellation(job, canceledAt) {
  if (!job.result_file) return;
  nativeState('atomic_write', {
    file: job.result_file,
    data: `Workflow ${job.id} canceled by user.\n`,
  });
  atomicJSON(job.result_file + '.status.json', {
    execution_seq: job.workflow.execution_seq,
    status: 'canceled',
    reason: 'canceled',
    finished_at: canceledAt,
    warnings: false,
  });
}

/**
 * CAS-claim a pending stage task BEFORE spawning a detached worker.
 * Pre-allocates the child job ID atomically so duplicate resume/approval can never double-dispatch.
 */
export function claimStagedTaskIntent(
  flowId,
  stageKey,
  taskKey,
  target,
  root,
  { expectedSeq = null } = {}
) {
  const slot = taskSlotKey(stageKey, taskKey);
  return updateState((state) => {
    const job = (state.jobs || []).find((j) => j.id === flowId);
    const tState = job?.workflow?.tasks?.[slot];
    const plan = nativeFlow('checkpoint_control', () => ({
      action: 'claim',
      slot,
      expectedSeq,
      workflow: { execution_seq: job?.workflow?.execution_seq, tasks: { [slot]: tState } },
    }));
    if (
      plan
        ? plan.stale
        : expectedSeq !== null && (job?.workflow?.execution_seq ?? 1) !== expectedSeq
    ) {
      return { claimed: false, stale: true };
    }
    if (!(plan?.claimed ?? tState?.phase === 'pending'))
      return { claimed: false, jobId: tState?.job_id };
    const { jobId } = nativeFlow('checkpoint_job_id', { target }, { strict: true });
    tState.phase = 'claimed';
    tState.job_id = jobId;
    tState.execution_seq = job.workflow.execution_seq ?? 1;
    tState.claimed_at = new Date().toISOString();
    return { claimed: true, jobId };
  }, root);
}

export function markStagedTaskRunning(
  flowId,
  stageKey,
  taskKey,
  jobId,
  root,
  { expectedSeq = null } = {}
) {
  const slot = taskSlotKey(stageKey, taskKey);
  return updateState((state) => {
    const job = (state.jobs || []).find((j) => j.id === flowId);
    if (expectedSeq !== null && (job?.workflow?.execution_seq ?? 1) !== expectedSeq) {
      return { stale: true };
    }
    const tState = job?.workflow?.tasks?.[slot];
    if (!tState) return null;
    tState.phase = 'running';
    tState.job_id = jobId;
    return tState;
  }, root);
}

function recordAttemptUnique(tState, attempt) {
  tState.attempts = Array.isArray(tState.attempts) ? tState.attempts : [];
  if (
    attempt &&
    typeof attempt === 'object' &&
    !(attempt.job_id && tState.attempts.some((a) => a?.job_id === attempt.job_id))
  ) {
    tState.attempts.push(attempt);
  }
}

/**
 * CAS-claim the next bounded-retry round for a staged task. Fails stale when a newer resume
 * already owns the record so an out-of-date evaluator can never clobber fresher state.
 */
export function claimStagedTaskRetry(
  flowId,
  stageKey,
  taskKey,
  target,
  { expectedSeq = null, round, mode, previousAttempt } = {},
  root
) {
  const slot = taskSlotKey(stageKey, taskKey);
  return updateState((state) => {
    const job = (state.jobs || []).find((j) => j.id === flowId);
    if (expectedSeq !== null && (job?.workflow?.execution_seq ?? 1) !== expectedSeq) {
      return { claimed: false, stale: true };
    }
    const tState = job?.workflow?.tasks?.[slot];
    if (!tState) return { claimed: false };
    recordAttemptUnique(tState, previousAttempt);
    const { jobId } = nativeFlow('checkpoint_job_id', { target }, { strict: true });
    tState.phase = 'claimed';
    tState.job_id = jobId;
    tState.execution_seq = job.workflow.execution_seq ?? 1;
    tState.round = round;
    tState.retry_mode = mode;
    tState.active_target = target;
    tState.error = null;
    tState.result_ref = null;
    tState.verification = null;
    tState.claimed_at = new Date().toISOString();
    return { claimed: true, jobId, round, workflow: job.workflow };
  }, root);
}

/** Record a terminal stop for a bounded-retry task: keep its evidence, mark it failed. */
export function recordStagedTaskStop(
  flowId,
  stageKey,
  taskKey,
  { expectedSeq = null, attempt, stopReason, error } = {},
  root
) {
  const slot = taskSlotKey(stageKey, taskKey);
  return updateState((state) => {
    const job = (state.jobs || []).find((j) => j.id === flowId);
    if (expectedSeq !== null && (job?.workflow?.execution_seq ?? 1) !== expectedSeq) {
      return { ok: false, stale: true };
    }
    const tState = job?.workflow?.tasks?.[slot];
    if (!tState) return { ok: false };
    recordAttemptUnique(tState, attempt);
    tState.stop_reason = stopReason;
    tState.phase = 'failed';
    tState.error = error || stopReason || 'task failed';
    return { ok: true, workflow: job.workflow };
  }, root);
}

function familyJobIndex(root) {
  const byId = new Map();
  for (const job of collectFamilyJobs(root)) {
    if (job?.id && !byId.has(job.id)) byId.set(job.id, job);
  }
  return byId;
}

// A spec without a child row means the launch is uncertain. Never re-dispatch blindly.
export function reconcileStagedWorkflow(flowId, root) {
  return updateState((state) => {
    const flowJob = (state.jobs || []).find((j) => j.id === flowId);
    if (!flowJob?.workflow?.tasks) return null;
    const byId = familyJobIndex(root);
    const jobsDirs = familyDirs(root).map((dir) => path.join(dir, 'jobs'));
    for (const tState of Object.values(flowJob.workflow.tasks)) {
      if (tState.phase !== 'claimed') continue;
      const child = tState.job_id ? byId.get(tState.job_id) : null;
      if (child) {
        tState.phase = 'running';
        continue;
      }
      const launched =
        tState.job_id &&
        jobsDirs.some((dir) => fs.existsSync(path.join(dir, `${tState.job_id}.spec.json`)));
      if (launched) {
        tState.phase = 'attention';
        tState.error = 'interrupted during launch; refusing blind re-dispatch';
      } else {
        tState.phase = 'pending';
        tState.job_id = null;
        delete tState.claimed_at;
      }
    }
    return flowJob.workflow;
  }, root);
}

export function writeVerifiedStageResult(flowId, stageKey, taskKey, data, root) {
  const jobsDir = path.join(workspaceStateDir(root), 'jobs');
  const file = path.join(jobsDir, `${flowId}.${stageKey}.${taskKey}.result.json`);
  atomicJSON(file, data);
  return file;
}

export function readVerifiedStageResult(resultRef, meta = {}) {
  if (!resultRef) return null;
  let raw;
  try {
    raw = fs.readFileSync(resultRef, 'utf8');
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err;
    throw new FlowError('invalid_stage_output:missing', {
      why: `Stage artifact is missing: ${resultRef}`,
      expected: 'a verified stage artifact on disk',
      nextSteps: ['restore the artifact or re-run the stage', 'braid flow resume <flow-id>'],
      ...meta,
    });
  }
  try {
    return JSON.parse(raw);
  } catch {
    throw new FlowError('malformed_stage_output:json', {
      why: `Stage artifact is not valid JSON: ${resultRef}`,
      expected: 'JSON written by writeVerifiedStageResult',
      nextSteps: [`braid flow repair ${resultRef} <base-checksum>`],
      ...meta,
    });
  }
}

// 重跑只重置受影响的任务。复用的上游证据属于该任务的轮次，旧记录可能没有轮次。
export function isStaleTaskExecution(task, child) {
  const seq = child?.workflow_task?.execution_seq;
  return seq != null && task.execution_seq != null && seq !== task.execution_seq;
}

// Reuse a single live Git snapshot per cwd within one approval, never across approvals.
export function checkpointEvidence(job, memo) {
  const { cwd, verification, workflow, workspace_delta } = job;
  let final;
  if (job.result_file) {
    try {
      final = JSON.parse(readTextRetry(job.result_file + '.status.json'));
    } catch {}
  }
  const facts = nativeFlow(
    'checkpoint_evidence',
    {
      job: {
        cwd,
        flow_id: job.flow_id || '',
        verification,
        workspace_delta,
        workflow: { execution_seq: workflow?.execution_seq },
      },
      final,
      live: memo?.get(cwd),
    },
    { strict: true }
  );
  if (facts.live) memo?.set(cwd, facts.live);
  return facts;
}

export function missingVerification(wf, stage, root, byId, memo = new Map()) {
  if (stage.verify_gate !== 'required') return null;
  const sources = verificationSourceStages(wf, stage.key);
  byId ??= familyJobIndex(root);
  for (const [slot, task] of Object.entries(wf.tasks || {})) {
    if (!task.verify || !sources.has(task.stage_key) || task.phase === 'skipped') continue;
    const child = byId.get(task.job_id);
    if (isStaleTaskExecution(task, child) || child?.verification?.command !== task.verify) {
      return slot;
    }
    const { ok, freshness } = checkpointEvidence(child, memo);
    if (ok !== true || freshness !== 'current') return slot;
  }
  return null;
}

function approveStageInWorkflow(wf, requestedStageKey, approvedVia, root) {
  if (['canceled', 'failed', 'done'].includes(wf.phase)) {
    return { ok: false, error: `Workflow is ${wf.phase} and cannot be approved.` };
  }
  const waiting = normalizeWaitingStages(wf);
  const requested =
    typeof requestedStageKey === 'string' ? requestedStageKey.trim() : requestedStageKey || '';
  let key = requested;
  if (!key) {
    if (waiting.length === 0) {
      return {
        ok: false,
        error: `No stage is waiting for approval (workflow phase: ${wf.phase}).`,
      };
    }
    if (waiting.length > 1) {
      return {
        ok: false,
        error:
          `Multiple stages are waiting for approval (${waiting.join(', ')}); ` +
          'specify the stageKey to approve.',
      };
    }
    key = waiting[0];
  }
  const stage = (wf.stages || []).find((s) => s.key === key);
  if (!stage) return { ok: false, error: `Stage "${key}" not found in workflow.` };
  if (stage.approved_at) return { ok: true, stage_key: stage.key, already_approved: true };
  if (!waiting.includes(stage.key)) {
    return {
      ok: false,
      error: `Stage "${stage.key}" is not waiting for approval (workflow phase: ${wf.phase}).`,
    };
  }
  const blocked = missingVerification(wf, stage, root);
  if (blocked)
    return {
      ok: false,
      error: 'verify_gate_blocked: missing, failed or stale verification for ' + blocked,
    };
  stage.approved_at = new Date().toISOString();
  stage.approved_via = approvedVia;
  stage.phase = 'pending';
  const remaining = waiting.filter((entry) => entry !== stage.key);
  wf.waiting_stages = remaining;
  wf.waiting_stage = remaining[0] || null;
  wf.phase = 'running';
  return { ok: true, stage_key: stage.key, already_approved: false };
}

export function approveStagedWorkflow(flowId, stageKey, { approvedVia = 'cli', root } = {}) {
  const found = lookupJob(flowId, root);
  if (!found?.job) return { ok: false, error: `Flow job "${flowId}" not found.` };
  const targetRoot = found.root;
  if (approvedVia === 'cli' && found.job.workflow) {
    const stage = pendingApproval(found.job.workflow, stageKey);
    const approved = stage && controlCheckpoint(found.job, targetRoot, 'approve', stage);
    if (approved?.conflict) return approved;
    if (approved)
      return {
        ok: true,
        stage_key: stage,
        already_approved: false,
        flow_id: flowId,
        root: targetRoot,
      };
  }
  return updateState((state) => {
    const job = (state.jobs || []).find((j) => j.id === flowId);
    if (!job?.workflow) {
      return { ok: false, error: `Job "${flowId}" is not a staged checkpointed workflow.` };
    }
    const wf = job.workflow;
    const approval = approveStageInWorkflow(wf, stageKey, approvedVia, targetRoot);
    if (!approval.ok) return approval;
    if (!approval.already_approved && liveJobStatus(job) !== 'running') {
      archiveDeliveryReceipts(job, Number(wf.execution_seq) || 1);
      wf.execution_seq = (Number(wf.execution_seq) || 1) + 1;
    }
    return { ...approval, flow_id: flowId, root: targetRoot };
  }, targetRoot);
}

const RESUME_CLAIM_TTL_MS = 15_000;

function pendingApproval(wf, key) {
  if (['canceled', 'failed', 'done'].includes(wf.phase)) return null;
  if (key != null && typeof key !== 'string') return null;
  const waiting = (wf.stages || []).filter((s) => s.phase === 'waiting_approval' && !s.approved_at);
  return key?.trim() || (waiting.length === 1 ? waiting[0].key : null);
}

function nativeClaim(flowId, root, expected, { fromStageKey, def, approveStageKey, approvedVia }) {
  const job = loadState(root).jobs?.find((j) => j.id === flowId);
  const wf = job?.workflow;
  if (!wf || (expected && !sameFlowSnapshot(job, expected))) return null;
  // Legacy markers and UI attribution must be updated in the original JS transaction.
  const base = path.join(workspaceStateDir(root), 'jobs', flowId);
  if (
    (job.spec_file && job.spec_file !== base + '.spec.json') ||
    (job.result_file && job.result_file !== base + '.result.md')
  )
    return null;
  if (def) {
    if (wf.definition_hash !== def.definitionHash) return null;
    const claimed = controlCheckpoint(job, root, 'rerun', fromStageKey, def);
    if (!claimed || claimed.conflict) return claimed;
    const preserved = def.stages
      .map((s) => s.key)
      .filter((key) => !claimed.reset_stages.includes(key));
    return { ...claimed, ok: true, from_stage: fromStageKey, preserved_stages: preserved };
  }
  let stage = null;
  if (approveStageKey !== null || wf.phase === 'waiting_approval') {
    stage = pendingApproval(wf, approveStageKey);
    if (!stage || approvedVia !== 'cli') return null;
  }
  const claimed = controlCheckpoint(job, root, 'resume', stage);
  if (!claimed || claimed.conflict) return claimed;
  return {
    ok: true,
    claimed: true,
    claim_token: claimed.claim_token,
    execution_seq: claimed.execution_seq,
    job: claimed.job,
    approved_stage: stage,
  };
}

function resumeClaimFresh(wf, nowMs, ttlMs) {
  if (!wf?.resume_claim_token) return false;
  const claimedAt = Date.parse(wf.resume_claimed_at || '');
  return Number.isFinite(claimedAt) && nowMs - claimedAt < ttlMs;
}

function archiveDeliveryReceipts(job, priorSeq) {
  if (Array.isArray(job.callback_receipts) && job.callback_receipts.length > 0) {
    const archived = job.callback_receipts.map((item) =>
      item && typeof item === 'object'
        ? { ...item, execution_seq: item.execution_seq ?? priorSeq }
        : item
    );
    const history = Array.isArray(job.callback_receipt_history) ? job.callback_receipt_history : [];
    job.callback_receipt_history = [...history, ...archived].slice(-50);
  }
  if (job.report_reinject && job.report_reinject.status) {
    const history = Array.isArray(job.report_reinject_history) ? job.report_reinject_history : [];
    job.report_reinject_history = [...history, job.report_reinject].slice(-20);
  }
  delete job.callback_receipts;
  delete job.callback_summary;
  delete job.report_reinject;
}

function armFlowResumeClaim(job, wf) {
  const claimToken = randomUUID();
  const priorSeq = Number(wf.execution_seq) || 1;
  archiveDeliveryReceipts(job, priorSeq);
  wf.execution_seq = priorSeq + 1;
  wf.phase = 'running';
  wf.resume_claim_token = claimToken;
  wf.resume_claimed_at = new Date().toISOString();
  job.status = 'running';
  // Remove stale artifacts before publishing the claim, not after a new cancel may arrive.
  if (job.spec_file) fs.rmSync(job.spec_file + '.cancel', { force: true });
  if (job.result_file) fs.rmSync(job.result_file + '.status.json', { force: true });
  delete job.worker_check;
  job.execution_started_at = wf.resume_claimed_at;
  job.pid = null;
  job.finished_at = null;
  job.reason = null;
  delete job.warnings;
  delete job.failure_certainty;
  // Drop the previous run's cancel request and identity so a quick cancel-after-resume
  // passes the new worker's PID/identity check.
  job.cancel_requested_at = null;
  job.worker_identity = null;
  job.worker_started_at = null;
  return claimToken;
}

/**
 * Claim the single right to spawn the flow's parent worker, under one state lock.
 * Approval, the running re-check and the generation bump all happen atomically, so duplicate
 * approval clicks or two concurrent resumes can never spawn two parent workers.
 */
export function claimStagedFlowResume(
  flowId,
  root,
  { approveStageKey = null, approvedVia = 'ui', expected, claimTtlMs = RESUME_CLAIM_TTL_MS } = {}
) {
  if (claimTtlMs === RESUME_CLAIM_TTL_MS) {
    const claim = nativeClaim(flowId, root, expected, { approveStageKey, approvedVia });
    if (claim) return claim;
  }
  return updateState((state) => {
    const job = (state.jobs || []).find((j) => j.id === flowId);
    if (!job) return { ok: false, error: `Flow job "${flowId}" not found.` };
    const wf = job.workflow;
    if (!wf) return { ok: false, error: `Job "${flowId}" is not a resumable staged workflow.` };
    if (wf.phase === 'done') return { ok: false, error: `Flow job "${flowId}" already finished.` };
    if (expected && !sameFlowSnapshot(job, expected))
      return { ok: false, conflict: true, error: 'Approval evidence changed. Refresh the flow.' };
    let approvedStage = null;
    let alreadyApproved = false;
    if (approveStageKey !== null || wf.phase === 'waiting_approval') {
      const approval = approveStageInWorkflow(wf, approveStageKey, approvedVia, root);
      if (!approval.ok) return approval;
      approvedStage = approval.stage_key;
      alreadyApproved = approval.already_approved;
    }
    const busy =
      job.status === 'running' && wf.resume_claim_token && !job.pid
        ? resumeClaimFresh(wf, Date.now(), claimTtlMs)
        : liveJobStatus(job) === 'running';
    if (busy || (alreadyApproved && wf.phase === 'waiting_approval')) {
      return {
        ok: true,
        claimed: false,
        already_running: true,
        flow_id: flowId,
        status: 'running',
        approved_stage: approvedStage,
        ...(alreadyApproved ? { already_approved: true } : {}),
      };
    }
    const claimToken = armFlowResumeClaim(job, wf);
    return {
      ok: true,
      claimed: true,
      claim_token: claimToken,
      execution_seq: wf.execution_seq,
      job,
      approved_stage: approvedStage,
    };
  }, root);
}

// Rerun a staged flow from a stage: reset only the affected slice, keep earlier work intact.
export function claimStagedFlowRerun(
  flowId,
  root,
  { fromStageKey, def, expected, claimTtlMs = RESUME_CLAIM_TTL_MS } = {}
) {
  let affected;
  try {
    affected = computeAffectedStages(def, fromStageKey);
  } catch (err) {
    return { ok: false, error: err?.why || err?.message || `Unknown stage "${fromStageKey}".` };
  }
  if (claimTtlMs === RESUME_CLAIM_TTL_MS) {
    const claim = nativeClaim(flowId, root, expected, { fromStageKey, def });
    if (claim) return claim;
  }
  const affectedSet = new Set(affected);
  return updateState((state) => {
    const job = (state.jobs || []).find((j) => j.id === flowId);
    const wf = job?.workflow;
    if (!job || !wf) {
      return { ok: false, error: `Job "${flowId}" is not a staged checkpointed workflow.` };
    }
    if (expected && !sameFlowSnapshot(job, expected))
      return { ok: false, conflict: true, error: 'Flow execution changed. Refresh the flow.' };
    if (wf.definition_hash !== def.definitionHash) {
      return {
        ok: false,
        error:
          `Workflow definition drifted on disk (expected ${wf.definition_hash}, ` +
          `got ${def.definitionHash}); refusing to rerun under modified stages.`,
      };
    }
    if (
      job.status === 'running' && wf.resume_claim_token && !job.pid
        ? resumeClaimFresh(wf, Date.now(), claimTtlMs)
        : liveJobStatus(job) === 'running'
    ) {
      return {
        ok: false,
        running: true,
        error: 'Flow is currently running; cancel it before rerunning.',
      };
    }
    const byId = familyJobIndex(root);
    for (const tState of Object.values(wf.tasks || {})) {
      const child = tState?.job_id ? byId.get(tState.job_id) : null;
      if (child && liveJobStatus(child) === 'running') {
        return {
          ok: false,
          running: true,
          error: `Child job ${tState.job_id} is still running; cancel it before rerunning.`,
        };
      }
    }
    for (let i = 0; i < def.stages.length; i += 1) {
      const stageDef = def.stages[i];
      if (!affectedSet.has(stageDef.key)) continue;
      for (const depKey of effectiveStageDependencies(def, i)) {
        if (affectedSet.has(depKey)) continue;
        const depStage = wf.stages.find((s) => s.key === depKey);
        const phase = depStage?.phase;
        const notCompleted =
          phase !== 'done' &&
          phase !== 'skipped' &&
          !(phase === 'failed' && depStage.fallback_routed);
        if (notCompleted) {
          return {
            ok: false,
            error:
              `Cannot rerun from "${fromStageKey}": prerequisite stage "${depKey}" is not ` +
              `completed (${phase}).`,
          };
        }
      }
    }
    for (const stage of wf.stages || []) {
      if (!affectedSet.has(stage.key)) continue;
      stage.phase = 'pending';
      stage.error = null;
      stage.approved_at = null;
      stage.approved_via = null;
      stage.started_at = null;
      stage.finished_at = null;
      delete stage.skipped_reason;
      delete stage.fallback_target;
      delete stage.fallback_routed;
    }
    for (const [slot, tState] of Object.entries(wf.tasks || {})) {
      const stageKey = tState?.stage_key ?? slot.split('/')[0];
      if (!affectedSet.has(stageKey)) continue;
      tState.phase = 'pending';
      tState.job_id = null;
      tState.result_ref = null;
      tState.error = null;
      delete tState.verification;
      delete tState.execution_seq;
      delete tState.attempts;
      delete tState.round;
      delete tState.retry_mode;
      delete tState.active_target;
      delete tState.stop_reason;
      delete tState.claimed_at;
      delete tState.schema_repair_attempted;
    }
    delete wf.gate_blocked;
    const remainingWaiting = normalizeWaitingStages(wf).filter((key) => !affectedSet.has(key));
    wf.waiting_stages = remainingWaiting;
    wf.waiting_stage = remainingWaiting[0] || null;
    wf.error = null;
    if (Array.isArray(wf.recovered_via_fallback)) {
      wf.recovered_via_fallback = wf.recovered_via_fallback.filter((r) => !affectedSet.has(r.from));
      if (wf.recovered_via_fallback.length === 0) delete wf.recovered_via_fallback;
    }
    const claimToken = armFlowResumeClaim(job, wf);
    return {
      ok: true,
      claimed: true,
      claim_token: claimToken,
      execution_seq: wf.execution_seq,
      job,
      from_stage: fromStageKey,
      reset_stages: affected,
      preserved_stages: def.stages.map((s) => s.key).filter((key) => !affectedSet.has(key)),
    };
  }, root);
}

/** Record the spawned PID only while the claim is still the newest generation. */
export function attachStagedFlowResumePid(
  flowId,
  root,
  { claimToken, executionSeq, pid, workerIdentity = null }
) {
  return updateState((state) => {
    const job = (state.jobs || []).find((j) => j.id === flowId);
    const wf = job?.workflow;
    if (!wf || wf.resume_claim_token !== claimToken || wf.execution_seq !== executionSeq) {
      return { ok: false, stale: true };
    }
    job.pid = pid;
    job.worker_identity = workerIdentity;
    delete wf.resume_claim_token;
    delete wf.resume_claimed_at;
    return { ok: true, pid };
  }, root);
}

/** Roll a claim back after a failed spawn so a retry can claim again; stale claims untouched. */
export function releaseStagedFlowResumeClaim(
  flowId,
  root,
  { claimToken, executionSeq, error = null }
) {
  return updateState((state) => {
    const job = (state.jobs || []).find((j) => j.id === flowId);
    const wf = job?.workflow;
    if (!wf || wf.resume_claim_token !== claimToken || wf.execution_seq !== executionSeq) {
      return { ok: false, stale: true };
    }
    const reason = String(error || 'resume failed');
    delete wf.resume_claim_token;
    delete wf.resume_claimed_at;
    wf.phase = 'failed';
    wf.error = reason;
    job.status = 'error';
    job.pid = null;
    job.finished_at = new Date().toISOString();
    job.reason = reason;
    return { ok: true, released: true };
  }, root);
}

export function collectChildObservations(flowId, root, { probe } = {}) {
  const state = loadState(root);
  const flowJob = (state.jobs || []).find((j) => j.id === flowId);
  if (!flowJob?.workflow?.tasks) return {};
  const byId = familyJobIndex(root);
  const obs = {};
  for (const [slot, tState] of Object.entries(flowJob.workflow.tasks)) {
    if (!tState.job_id) continue;
    const child = byId.get(tState.job_id);
    if (!child) continue;
    // Progress telemetry may live in a side file; a missing/unreadable file must never throw.
    let progress = null;
    try {
      if (child.progress_file && fs.existsSync(child.progress_file)) {
        const data = JSON.parse(readTextRetry(child.progress_file));
        if ((data?.execution_seq ?? 1) === (child.workflow?.execution_seq ?? 1)) progress = data;
      }
    } catch {}
    Object.assign(child, inspectJob(child, probe));
    obs[slot] = {
      job_id: child.id,
      status: child.status,
      job: child,
      error: child.reason || null,
      result_ref: tState.result_ref || null,
      conversation_id: child.conversation_id || null,
      target: child.target || null,
      finished_at: child.finished_at || null,
      stuck_notice: child.stuck_notice || progress?.stuck_notice || null,
      context_window: child.context_window || progress?.context_window || null,
      progress,
    };
  }
  return obs;
}

export function collectStageOutputs(def, wf, root, { probe } = {}) {
  const outputs = {};
  const obs = collectChildObservations(wf._flowId || '', root, probe ? { probe } : undefined);
  for (const stage of def.stages) {
    const sObj = {};
    let hasAny = false;
    for (const t of stage.tasks) {
      const slot = taskSlotKey(stage.key, t.key);
      const tState = wf.tasks[slot];
      if (!tState || tState.phase !== 'done') continue;
      hasAny = true;
      if (tState.result_ref) {
        sObj[t.key] = readVerifiedStageResult(tState.result_ref);
      } else if (obs[slot]?.job?.result_file && fs.existsSync(obs[slot].job.result_file)) {
        sObj[t.key] = stripDeliverableFooter(readTextRetry(obs[slot].job.result_file));
        const { verification } = obs[slot].job;
        // workspace delta 截断会连带移除验证页脚；后续评审仍需真实验证证据。
        if (verification) {
          const { footer } = checkpointEvidence({ verification });
          if (!sObj[t.key].includes(footer)) sObj[t.key] += footer;
        }
      } else {
        // No artifact survived the pause: consume whatever was re-injected via setStagedOutput.
        const stagedOutput = `${wf._flowId || 'flow'}.${slot.replace('/', '.')}`;
        const staged = readStagedOutput({ workspace: root, stagedOutput });
        sObj[t.key] = staged === null ? '' : resolvePlaceholders(staged, { stages: outputs });
      }
    }
    if (hasAny) outputs[stage.key] = sObj;
  }
  return outputs;
}

// --- Recovery primitives: re-inject an artifact and consume it again after a pause ---

const STAGED_OUTPUT_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/u;
const PLACEHOLDER_RE = /\{\{([a-zA-Z0-9_.]+)\}\}/gu;

function stagedOutputFile(workspace, stagedOutput) {
  if (typeof stagedOutput !== 'string' || !STAGED_OUTPUT_RE.test(stagedOutput)) {
    throw new FlowError('invalid_stage_output:staged_output', {
      why:
        `Invalid staged output name "${stagedOutput}": use 1-128 alphanumeric, ., _ or ` +
        `- characters.`,
      expected: 'a flat staged output name such as "<flow-id>.<stage>.<task>"',
      nextSteps: ['re-inject the artifact under a plain name'],
    });
  }
  return path.join(workspaceStateDir(workspace), 'staged-output', `${stagedOutput}.json`);
}

function ensureStagedOutputDir(file) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  return file;
}

/** Write half of readStagedOutput: persist an artifact so a paused flow can consume it again. */
export function setStagedOutput({ workspace, stagedOutput, value } = {}) {
  const file = ensureStagedOutputDir(stagedOutputFile(workspace, stagedOutput));
  atomicJSON(file, value === undefined ? null : value);
  return file;
}

export function readStagedOutput({ workspace, stagedOutput } = {}) {
  const file = stagedOutputFile(workspace, stagedOutput);
  if (!fs.existsSync(file)) return null;
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    throw new FlowError('malformed_stage_output:staged', {
      why: `Staged output is not valid JSON: ${file}`,
      expected: 'JSON previously written by setStagedOutput',
      nextSteps: [`braid flow repair ${file} <base-checksum>`],
    });
  }
}

function lookupPlaceholder(vars, key) {
  let current = vars;
  for (const part of key.split('.')) {
    if (current === null || typeof current !== 'object' || !(part in current)) return undefined;
    current = current[part];
  }
  return current;
}

/** Replace `{{dotted.path}}` placeholders; unknown placeholders stay verbatim. */
export function resolvePlaceholders(input, vars = {}) {
  if (typeof input === 'string') {
    return input.replace(PLACEHOLDER_RE, (full, key) => {
      const value = lookupPlaceholder(vars, key);
      if (value === undefined) return full;
      const text = typeof value === 'string' ? value : JSON.stringify(value);
      return text === undefined ? full : text;
    });
  }
  if (Array.isArray(input)) return input.map((item) => resolvePlaceholders(item, vars));
  if (input && typeof input === 'object') {
    const out = {};
    for (const [key, value] of Object.entries(input)) out[key] = resolvePlaceholders(value, vars);
    return out;
  }
  return input;
}

// --- repairArtifact v2: re-read from disk, hash it, and require the caller's base checksum ---

function realpathOrNull(target) {
  try {
    return fs.realpathSync.native(target);
  } catch {
    try {
      return fs.realpathSync(target);
    } catch {
      return null;
    }
  }
}

function resolveWorkspaceArtifact(workspace, artifact) {
  const root = path.resolve(String(workspace || process.cwd()));
  const abs = path.resolve(root, String(artifact || ''));
  const rel = path.relative(root, abs);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new FlowError('invalid_stage_output:artifact', {
      why: `Artifact path escapes the workspace: ${artifact}`,
      expected: 'a path inside the flow workspace',
      nextSteps: ['pass the artifact path exactly as written in the flow checkpoint'],
    });
  }
  if (!fs.existsSync(abs)) {
    throw new FlowError('invalid_stage_output:missing', {
      why: `Artifact is missing: ${abs}`,
      expected: 'an artifact written by the flow run',
      nextSteps: ['restore the artifact or re-run the stage'],
    });
  }
  // Lexical checks miss symlinks: a path inside the workspace can resolve outside it.
  const realRoot = realpathOrNull(root);
  const realAbs = realpathOrNull(abs);
  if (realRoot && realAbs && realAbs !== realRoot && !realAbs.startsWith(realRoot + path.sep)) {
    throw new FlowError('invalid_stage_output:artifact', {
      why: `Artifact path escapes the workspace through a symlink: ${artifact}`,
      expected: 'a path inside the flow workspace',
      nextSteps: ['write the artifact inside the workspace instead of through a symlink'],
    });
  }
  return { abs, rel: rel.split(path.sep).join('/') };
}

function sha256File(file) {
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function verifyArtifact(file) {
  const bytes = fs.readFileSync(file);
  const checksum = createHash('sha256').update(bytes).digest('hex');
  try {
    const value = JSON.parse(bytes.toString('utf8'));
    return { ok: true, checksum, bytes: bytes.length, value };
  } catch (err) {
    return { ok: false, checksum, bytes: bytes.length, error: err.message };
  }
}

function repairListedStages(workspace, stages) {
  return stages.map((entry) => {
    const artifact = typeof entry === 'string' ? entry : entry?.artifact;
    try {
      const target = resolveWorkspaceArtifact(workspace, artifact);
      return {
        artifact: target.rel,
        ok: true,
        code: 'verified',
        checksum: sha256File(target.abs),
        reverify: verifyArtifact(target.abs),
      };
    } catch (err) {
      if (!(err instanceof FlowError)) throw err;
      return { artifact: String(artifact ?? ''), ok: false, code: err.code, error: err.evidence };
    }
  });
}

export function repairArtifact({
  workspace,
  artifact,
  baseChecksum = null,
  value,
  stages = null,
} = {}) {
  const { abs, rel } = resolveWorkspaceArtifact(workspace, artifact);
  const current = sha256File(abs);
  if (!baseChecksum) {
    throw new FlowError('repair_base_checksum_required', {
      why:
        `repairArtifact requires base_checksum (the checksum being repaired); ` +
        `current is ${current}.`,
      expected: current,
      nextSteps: [`braid flow repair ${rel} ${current}`],
    });
  }
  if (baseChecksum !== current) {
    throw new FlowError('artifact_checksum_mismatch', {
      why:
        `Artifact checksum mismatch for ${rel}: caller expected ${baseChecksum}, ` +
        `file is ${current}.`,
      expected: baseChecksum,
      nextSteps: [`braid flow repair ${rel} ${current}`],
    });
  }
  if (value !== undefined) atomicJSON(abs, value);
  const result = {
    ok: true,
    code: 'repaired',
    artifact: rel,
    checksum: current,
    reverify: verifyArtifact(abs),
  };
  if (Array.isArray(stages)) {
    result.stages = repairListedStages(workspace, stages);
    if (result.stages.some((stage) => !stage.ok)) result.code = 'repair_incomplete';
  }
  return result;
}
