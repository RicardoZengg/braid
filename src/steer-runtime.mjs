import { setTimeout as sleep } from 'node:timers/promises';
import { DEFAULT_CANCEL_GRACE_MS } from './cli-args.mjs';
import { requestAndSignal } from './commands/cancel-tree.mjs';
import { isSameDirPath } from './config.mjs';
import { dispatchContinue } from './dispatch-service.mjs';
import { gitBranch } from './envelope.mjs';
import { completedExecution, sameWorker, treeCleanupReason } from './job-store.mjs';
import { invokeNativeDispatchOp } from './native-core.mjs';
import { createAsyncExitProbe } from './process-tree.mjs';
import { resolveFamilyTrajectories } from './repo-family.mjs';
import {
  advanceSteer,
  claimSteer,
  executionExited,
  locateSteer,
  matchesSource,
  planFor,
  readSteerReceipt,
  recheckSteer,
  steerDescendants,
} from './steer.mjs';

export function steerRoots(root) {
  return resolveFamilyTrajectories(root).map((entry) => entry.workspace_root);
}

function advance(ctx, from, patch) {
  const result = advanceSteer(ctx, from, patch);
  if (!result) throw new Error('Steer operation changed');
  return result;
}

function stop(ctx, reason, noEffect = ctx.method === 'continue') {
  return advance(ctx, ['registered', 'waiting_exit', 'verifying'], {
    progress: 'stopped',
    reason,
    no_effect: noEffect,
  });
}

// 只有明确关联本次请求的确认才可落盘。超时不撤销请求，也不切换到取消路径。
async function inject(ctx, { native, timeoutMs = 3000 }) {
  if (!native?.inject || !native?.query) return stop(ctx, 'native_unavailable', true);
  const { operationId, executionId, trajectoryId, jobId, prompt } = ctx.request;
  const key = { operationId, executionId, trajectoryId, jobId };
  function accept(reply) {
    if (
      reply?.operationId !== operationId ||
      reply.executionId !== executionId ||
      (reply.jobId !== undefined && reply.jobId !== jobId) ||
      (reply.trajectoryId !== undefined && reply.trajectoryId !== trajectoryId)
    )
      return null;
    const patch =
      reply.status === 'accepted'
        ? { progress: 'injected', reason: null }
        : reply.status === 'rejected'
          ? { progress: 'stopped', reason: 'native_rejected', no_effect: true }
          : null;
    return patch && advanceSteer(ctx, ['registered', 'unknown'], patch);
  }
  for (const send of [() => native.inject({ ...key, prompt }), () => native.query(key)]) {
    let timer;
    try {
      const result = await Promise.race([
        Promise.resolve().then(send).then(accept),
        new Promise((resolve) => {
          timer = setTimeout(resolve, timeoutMs, null);
        }),
      ]);
      if (result) return result;
    } catch {
      // 连接中断并非拒绝，仍可按同一请求查询。
    } finally {
      clearTimeout(timer);
    }
  }
  return (
    advanceSteer(ctx, ['registered'], { progress: 'unknown', reason: 'native_unverified' }) ||
    readSteerReceipt(ctx.scope, ctx.request)
  );
}

function exitBarrier(found, probe, known) {
  const descendants = steerDescendants(found);
  for (const prior of known) {
    if (
      !descendants.some(
        (child) =>
          sameWorker(child, prior) &&
          child.execution_started_at === prior.execution_started_at &&
          child.target_pid === prior.target_pid &&
          child.target_identity?.pid === prior.target_identity?.pid &&
          child.target_identity?.born === prior.target_identity?.born
      )
    )
      return 'descendant_changed';
  }
  for (const child of descendants) {
    if (!known.some((prior) => sameWorker(child, prior))) known.push(child);
  }
  for (const job of [found.job, ...descendants]) {
    const cleanup = job.status !== 'running' && treeCleanupReason(job);
    if (cleanup) return cleanup;
    if (!executionExited(job, probe)) {
      return job === found.job ? 'exit_unverified' : 'descendant_pending';
    }
  }
  return null;
}

function steerProbeJobs(found) {
  const { job, family = [] } = found;
  const seen = new Set([job]);
  const jobs = [job];
  for (const other of steerDescendants(found)) {
    if (other && !seen.has(other)) {
      seen.add(other);
      jobs.push(other);
    }
  }
  if (job.conversation_id) {
    for (const other of family) {
      if (
        other &&
        !seen.has(other) &&
        other.target === job.target &&
        other.conversation_id === job.conversation_id
      ) {
        seen.add(other);
        jobs.push(other);
      }
    }
  }
  return jobs.filter((job) => !completedExecution(job));
}

async function resume(ctx, options, branch, exitProbe = createAsyncExitProbe(options)) {
  const { scope, request, root, job } = ctx;
  const known = steerDescendants(ctx);
  const now = options.now ?? Date.now;
  const wait = options.sleep ?? sleep;
  const deadline = now() + (options.waitMs ?? DEFAULT_CANCEL_GRACE_MS);
  for (;;) {
    const found = locateSteer(scope, request);
    if (!found.job) return stop(ctx, found.reason);
    if (!matchesSource(ctx, found.job)) return stop(ctx, 'source_changed');
    // 退出等待按节流窗口异步刷新进程表，轮内共享快照。检查不会再次写入取消标记或发信号。
    const probe = await exitProbe.next({
      jobs: steerProbeJobs(found),
      deadlineAt: deadline,
    });
    const pending = exitBarrier(found, probe, known);
    if (!pending) break;
    if (now() >= deadline || !['exit_unverified', 'descendant_pending'].includes(pending))
      return stop(ctx, pending);
    await wait(Math.min(100, Math.max(0, deadline - now())));
  }
  advance(ctx, ['registered', 'waiting_exit'], { progress: 'verifying' });
  const verified = locateSteer(scope, request);
  if (!verified.job || !matchesSource(ctx, verified.job)) return stop(ctx, 'source_changed');
  const probe = await exitProbe.next({
    jobs: steerProbeJobs(verified),
    fresh: true,
  });
  const plan = planFor(verified, scope, { ...options, probe });
  if (plan.method !== 'continue') return stop(ctx, plan.reason || 'source_changed');
  const pending = exitBarrier(verified, probe, known);
  if (pending) return stop(ctx, pending);
  // 重新发现的轨迹不能扩大入口授权；有新成员时要求从新快照核验。
  const inScope = (member) => scope.roots.some((allowed) => isSameDirPath(allowed, member));
  if (steerRoots(root).some((member) => !inScope(member))) return stop(ctx, 'family_changed');
  if (gitBranch(job.cwd) !== branch) return stop(ctx, 'branch_changed');
  const changed = recheckSteer(ctx, verified);
  if (changed) return stop(ctx, changed);
  dispatchContinue({
    cwd: root,
    id: job.id,
    prompt: request.prompt,
    steer: { ctx, verified, exitVerifiedAt: new Date().toISOString() },
  });
  return { ...readSteerReceipt(scope, request), claimed: true };
}

export async function executeSteer(scope, request, options = {}) {
  const exitProbe = createAsyncExitProbe(options);
  const preLocated = !options.probe ? locateSteer(scope, request) : null;
  const claimProbe = preLocated?.job
    ? await exitProbe.next({
        jobs: steerProbeJobs(preLocated),
        fresh: true,
      })
    : options.probe;
  const { result, context: ctx } = claimSteer(scope, request, { ...options, probe: claimProbe });
  if (!result.claimed) return result;
  const { job, root, dir } = ctx;
  try {
    const receipt =
      (ctx.dispatch && invokeNativeDispatchOp('steer_execute', ctx.dispatch)) ?? result.receipt;
    if (receipt.progress !== 'registered' || receipt.method !== ctx.method)
      return readSteerReceipt(scope, request);
    const fresh = locateSteer(scope, ctx.request);
    if (!fresh.job || !matchesSource(ctx, fresh.job)) return stop(ctx, 'source_changed', true);
    const planProbe = await exitProbe.next({
      jobs: steerProbeJobs(fresh),
    });
    const plan = planFor(fresh, scope, { ...options, probe: planProbe });
    if (!plan.ok) return stop(ctx, plan.reason, true);
    if (receipt.method === 'native') {
      if (plan.method !== 'native') return stop(ctx, 'method_changed', true);
      return await inject(ctx, options);
    }
    const branch = gitBranch(job.cwd);
    if (plan.method !== 'continue') {
      if (
        ctx.method !== 'cancel_continue' ||
        plan.method !== 'cancel_continue' ||
        plan.worker_id !== ctx.request.confirmedWorkerId
      )
        return stop(ctx, 'method_changed', true);
      advance(ctx, ['registered'], { progress: 'waiting_exit' });
      const cancelProbe = await exitProbe.next({
        jobs: steerProbeJobs(fresh),
      });
      const canceled = requestAndSignal(job.id, root, {
        expected: job,
        trajectoryDir: dir,
        probe: cancelProbe,
        platform: options.platform,
        kill: options.kill,
        authorize: (current, state) =>
          matchesSource(ctx, current, state, 'waiting_exit') &&
          (current.status !== 'running' || !current.cancel_requested_at),
      });
      if (!canceled.ok) return stop(ctx, 'cancel_failed', Boolean(canceled.noEffect));
    }
    return await resume(ctx, options, branch, exitProbe);
  } catch {
    try {
      const unknown = advanceSteer(ctx, ['registered', 'waiting_exit', 'verifying'], {
        progress: 'unknown',
        reason: 'operation_unverified',
      });
      if (unknown) return unknown;
    } catch {
      /* 只读复查，不重发。 */
    }
    return readSteerReceipt(scope, ctx.request);
  }
}
