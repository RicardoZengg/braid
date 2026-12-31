/* Read-only staged workflow status snapshot shared by `braid flow status` and the MCP fast path. */
import fs from 'node:fs';
import { hasCurrentResult } from '../job-store.mjs';
import { buildWorkflowApprovalEvidence } from './approval-evidence.mjs';
import { frozenFlowSource, nativeFlow } from './native.mjs';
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

function stageTasks(wf, key) {
  const prefix = `${key}/`;
  const tasks = [];
  let rounds = 0;
  for (const [slot, tState] of Object.entries(wf.tasks || {})) {
    if (!slot.startsWith(prefix)) continue;
    const taskRoundsValue = Math.max(
      Number(tState?.round) || 0,
      Array.isArray(tState?.attempts) ? tState.attempts.length : 0
    );
    rounds = Math.max(rounds, taskRoundsValue);
    tasks.push({
      key: slot.slice(prefix.length),
      phase: tState?.phase || 'pending',
      job_id: tState?.job_id || null,
      ...(taskRoundsValue > 1 ? { rounds: taskRoundsValue } : {}),
    });
  }
  return { tasks, rounds };
}

export function buildFlowStatusSnapshot(job, { status = null, root, probe } = {}) {
  const wf = job?.workflow;
  if (!job || !wf) {
    return { ok: false, error: `Job "${job?.id || ''}" is not a staged checkpointed workflow.` };
  }
  const jobStatus = status || job.status || null;
  const waitingStages = waitingStageKeys(wf);
  const evidence = waitingStages.length
    ? buildWorkflowApprovalEvidence(job, null, root, undefined, probe)
    : null;
  const source = frozenFlowSource(job);
  const snapshot =
    source &&
    nativeFlow('status_snapshot', {
      source,
      view: {
        job: {
          id: job.id,
          status: jobStatus,
          workflow: wf,
          result_file: job.result_file,
          reason: job.reason,
        },
        evidence,
      },
    });
  // Project only public fields: checkpoint rows can contain private execution metadata.
  const rows = snapshot?.stages ?? (Array.isArray(wf.stages) ? wf.stages : []);
  const order = snapshot && new Map(Object.keys(wf.tasks).map((slot, i) => [slot, i]));
  const stages = rows.map((s, index) => {
    const { tasks, rounds } = snapshot ? s : stageTasks(wf, s.key);
    if (order) {
      tasks.sort((a, b) => order.get(`${s.key}/${a.key}`) - order.get(`${s.key}/${b.key}`));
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
  const terminal = TERMINAL_JOB_STATUSES.has(jobStatus);
  let terminalSummary = null;
  if (terminal) {
    const fallback = wf.error || job.reason || wf.phase || jobStatus || null;
    const preview = snapshot
      ? snapshot.terminal_summary
      : hasCurrentResult({ ...job, status: jobStatus }) && readResultPreview(job.result_file);
    // JS limits previews in UTF-16 code units; Rust counts Unicode scalar values.
    terminalSummary =
      typeof preview === 'string' && preview !== fallback
        ? preview.slice(0, RESULT_PREVIEW_CHARS)
        : fallback;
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
