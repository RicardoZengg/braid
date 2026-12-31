import fs from 'node:fs';
import path from 'node:path';
import { invokeNativeRuntimeOp, resolveCoreBackend } from '../native-core.mjs';
import { workspaceTrajectoryDir } from '../config.mjs';
import {
  applyWorkerExit,
  completedExecution,
  inspectJob,
  loadTrajectoryJobs,
  repoRoot,
  sameExecution,
  sameTargetExecution,
  sameWorker,
  treeCleanupReason,
  updateTrajectoryState,
  workerGone,
} from '../job-store.mjs';
import { createAsyncExitProbe, createWorkerProbe, processTableAsync } from '../process-tree.mjs';
import { resolveFamilyTrajectories } from '../repo-family.mjs';
import { DEFAULT_CANCEL_GRACE_MS } from '../cli-args.mjs';
import { cancelStagedWorkflowCheckpoint } from '../flow/checkpoint.mjs';

function readJob(dir, id) {
  return loadTrajectoryJobs(dir, { strict: true }).find((j) => j.id === id);
}

// 等待过程中允许本轮补齐启动记录，已知的 worker 或目标不可换成另一轮。
function sameCancellationTarget(current, prior) {
  return (
    sameExecution(current, prior) &&
    (prior.pid == null || current.pid === prior.pid) &&
    (!prior.worker_identity ||
      (current.worker_identity?.pid === prior.worker_identity.pid &&
        current.worker_identity?.born === prior.worker_identity.born)) &&
    (!prior.worker_started_at || sameWorker(current, prior)) &&
    (prior.target_pid == null || current.target_pid === prior.target_pid) &&
    (!prior.execution_started_at || current.execution_started_at === prior.execution_started_at) &&
    (!prior.target_identity ||
      (current.target_identity?.pid === prior.target_identity.pid &&
        current.target_identity?.born === prior.target_identity.born))
  );
}

// Never authorize a signal from a cached list verdict.
export function terminateVerifiedWorker(job, opts = {}) {
  if (
    !job.worker_started_at ||
    !job.worker_identity ||
    (opts.platform ?? process.platform) === 'win32'
  )
    return;
  if (createWorkerProbe(opts)(job).state !== 'matched') return;
  if (opts.trajectoryDir) {
    const latest = readJob(opts.trajectoryDir, job.id);
    if (
      !sameCancellationTarget(latest, job) ||
      latest.status !== 'running' ||
      !latest.cancel_requested_at
    )
      return;
  }
  try {
    (opts.kill ?? process.kill)(job.pid, 'SIGTERM');
  } catch {}
}

export { unresolved as unresolvedJobProcesses };

function unresolved(job, check, probe) {
  const remaining = [];
  if (completedExecution(job)) return remaining;
  if (job.status === 'running' || (job.cancel_requested_at && job.pid && !workerGone(check))) {
    remaining.push({ id: job.id, state: check?.state, reason: check?.reason });
  }
  // A worker can exit before cleaning up its harness. Never adopt or signal it here.
  if (
    job.target_pid &&
    (workerGone(check) || job.status === 'crashed' || job.status === 'canceled')
  ) {
    const target = probe({
      pid: job.target_pid,
      worker_identity: job.target_identity,
      worker_started_at: job.execution_started_at,
    });
    if (!workerGone(target))
      remaining.push({ id: job.id + ':target', state: target.state, reason: target.reason });
  }
  // 退出回执与进程树清理是两份证据。旧任务没有这项记录，沿用原有复核逻辑。
  const reason = job.status !== 'running' && treeCleanupReason(job);
  if (reason) remaining.push({ id: job.id + ':tree', state: 'unknown', reason });
  return remaining;
}

export function requestSafeJobCancellation(id, root, opts = {}) {
  const dir = opts.trajectoryDir || workspaceTrajectoryDir(root);
  const prior = readJob(dir, id);
  if (!prior)
    return {
      ok: false,
      notFound: true,
      noEffect: true,
      status: null,
      error: `no job "${id}" in this repository`,
    };
  const stale = {
    ok: false,
    noEffect: true,
    status: prior.status,
    error: `Worker execution changed; recheck with braid observe ${id}.`,
  };
  if (opts.expected && !sameCancellationTarget(prior, opts.expected)) return stale;
  if (opts.authorize && (!sameWorker(prior, opts.expected) || !opts.authorize(prior))) return stale;
  const probe = opts.probe || createWorkerProbe(opts);
  const check =
    prior.status === 'running' || (prior.cancel_requested_at && !workerGone(prior.worker_check))
      ? probe(prior)
      : prior.worker_check;
  let changed = opts.registered?.has(id) ?? false;
  let job = prior;
  // Native registration has already checked and written the entire tree. Only a confirmed
  // worker exit still needs the host's locked sidecar/receipt settlement.
  if (prior.status === 'running' && (!opts.registered || workerGone(check))) {
    let error;
    updateTrajectoryState(
      dir,
      (state) => {
        job = state.jobs.find((j) => j.id === id);
        if (
          !sameCancellationTarget(job, prior) ||
          !sameWorker(job, prior) ||
          job.status !== 'running'
        )
          return null;
        if (
          opts.authorize &&
          (!opts.authorize(job, state) || (!workerGone(check) && check?.state !== 'matched'))
        ) {
          error = 'Worker no longer verified';
          return null;
        }
        if (workerGone(check)) {
          applyWorkerExit(job, check);
          changed = job.status === 'canceled';
          return job;
        }
        const view = inspectJob(job, () => check);
        if (view.status !== 'running') {
          job = { ...job, ...view };
          return null;
        }
        if (!job.spec_file) {
          error = 'job has no spec_file cancellation channel';
          return null;
        }
        if (job.cancel_requested_at && fs.existsSync(job.spec_file + '.cancel')) return null;
        job.cancel_requested_at ||= new Date().toISOString();
        fs.writeFileSync(
          job.spec_file + '.cancel',
          job.cancel_requested_at,
          opts.authorize ? { flag: 'wx' } : undefined
        );
        changed = true;
        return job;
      },
      { skipNull: true }
    );
    if (!sameCancellationTarget(job, prior)) return { ...stale, noEffect: !changed };
    if (error) return { ok: false, noEffect: !changed, status: job.status, error };
    if (!sameWorker(job, prior)) {
      // Startup can publish identity between probe and lock. Retry against fresh evidence once.
      if (opts.authorize || opts.retried) return { ...stale, noEffect: !changed };
      return requestSafeJobCancellation(id, root, {
        ...opts,
        expected: prior,
        probe: null,
        retried: true,
      });
    }
  }
  return {
    ok: true,
    changed,
    job,
    status: job.status,
    check,
    remaining: unresolved(job, check, probe),
  };
}

function scanTransitiveDescendants(rootId, root, { strict = false, trajectoryDir = null } = {}) {
  const entries = [];
  const readErrors = [];
  const family = trajectoryDir
    ? [{ trajectory_dir: trajectoryDir, workspace_root: root }]
    : resolveFamilyTrajectories(root);
  for (const entry of family) {
    try {
      for (const job of loadTrajectoryJobs(entry.trajectory_dir, { strict })) {
        if (job?.id) entries.push({ job, wsRoot: entry.workspace_root, dir: entry.trajectory_dir });
      }
    } catch (err) {
      readErrors.push({
        id: entry.workspace_root,
        error: `unreadable trajectory state (${err?.message || err})`,
      });
    }
  }
  return { descendants: selectDescendants(rootId, entries), readErrors };
}

export function selectDescendants(rootId, entries) {
  const visited = new Set([rootId]);
  for (let changed = true; changed;) {
    changed = false;
    for (const { job } of entries) {
      if (visited.has(job.id)) continue;
      if (visited.has(job.parent_job_id) || visited.has(job.flow_id)) {
        visited.add(job.id);
        changed = true;
      }
    }
  }
  visited.delete(rootId);
  return entries.filter(({ job }) => visited.has(job.id));
}

export function collectTransitiveDescendants(rootId, root = repoRoot()) {
  return scanTransitiveDescendants(rootId, root).descendants;
}

export function listRunningDescendants(rootId, root = repoRoot(), opts = {}) {
  const { descendants, readErrors } = scanTransitiveDescendants(rootId, root, opts);
  const probe = opts.probe || createWorkerProbe(opts);
  const running = descendants.filter(({ job }) => {
    const view = inspectJob(job, probe);
    const check = view.worker_check || job.worker_check || (job.cancel_requested_at && probe(job));
    return unresolved({ ...job, ...view }, check, probe).length > 0;
  });
  return { running, readErrors };
}

export function hasRunningDescendants(id, root = repoRoot()) {
  return listRunningDescendants(id, root).running.length > 0;
}

export function requestAndSignal(id, root, opts) {
  const res = requestSafeJobCancellation(id, root, opts);
  if (res.changed && res.status === 'running' && res.check?.state === 'matched')
    terminateVerifiedWorker(res.job, opts);
  return res;
}

export function cancelFlowDescendants(id, root = repoRoot(), opts = {}) {
  const canceled = [],
    failed = [],
    remaining = [];
  if (!id) return { canceled, failed, remaining };
  // 每次重试均从原轨迹核对父轮次，旧取消不能跨过重跑。
  const { descendants, readErrors } = scanTransitiveDescendants(id, root, {
    ...opts,
    strict: true,
  });
  failed.push(...readErrors);
  if (opts.expected) {
    const current = readJob(opts.trajectoryDir || workspaceTrajectoryDir(root), id);
    if (!sameCancellationTarget(current, opts.expected)) {
      failed.push({ id, error: 'Parent execution changed; recheck before canceling.' });
      return { canceled, failed, remaining };
    }
  }
  const probe = opts.probe || createWorkerProbe(opts);
  for (const { job, wsRoot, dir } of descendants) {
    if (
      job.status !== 'running' &&
      !job.cancel_requested_at &&
      !job.worker_check &&
      !job.target_pid &&
      !job.tree_cleanup
    )
      continue;
    try {
      const res = requestAndSignal(job.id, wsRoot, {
        ...opts,
        probe,
        expected: job,
        trajectoryDir: dir,
      });
      if (!res.ok) failed.push({ id: job.id, error: res.error });
      else {
        if (res.changed) canceled.push(job.id);
        remaining.push(...res.remaining);
      }
    } catch (err) {
      failed.push({ id: job.id, error: err.message });
    }
  }
  return { canceled, failed, remaining };
}

export async function settleFlowDescendants(
  id,
  root = repoRoot(),
  graceMs = DEFAULT_CANCEL_GRACE_MS,
  opts
) {
  const o = opts || {};
  const canceled = new Set();
  const now = o.now || Date.now;
  const sleep = o.sleep || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const deadline = now() + Math.max(0, graceMs);
  const exitProbe = createAsyncExitProbe(o);
  for (;;) {
    let jobs = null;
    try {
      const { descendants } = scanTransitiveDescendants(id, root, { ...o, strict: true });
      jobs = descendants.map((d) => d.job);
    } catch {}
    const probe = await exitProbe.next({ jobs, deadlineAt: deadline });
    const res = cancelFlowDescendants(id, root, { ...o, probe });
    for (const cid of res.canceled) canceled.add(cid);
    const remaining = res.remaining.map((item) => item.id);
    // 已写入终态的进程树清理失败无法通过轮询修复，仅在仍有未退出 worker/目标时继续等待。
    const hasRetryable = res.remaining.some((item) => !item.id.endsWith(':tree'));
    if (!remaining.length || !hasRetryable || res.failed.length || now() >= deadline)
      return {
        ok: !remaining.length && !res.failed.length,
        canceled: [...canceled],
        remaining,
        failed: res.failed,
      };
    await sleep(Math.min(80, Math.max(0, deadline - now())));
  }
}

export function cancelJobTree(id, root, opts = {}) {
  return cancelWithProbe(id, root, opts, opts.probe || createWorkerProbe(opts));
}

function registerTree(id, root, dir, opts) {
  if (resolveCoreBackend() === 'js') return null;
  // Never substitute OS evidence for an injected probe, clock, signal or authorization hook.
  if (Object.keys(opts).some((key) => !['trajectoryDir', 'expected', 'waitMs'].includes(key))) {
    return null;
  }
  const expected = opts.expected ?? readJob(dir, id);
  if (!expected || expected.id !== id) return null;
  const dirs = new Set([path.resolve(dir)]);
  if (!opts.trajectoryDir) {
    for (const entry of resolveFamilyTrajectories(root))
      dirs.add(path.resolve(entry.trajectory_dir));
  }
  try {
    return invokeNativeRuntimeOp('cancel_tree', { dirs: [...dirs], expected });
  } catch (err) {
    // Legacy layouts and contended locks may need the JS transaction. Never replay a marker
    // if any part of the tree could already have been committed.
    if (
      err.effect === 'not_applied' &&
      ['invalid_input', 'corrupt_state', 'execution_failed', 'not_found'].includes(err.category)
    )
      return null;
    throw err;
  }
}

function cancelWithProbe(id, root, opts, probe) {
  const dir = opts.trajectoryDir || workspaceTrajectoryDir(root);
  const registration = registerTree(id, root, dir, opts);
  if (registration) {
    opts = { ...opts, registered: new Set(registration.requested), expected: registration.job };
  }
  let res = requestAndSignal(id, root, { ...opts, probe, trajectoryDir: dir });
  if (!res.ok) return res;
  if (
    res.status === 'attention' &&
    res.job.target === 'flow' &&
    res.job.workflow?.phase === 'waiting_approval'
  ) {
    const canceled = cancelStagedWorkflowCheckpoint(id, root, {
      trajectoryDir: dir,
      expected: res.job,
    });
    if (!canceled.ok) return { ...res, ok: false, error: canceled.error };
    res = {
      ...res,
      changed: !canceled.already_terminal,
      status: canceled.status,
      job: readJob(dir, id),
      remaining: [],
    };
  }
  const children = cancelFlowDescendants(id, root, { ...opts, probe, expected: res.job });
  const { canceled: descendants, failed: descendantErrors } = children;
  const error = descendantErrors.map((e) => `${e.id}: ${e.error}`).join('; ');
  return {
    ...res,
    descendants,
    descendantErrors,
    remaining: [...res.remaining, ...children.remaining],
    ...(error ? { ok: false, error: `Failed to cancel descendant job(s): ${error}` } : {}),
  };
}

const DEFAULT_CANCEL_WAIT_MS =
  process.platform === 'win32' ? DEFAULT_CANCEL_GRACE_MS + 5_000 : DEFAULT_CANCEL_GRACE_MS;

// 只复核原执行，不写取消标记、不发信号、不递归取消其他任务。锁外探测，锁内核对同一快照。
export async function reconcileJobExit(dir, prior, probe, opts = {}) {
  if (!prior || (opts.expected && !sameTargetExecution(prior, opts.expected))) return null;
  const reason = treeCleanupReason(prior);
  // A PID snapshot cannot reconstruct a Job member whose intermediate parent already exited.
  if (reason === 'job_exit_unconfirmed') return null;
  if (!reason && prior.status !== 'running') return null;
  const check = probe(prior);
  if (!workerGone(check)) return null;
  if (reason) {
    if (
      prior.tree_cleanup.confirmed !== false ||
      !Number.isSafeInteger(prior.target_pid) ||
      prior.target_pid <= 1 ||
      !prior.execution_started_at
    )
      return null;
    const descendants = prior.tree_cleanup.descendants ?? [];
    if (!Array.isArray(descendants)) return null;
    const target = {
      pid: prior.target_pid,
      worker_identity: prior.target_identity,
      worker_started_at: prior.execution_started_at,
    };
    if (
      !workerGone(probe(target)) ||
      descendants.some((row) => !row || !workerGone(probe({ pid: row.pid, worker_identity: row })))
    )
      return null;
    const snapshot = await (opts.cleanupTable ?? processTableAsync)({
      detailed: true,
      purpose: 'cleanup',
    });
    if (
      snapshot?.status !== 'success' ||
      !snapshot.rows?.length ||
      snapshot.exit_confirmed === false
    )
      return null;
    const parents = new Set([prior.target_pid, ...descendants.map((row) => row.pid)]);
    if (snapshot.rows.some((row) => parents.has(row.parent) || row.group === prior.target_pid))
      return null;
  }
  return updateTrajectoryState(
    dir,
    (state) => {
      const current = state.jobs.find((entry) => entry.id === prior.id);
      if (
        !sameTargetExecution(current, prior) ||
        current.status !== prior.status ||
        current.cancel_requested_at !== prior.cancel_requested_at ||
        (opts.authorize && !opts.authorize(current, state))
      )
        return null;
      applyWorkerExit(current, check);
      if (reason) {
        current.tree_cleanup = {
          confirmed: true,
          reason: 'rechecked',
          previous_reason: reason,
          checked_at: new Date().toISOString(),
        };
        if (current.reason === 'incomplete_teardown') current.reason = 'cleanup_rechecked';
      }
      return current;
    },
    { skipNull: true }
  );
}

// CLI, sidebar and legacy trajectories share the same exit barrier and diagnostics.
export async function cancelAndWait(id, root, opts = {}) {
  const {
    waitMs = DEFAULT_CANCEL_WAIT_MS,
    now = Date.now,
    sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  } = opts;
  const dir = opts.trajectoryDir || workspaceTrajectoryDir(root);
  const exitProbe = createAsyncExitProbe(opts);
  let initialJobs = null;
  try {
    const cur = readJob(dir, id);
    const { descendants } = scanTransitiveDescendants(id, root, { ...opts, strict: true });
    initialJobs = [cur, ...descendants.map((d) => d.job)].filter(Boolean);
  } catch {}
  const initialProbe = await exitProbe.next({
    jobs: initialJobs,
    fresh: true,
  });
  const prior = initialJobs?.find((job) => job.id === id);
  if (opts.reconcileOnly || treeCleanupReason(prior || {})) {
    const reconciled = await reconcileJobExit(dir, prior, initialProbe, opts);
    if (opts.reconcileOnly)
      return {
        ok: Boolean(reconciled),
        job_id: id,
        status: reconciled?.status ?? prior?.status,
        ...(!reconciled && { error: 'Process exit unconfirmed or execution changed.' }),
      };
  }
  const deadline = now() + Math.max(0, waitMs);
  let res = cancelWithProbe(id, root, opts, initialProbe);
  const initial = res;
  // 已写入终态的清理失败无法通过轮询 PID 修复。仍有 worker 或目标待核实时才继续等待。
  while (res.ok && res.remaining.some((item) => !item.id.endsWith(':tree')) && now() < deadline) {
    await sleep(Math.min(100, Math.max(0, deadline - now())));
    if (!opts.authorize) {
      let jobs = null;
      try {
        const cur = readJob(dir, id);
        const { descendants } = scanTransitiveDescendants(id, root, { ...opts, strict: true });
        jobs = [cur, ...descendants.map((d) => d.job)].filter(Boolean);
      } catch {}
      const probe = await exitProbe.next({ jobs, deadlineAt: deadline });
      res = cancelWithProbe(id, root, { ...opts, expected: res.job }, probe);
      continue;
    }
    // 写入取消标记后原快照必然变化。只观察同一执行退出，不再提交或发送信号。
    const current = readJob(dir, id);
    if (!sameCancellationTarget(current, res.job)) {
      return { ok: false, job_id: id, status: null, message: 'Worker execution changed.' };
    }
    const { descendants, readErrors } = scanTransitiveDescendants(id, root, {
      ...opts,
      strict: true,
    });
    const probe = await exitProbe.next({
      jobs: [current, ...descendants.map((d) => d.job)],
      deadlineAt: deadline,
    });
    const view = inspectJob(current, probe);
    if (readErrors.length)
      return { ok: false, job_id: id, status: view.status, message: 'Cannot verify descendants.' };
    const check = view.worker_check || probe(current);
    const running = descendants.filter(({ job }) => {
      const childView = inspectJob(job, probe);
      const childCheck =
        childView.worker_check || job.worker_check || (job.cancel_requested_at && probe(job));
      return unresolved({ ...job, ...childView }, childCheck, probe).length > 0;
    });
    res = {
      ...res,
      job: current,
      status: view.status,
      check,
      remaining: [
        ...unresolved({ ...current, ...view }, check, probe),
        ...running.map(({ job }) => ({
          id: job.id,
          state: 'running',
          reason: 'descendant_pending',
        })),
      ],
    };
  }
  const { status, remaining = [] } = res;
  const base = { job_id: id, status };
  if (!res.ok) return { ...base, ok: false, message: res.error };
  if (remaining.length) {
    const pending = remaining.map((x) => `${x.id} (${x.state}: ${x.reason})`).join(', ');
    return {
      ...base,
      ok: false,
      cancel_requested: Boolean(res.job.cancel_requested_at || initial.descendants.length),
      remaining,
      message:
        'Cancellation requested; worker or descendants still running or unverified: ' +
        `${pending}. Recheck with braid observe ${id}.`,
    };
  }
  const changed = initial.changed || initial.status === 'running';
  const reused = res.check?.state === 'reused' ? ' Original worker exited; PID reused.' : '';
  let message = `Job ${id} is not running (status: ${status}).`;
  if (changed && status === 'canceled') message = `Canceled job ${id} (pid ${initial.job.pid}).`;
  else if (changed) message = `Cancellation raced with ${status}; inspect braid observe ${id}.`;
  else if (initial.descendants.length)
    message = `Canceled running descendants of job ${id} (job status: ${status}).`;
  return { ...base, ok: !changed || status === 'canceled', message: message + reused };
}

export function cancelTrajectoryJobTree(trajectoryDir, id, opts = {}) {
  return cancelAndWait(id, null, { ...opts, trajectoryDir });
}
