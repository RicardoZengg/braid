/* Read-only staged workflow status snapshot shared by `braid flow status` and the MCP fast path. */
import fs from 'node:fs';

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

export function buildFlowStatusSnapshot(job, { status = null } = {}) {
  const wf = job?.workflow;
  if (!job || !wf) {
    return { ok: false, error: `Job "${job?.id || ''}" is not a staged checkpointed workflow.` };
  }
  const jobStatus = status || job.status || null;
  const stages = (Array.isArray(wf.stages) ? wf.stages : []).map((s) => {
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
      depends_on: Array.isArray(s.depends_on) ? s.depends_on : [],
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
  const stageWaiting = stages.filter((s) => s.phase === 'waiting_approval').map((s) => s.key);
  const legacyWaiting = Array.isArray(wf.waiting_stages)
    ? wf.waiting_stages.filter((key) => typeof key === 'string' && key)
    : typeof wf.waiting_stage === 'string' && wf.waiting_stage
      ? [wf.waiting_stage]
      : [];
  const waitingStages = stageWaiting.length > 0 ? stageWaiting : legacyWaiting;
  const terminal = TERMINAL_JOB_STATUSES.has(jobStatus);
  let terminalSummary = null;
  if (terminal) {
    terminalSummary =
      readResultPreview(job.result_file) || wf.error || job.reason || wf.phase || jobStatus || null;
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
    stages,
    terminal_summary: terminalSummary,
  };
}
