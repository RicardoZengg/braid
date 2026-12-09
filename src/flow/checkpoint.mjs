import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  liveJobStatus,
  loadState,
  loadTrajectoryJobs,
  lookupJob,
  makeJobId,
  updateState,
  workspaceStateDir,
} from '../job-store.mjs';
import { resolveFamilyTrajectories } from '../repo-family.mjs';
import { atomicJSON } from '../stream-worker.mjs';
import { taskSlotKey } from './staged.mjs';

export function buildInitialWorkflowState(def) {
  const stages = def.stages.map((s) => ({
    key: s.key,
    title: s.title,
    requires_approval: Boolean(s.requiresApproval),
    phase: 'pending',
    approved_at: null,
    approved_via: null,
    error: null,
  }));
  const tasks = {};
  for (const s of def.stages) {
    for (const t of s.tasks) {
      tasks[taskSlotKey(s.key, t.key)] = {
        stage_key: s.key,
        task_key: t.key,
        target: t.target,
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
  };
  atomicJSON(specFile, spec);
}

export function ensureWorkflowCheckpoint(flowId, def, specFile, root) {
  persistFrozenWorkflowSpec(specFile, def);
  return updateState((state) => {
    const job = (state.jobs || []).find((j) => j.id === flowId);
    if (!job) throw new Error(`Flow job "${flowId}" not found in state.json.`);
    if (job.workflow) {
      if (job.workflow.definition_hash !== def.definitionHash) {
        throw new Error(
          `Workflow definition drifted on disk (expected hash ${job.workflow.definition_hash}, ` +
            `got ${def.definitionHash}); refusing to resume under modified stages.`
        );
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
    if (expectedSeq !== null && job.workflow?.execution_seq !== expectedSeq) return { stale: true };
    job.workflow = workflow;
    return job.workflow;
  }, root);
}

/**
 * CAS-claim a pending stage task BEFORE spawning a detached worker.
 * Pre-allocates the child job ID atomically so duplicate resume/approval can never double-dispatch.
 */
export function claimStagedTaskIntent(flowId, stageKey, taskKey, target, root) {
  const slot = taskSlotKey(stageKey, taskKey);
  return updateState((state) => {
    const job = (state.jobs || []).find((j) => j.id === flowId);
    const tState = job?.workflow?.tasks?.[slot];
    if (!tState || tState.phase !== 'pending') return { claimed: false, jobId: tState?.job_id };
    const jobId = makeJobId(target);
    tState.phase = 'claimed';
    tState.job_id = jobId;
    tState.claimed_at = new Date().toISOString();
    return { claimed: true, jobId };
  }, root);
}

export function markStagedTaskRunning(flowId, stageKey, taskKey, jobId, root) {
  const slot = taskSlotKey(stageKey, taskKey);
  return updateState((state) => {
    const job = (state.jobs || []).find((j) => j.id === flowId);
    const tState = job?.workflow?.tasks?.[slot];
    if (!tState) return null;
    tState.phase = 'running';
    tState.job_id = jobId;
    return tState;
  }, root);
}

/**
 * Reconcile claimed/running tasks on startup or resume before dispatching any new work:
 * - claimed + child row exists => adopt as running (never re-dispatch)
 * - claimed + no child row + no spec file => crash before spawn; reset to pending
 * - claimed + no child row + spec file exists => uncertain launch; mark attention (no re-dispatch)
 */
/** Jobs and their artifact dirs across the primary workspace and its worktrees. */
function collectFamilyJobs(root) {
  const byId = new Map();
  const jobsDirs = [];
  for (const entry of resolveFamilyTrajectories(root)) {
    for (const job of loadTrajectoryJobs(entry.trajectory_dir)) {
      if (job?.id && !byId.has(job.id)) byId.set(job.id, job);
    }
    jobsDirs.push(path.join(entry.trajectory_dir, 'jobs'));
  }
  return { byId, jobsDirs };
}

export function reconcileStagedWorkflow(flowId, root) {
  return updateState((state) => {
    const flowJob = (state.jobs || []).find((j) => j.id === flowId);
    if (!flowJob?.workflow?.tasks) return null;
    const { byId, jobsDirs } = collectFamilyJobs(root);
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

export function readVerifiedStageResult(resultRef) {
  if (!resultRef || !fs.existsSync(resultRef)) return null;
  try {
    return JSON.parse(fs.readFileSync(resultRef, 'utf8'));
  } catch {
    return null;
  }
}

export function approveStagedWorkflow(flowId, stageKey, { approvedVia = 'cli', root } = {}) {
  const found = lookupJob(flowId, root);
  if (!found?.job) return { ok: false, error: `Flow job "${flowId}" not found.` };
  const targetRoot = found.root;
  return updateState((state) => {
    const job = (state.jobs || []).find((j) => j.id === flowId);
    if (!job?.workflow) {
      return { ok: false, error: `Job "${flowId}" is not a staged checkpointed workflow.` };
    }
    const wf = job.workflow;
    const key = stageKey || wf.waiting_stage;
    const stage = (wf.stages || []).find((s) => s.key === key);
    if (!stage) return { ok: false, error: `Stage "${key || ''}" not found in workflow.` };
    if (stage.approved_at) {
      return {
        ok: true,
        already_approved: true,
        flow_id: flowId,
        stage_key: stage.key,
        root: targetRoot,
      };
    }
    if (wf.phase !== 'waiting_approval' || wf.waiting_stage !== stage.key) {
      return {
        ok: false,
        error: `Stage "${stage.key}" is not waiting for approval (workflow phase: ${wf.phase}).`,
      };
    }
    stage.approved_at = new Date().toISOString();
    stage.approved_via = approvedVia;
    stage.phase = 'pending';
    wf.phase = 'running';
    wf.waiting_stage = null;
    wf.execution_seq = (Number(wf.execution_seq) || 1) + 1;
    return {
      ok: true,
      already_approved: false,
      flow_id: flowId,
      stage_key: stage.key,
      root: targetRoot,
    };
  }, targetRoot);
}

const RESUME_CLAIM_TTL_MS = 15_000;

function resumeClaimFresh(wf, nowMs, ttlMs) {
  if (!wf?.resume_claim_token) return false;
  const claimedAt = Date.parse(wf.resume_claimed_at || '');
  return Number.isFinite(claimedAt) && nowMs - claimedAt < ttlMs;
}

// Same validation and wording as approveStagedWorkflow, but run inside the caller's state lock.
function advanceStageApproval(wf, stageKey, approvedVia) {
  const key = stageKey || wf.waiting_stage;
  const stage = (wf.stages || []).find((s) => s.key === key);
  if (!stage) return { ok: false, error: `Stage "${key || ''}" not found in workflow.` };
  if (stage.approved_at) return { ok: true, stage_key: stage.key, already_approved: true };
  if (wf.phase !== 'waiting_approval' || wf.waiting_stage !== stage.key) {
    return {
      ok: false,
      error: `Stage "${stage.key}" is not waiting for approval (workflow phase: ${wf.phase}).`,
    };
  }
  stage.approved_at = new Date().toISOString();
  stage.approved_via = approvedVia;
  stage.phase = 'pending';
  wf.phase = 'running';
  wf.waiting_stage = null;
  return { ok: true, stage_key: stage.key, already_approved: false };
}

/**
 * Claim the single right to spawn the flow's parent worker, under one state lock.
 * Approval, the running re-check and the generation bump all happen atomically, so duplicate
 * approval clicks or two concurrent resumes can never spawn two parent workers.
 */
export function claimStagedFlowResume(
  flowId,
  root,
  { approveStageKey = null, approvedVia = 'ui', claimTtlMs = RESUME_CLAIM_TTL_MS } = {}
) {
  return updateState((state) => {
    const job = (state.jobs || []).find((j) => j.id === flowId);
    if (!job) return { ok: false, error: `Flow job "${flowId}" not found.` };
    const wf = job.workflow;
    if (!wf) return { ok: false, error: `Job "${flowId}" is not a resumable staged workflow.` };
    if (wf.phase === 'done') return { ok: false, error: `Flow job "${flowId}" already finished.` };
    let approvedStage = null;
    let alreadyApproved = false;
    if (approveStageKey !== null || wf.phase === 'waiting_approval') {
      const approval = advanceStageApproval(wf, approveStageKey, approvedVia);
      if (!approval.ok) return approval;
      approvedStage = approval.stage_key;
      alreadyApproved = approval.already_approved;
    }
    const busy =
      liveJobStatus(job) === 'running' ||
      (job.status === 'running' && resumeClaimFresh(wf, Date.now(), claimTtlMs));
    if (busy) {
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
    const claimToken = randomUUID();
    wf.execution_seq = (Number(wf.execution_seq) || 1) + 1;
    wf.phase = 'running';
    wf.resume_claim_token = claimToken;
    wf.resume_claimed_at = new Date().toISOString();
    job.status = 'running';
    job.pid = null;
    job.finished_at = null;
    job.reason = null;
    // Drop the previous run's cancel request and identity so a quick cancel-after-resume
    // passes the new worker's PID/identity check.
    job.cancel_requested_at = null;
    job.worker_identity = null;
    job.worker_started_at = null;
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

/** Record the spawned PID only while the claim is still the newest generation. */
export function attachStagedFlowResumePid(flowId, root, { claimToken, executionSeq, pid }) {
  return updateState((state) => {
    const job = (state.jobs || []).find((j) => j.id === flowId);
    const wf = job?.workflow;
    if (!wf || wf.resume_claim_token !== claimToken || wf.execution_seq !== executionSeq) {
      return { ok: false, stale: true };
    }
    job.pid = pid;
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

export function collectChildObservations(flowId, root) {
  const state = loadState(root);
  const flowJob = (state.jobs || []).find((j) => j.id === flowId);
  if (!flowJob?.workflow?.tasks) return {};
  const { byId } = collectFamilyJobs(root);
  const obs = {};
  for (const [slot, tState] of Object.entries(flowJob.workflow.tasks)) {
    if (!tState.job_id) continue;
    const child = byId.get(tState.job_id);
    if (!child) continue;
    obs[slot] = {
      status: liveJobStatus(child),
      job: child,
      error: child.reason || null,
      result_ref: tState.result_ref || null,
    };
  }
  return obs;
}
