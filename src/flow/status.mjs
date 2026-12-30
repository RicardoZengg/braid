/* Read-only staged workflow status snapshot shared by `braid flow status` and the MCP fast path. */
import fs from 'node:fs';
import { hasCurrentResult } from '../job-store.mjs';
import { buildWorkflowApprovalEvidence } from './approval-evidence.mjs';
import { effectiveStageDependencies, waitingStageKeys } from './staged.mjs';

const TERMINAL_JOB_STATUSES = new Set(['done', 'error', 'canceled', 'attention', 'crashed']);
const RESULT_PREVIEW_BYTES = 1600;
const RESULT_PREVIEW_CHARS = 1200;

function readResultPreview(file) {
  if (!file) return null;
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const buf = Buffer.allocUnsafe(RESULT_PREVIEW_BYTES);
    const bytes = fs.readSync(fd, buf, 0, RESULT_PREVIEW_BYTES, 0);
    if (bytes <= 0) return null;
    const text = buf.subarray(0, bytes).toString('utf8').trim();
    return text ? text.slice(0, RESULT_PREVIEW_CHARS) : null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
  }
}

export function buildFlowStatusSnapshot(job, { status = null, root, probe } = {}) {
  const wf = job?.workflow;
  if (!job || !wf) {
    return { ok: false, error: `Job "${job?.id || ''}" is not a staged checkpointed workflow.` };
  }
  const jobStatus = status || job.status || null;
  const stages = (Array.isArray(wf.stages) ? wf.stages : []).map((s, index) => {
    const prefix = `${s.key}/`;
    const tasks = [];
    let rounds = 0;
    for (const [slot, tState] of Object.entries(wf.tasks || {})) {
      if (!slot.startsWith(prefix)) continue;
      const taskKey = slot.slice(prefix.length);
      const taskRoundsValue = Math.max(
        Number(tState?.round) || 0,
        Array.isArray(tState?.attempts) ? tState.attempts.length : 0
      );
      rounds = Math.max(rounds, taskRoundsValue);
      tasks.push({
        key: taskKey,
        phase: tState?.phase || 'pending',
        job_id: tState?.job_id || null,
        ...(taskRoundsValue > 1 ? { rounds: taskRoundsValue } : {}),
      });
    }
    return {
      key: s.key,
      title: s.title || s.key,
      phase: s.phase || 'pending',
      requires_approval: Boolean(s.requires_approval ?? s.requiresApproval),
      depends_on: effectiveStageDependencies(wf, index),
      ...(s.readonly ? { readonly: true } : {}),
      ...(Array.isArray(s.worktrees) && s.worktrees.length ? { worktrees: s.worktrees } : {}),
      approved_at: s.approved_at || null,
      started_at: s.started_at || null,
      finished_at: s.finished_at || null,
      ...(s.error ? { error: s.error } : {}),
      ...(s.skipped_reason ? { skipped_reason: s.skipped_reason } : {}),
      ...(Number(s.max_retries) > 1 ? { max_retries: Number(s.max_retries) } : {}),
      ...(rounds > 0 ? { rounds } : {}),
      tasks,
    };
  });
  const waitingStages = waitingStageKeys(wf);
  const evidence = waitingStages.length
    ? buildWorkflowApprovalEvidence(job, null, root, undefined, probe)
    : null;
  const terminal = TERMINAL_JOB_STATUSES.has(jobStatus);
  let terminalSummary = null;
  if (terminal) {
    terminalSummary =
      (hasCurrentResult({ ...job, status: jobStatus }) && readResultPreview(job.result_file)) ||
      wf.error ||
      job.reason ||
      wf.phase ||
      jobStatus ||
      null;
  }
  return {
    ok: true,
    flow_id: job.id,
    status: jobStatus,
    phase: wf.phase || null,
    workflow_phase: wf.phase || null,
    execution_seq: wf.execution_seq || null,
    waiting_stage: waitingStages[0] || null,
    waiting_stages: waitingStages,
    ...(evidence ? { workflow_approval_evidence: evidence } : {}),
    stages,
    terminal_summary: terminalSummary,
  };
}
