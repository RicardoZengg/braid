import path from 'node:path';
import { verificationResult } from './verify-runner.mjs';
import { boardDigest } from './board-cache.mjs';
import { computeReinjectKey } from './dsh-report-reinject.mjs';
import { waitingStageKeys } from './flow/staged.mjs';
import { isJobVisibleToHost } from './host-sessions.mjs';
import {
  currentCallbacks,
  currentExecution,
  loadState,
  repoRoot,
  treeCleanupReason,
} from './job-store.mjs';
import { loadEffectiveConfig, workspaceTrajectoryDir } from './config.mjs';
import { retryableCallbackKinds } from './job-callbacks.mjs';
import { resolveJobRootCaller } from './session-tree.mjs';
import {
  executionExited,
  planFor,
  recoveryJobExited,
  steerDescendants,
  steerExecutionId,
} from './steer.mjs';

export function currentReport(job) {
  const report = job.report_reinject;
  if (!report || (report.job_id && report.job_id !== job.id)) return null;
  if (report.execution_seq != null) return currentExecution(job, report);
  if (job.workflow && (report.key || job.workflow.execution_seq > 1))
    return report.key === computeReinjectKey(job) ? report : null;
  return report;
}

// 只绑定影响操作的记录，不把读时探测时间、耗时或正文放入列表版本。
export function recoveryRevision(job) {
  const { host, sessionId } = resolveJobRootCaller(job);
  const report = currentReport(job);
  return boardDigest([
    steerExecutionId(job),
    host,
    sessionId,
    job.caller_host,
    job.caller_session_id,
    job.target,
    job.model,
    job.effort,
    job.cwd,
    job.worktree_path,
    job.worktree_branch,
    job.readonly,
    job.permissions,
    job.conversation_id,
    job.status,
    job.reason,
    job.finished_at,
    job.pid,
    job.worker_identity,
    job.worker_started_at,
    job.target_pid,
    job.target_identity,
    job.tree_cleanup,
    job.cancel_requested_at,
    job.archived_at,
    job.workflow,
    job.verification,
    currentCallbacks(job),
    report?.key,
    report?.status,
    job.routing_failure,
    job.worktree_dirty,
    job.worktree_status,
  ]);
}

export function recoveryScope(job, host, sessionId) {
  if (!isJobVisibleToHost(job, host)) return 'forbidden';
  if (sessionId && resolveJobRootCaller(job).sessionId !== sessionId) return 'forbidden';
  return null;
}

function verificationState(job, item, freshness) {
  const v = item.verification;
  if (!v) return job.verify_cmd && item.status === 'done' ? 'missing' : 'none';
  const result = verificationResult(v);
  if (result === false) return 'failed';
  if (
    !result ||
    !Number.isFinite(Date.parse(v.verified_at)) ||
    (!v.git_head && !v.status_fingerprint)
  )
    return 'unknown';
  if (freshness !== undefined) return freshness || 'unknown';
  return job.verification_freshness === 'stale' ? 'stale' : 'unchecked';
}

// 列表热路径只消费已有摘要。新鲜度和进程树的实时证据仅在详情中求值。
export function recoverySummary(job, item, freshness) {
  const reasons = [];
  const live = item.status === 'running' || item.status === 'queued';
  const failed = ['error', 'crashed', 'attention'].includes(item.status);
  const waiting =
    waitingStageKeys(job.workflow).length || item.workflow_phase === 'waiting_approval';
  const worker = item.worker_state;
  const pidReused = worker === 'reused' && job.status === 'running';
  const unsafe =
    worker === 'unknown' ||
    pidReused ||
    (!live && treeCleanupReason(job)) ||
    item.reason === 'incomplete_teardown';
  if (unsafe) reasons.push('worker');
  if (failed && item.reason === 'launch_error') reasons.push('launch');
  const limited =
    job.routing_failure ||
    /^(?:rate_limit(?:ed)?|no_candidates?|session_budget_exhausted|channel_in_cooldown|quota_exceeded|429)$/iu.test(
      item.reason || ''
    );
  if (!live && limited) reasons.push('routing');
  if (
    (live &&
      item.live_state !== 'reconnecting' &&
      item.stall_signal?.kind !== 'slow_thinking' &&
      (item.stuck_notice || item.stale_busy || item.live_state === 'stalled')) ||
    (failed && !waiting && !limited && item.reason !== 'launch_error' && !unsafe)
  )
    reasons.push('execution');
  const verification = verificationState(job, item, freshness);
  if (!['none', 'current', 'unchecked'].includes(verification)) reasons.push('verification');
  const callbacks = currentCallbacks(job);
  const statuses = [item.report_reinject?.status, item.callback_receipts?.status].filter(Boolean);
  if (!live && statuses.some((status) => status !== 'delivered')) reasons.push('delivery');
  if (waiting) reasons.push('approval');
  const dirty =
    job.worktree_dirty ??
    job.workspace_delta?.some?.(
      (line) => typeof line === 'string' && !line.startsWith('reverted/cleaned ')
    );
  if (
    !live &&
    job.worktree_path &&
    job.worktree_status !== 'missing' &&
    job.worktree_status !== 'delivered' &&
    job.needs_cleanup !== false &&
    (dirty ||
      job.needs_cleanup ||
      job.worktree_status === 'dirty' ||
      (job.end_head && job.worktree_base_commit && job.end_head !== job.worktree_base_commit))
  )
    reasons.push('worktree');
  const times = [
    item.started_at,
    item.execution_started_at,
    item.finished_at,
    item.last_progress_at,
    item.last_event_at,
    item.verification?.verified_at,
    item.report_reinject?.updated_at,
    item.report_reinject?.delivered_at,
    ...callbacks.map((r) => r?.at || r?.updated_at),
  ];
  const latest = times
    .filter((at) => Number.isFinite(Date.parse(at)))
    .sort((a, b) => Date.parse(b) - Date.parse(a))[0];
  return {
    reasons,
    verification,
    latest_at: latest || null,
    delivery: statuses.find((s) => s !== 'delivered') || statuses[0] || 'none',
    blocked: pidReused ? 'pid_reused' : unsafe ? 'worker_unverified' : null,
    revision: recoveryRevision(job),
  };
}

export function matchingLaunchSpec(job, spec) {
  return Boolean(
    typeof spec?.prompt === 'string' &&
    spec.prompt.trim() &&
    [
      'id',
      'target',
      'permissions',
      'readonly',
      'cwd',
      'worktree_path',
      'worktree_branch',
      'model',
      'effort',
    ].every((field) => spec[field] === job[field])
  );
}

export function recoveryEvidence(job, item, spec, family, probe, approvals, scope) {
  const summary = item.recovery;
  const evidence = {
    checked_at: new Date().toISOString(),
    spec_available: matchingLaunchSpec(job, spec),
    worker_pid: job.pid,
    actions: {},
    retryable_channels: [],
    tree_cleanup: job.tree_cleanup && {
      confirmed: job.tree_cleanup.confirmed,
      reason: job.tree_cleanup.reason,
    },
    worker_born: job.worker_identity?.born,
    blocked: scope || summary.blocked,
    approval_revision: approvals ? boardDigest(approvals.approvals) : null,
    blocked_stages: (approvals?.approvals || [])
      .filter(({ dependencies }) =>
        dependencies.some((dep) => {
          if (dep.phase === 'skipped' || (dep.phase === 'failed' && dep.fallback_routed)) {
            return false;
          }
          return (
            dep.phase !== 'done' ||
            dep.tasks.some(
              (task) =>
                Boolean(task.issue) ||
                (task.verification && task.verification.freshness !== 'current')
            )
          );
        })
      )
      .map(({ waiting_stage }) => waiting_stage.key),
  };
  const { actions } = evidence;
  if (item.worker_state === 'reused' && job.status === 'running') actions.cancel = 'pid_reused';
  else if (item.worker_state !== 'matched' || item.status !== 'running')
    actions.cancel = 'worker_unverified';
  if (!evidence.spec_available) actions.restart = 'missing_spec';
  if (!actions.cancel && job.cancel_requested_at) actions.cancel = 'cancel_pending';
  if (!actions.cancel && !job.spec_file) actions.cancel = 'cancel_unavailable';
  if (
    !evidence.blocked &&
    summary.reasons.includes('delivery') &&
    job.cwd &&
    currentCallbacks(job).some((r) => r?.status === 'failed' && !r.outcome_unknown)
  ) {
    try {
      const root = repoRoot(job.cwd);
      if (path.basename(workspaceTrajectoryDir(root)) === item.trajectory_id) {
        const { config } = loadEffectiveConfig({ workspaceRoot: root });
        evidence.retryable_channels = retryableCallbackKinds(job, config);
      }
    } catch {
      actions['callback:retry'] = 'config_unavailable';
    }
  }
  const descendants = steerDescendants({ job, family });
  evidence.descendants = descendants.map((child) => ({
    id: child.id,
    status: child.status,
    cleanup: child.tree_cleanup?.confirmed ?? null,
  }));
  // 补投只核验渠道和原执行，不受驱动是否仍可启动的影响。
  const denyLaunch = (reason) => {
    for (const key of ['restart', 'continue', 'handoff', 'fork']) actions[key] = reason;
    return evidence;
  };
  if (job.workflow || job.flow_id || job.workflow_task || job.flow_stage)
    return denyLaunch('flow_managed');
  if (summary.reasons.includes('routing')) return denyLaunch('routing');
  if (item.status === 'running' || evidence.blocked) return evidence;
  if (item.status === 'done' && summary.reasons.includes('delivery')) actions.restart = 'delivery';
  try {
    if (!job.cwd) return denyLaunch('workspace_mismatch');
    const root = repoRoot(job.cwd);
    const state = loadState(root);
    const found = {
      job,
      family,
      root,
      state,
      origin: {
        trajectory_id: item.trajectory_id,
        execution_id: item.execution_id,
      },
    };
    if (
      path.basename(workspaceTrajectoryDir(root)) !== item.trajectory_id ||
      !state.jobs?.some((j) => j.id === job.id && recoveryRevision(j) === summary.revision)
    )
      return denyLaunch('workspace_mismatch');
    if (job.status !== item.status || !recoveryJobExited(job, probe))
      return denyLaunch('exit_unverified');
    if (descendants.some((child) => !executionExited(child, probe)))
      return denyLaunch('descendant_pending');
    const plan = planFor(found, {}, { probe });
    if (!plan.ok) {
      if (!['missing_session', 'resume_unsupported'].includes(plan.reason))
        return denyLaunch(plan.reason);
      actions.continue = plan.reason;
    }
  } catch {
    return denyLaunch('state_unavailable');
  }
  return evidence;
}
