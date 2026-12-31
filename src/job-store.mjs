import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { braidHomeDir, loadEffectiveConfig, workspaceTrajectoryDir } from './config.mjs';
import { sh } from './envelope.mjs';
import { cleanJobArtifacts, planArtifactCleanup } from './job-artifacts.mjs';
import {
  invokeNativeReadonlyQuery,
  invokeNativeStateOp,
  resolveCoreBackend,
} from './native-core.mjs';
import { registerRepoTrajectory, resolveFamilyTrajectories } from './repo-family.mjs';
import { createWorkerProbe } from './process-tree.mjs';
import {
  stateLockHeld,
  nativeStateLockHeld,
  fileExistsRetry,
  readTextRetry,
  replaceFile,
  withStoreLock,
} from './state-lock.mjs';
import { atomicJSON } from './stream-worker.mjs';
import { die, DEFAULT_MAX_RETAINED_DAYS, MAX_RETAINED_JOBS } from './cli-args.mjs';

const TERMINAL_STATUSES = new Set(['done', 'canceled', 'error', 'crashed', 'attention']);
const repoRootCache = new Map();

function findGitToplevelFast(cwd) {
  if (process.env.GIT_DIR || process.env.GIT_WORK_TREE) return null;
  const abs = path.resolve(cwd);
  if (!fs.existsSync(abs)) return path.normalize(abs);
  let dir = abs;
  for (;;) {
    if (path.basename(dir) === '.git') return null;
    if (fs.existsSync(path.join(dir, '.git'))) return path.normalize(dir);
    const parent = path.dirname(dir);
    if (parent === dir) return path.normalize(abs);
    dir = parent;
  }
}

export function repoRoot(cwd = process.cwd()) {
  if (repoRootCache.has(cwd)) return repoRootCache.get(cwd);
  // Walking up for `.git` avoids ~70–90ms Windows `git.exe` spawns on every cold trajectory read.
  let root = findGitToplevelFast(cwd);
  if (!root) {
    const r = sh('git', ['rev-parse', '--show-toplevel'], { cwd });
    root = r.code === 0 && r.out ? path.normalize(r.out) : path.resolve(cwd);
  }
  repoRootCache.set(cwd, root);
  return root;
}

/**
 * Out-of-workspace trajectory & state directory (`~/.braid/trajectories/<slug>-<sha256_16>/`).
 * Keeps user repositories 100% clean while preserving state and raw delegation trajectories.
 */
export function workspaceStateDir(root = repoRoot()) {
  const dir = workspaceTrajectoryDir(root);
  fs.mkdirSync(path.join(dir, 'jobs'), { recursive: true });
  return dir;
}

function stateFilePath(root = repoRoot(), { create = true } = {}) {
  // Read paths must not create `~/.braid/trajectories/<slug>/` just by looking.
  const dir = create ? workspaceStateDir(root) : workspaceTrajectoryDir(root);
  return path.join(dir, 'state.json');
}

function lockDirPath(root = repoRoot()) {
  return path.join(workspaceStateDir(root), 'state.lock');
}

export function readStateText(file) {
  // Keep the host retry/error contract on locked reads and oversized snapshots.
  if (!stateLockHeld() && resolveCoreBackend() !== 'js') {
    try {
      const result = invokeNativeStateOp('state_read', {
        dir: path.resolve(path.dirname(file)),
        raw: true,
      });
      if (result?.missing) return null;
      if (result?.raw != null) return result.raw;
    } catch (err) {
      if (err.category !== 'execution_failed' && err.category !== 'corrupt_state') throw err;
    }
  }
  return readTextRetry(file);
}

function loadStateFile(file) {
  let raw;
  try {
    raw = readStateText(file);
    if (raw === null) return { jobs: [], sessions: {} };
  } catch (error) {
    if (error?.code === 'ENOENT') return { jobs: [], sessions: {} };
    throw error;
  }
  const parsed = JSON.parse(raw);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Invalid braid state file: ${file}`);
  }
  return parsed;
}

export function loadState(root = repoRoot()) {
  return loadStateFile(stateFilePath(root, { create: false }));
}

export function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

export function currentExecution(job, value) {
  return (value?.execution_seq ?? 1) === (job.workflow?.execution_seq ?? 1) ? value : null;
}

export function readFinalStatusMeta(job) {
  if (!job?.result_file) return null;
  try {
    return currentExecution(job, JSON.parse(readTextRetry(job.result_file + '.status.json')));
  } catch {
    return null;
  }
}

// Flow 重跑复用结果文件路径，旧正文只能在本轮终态元数据发布后读取。
export function hasCurrentResult(job) {
  if (
    resolveCoreBackend() !== 'js' &&
    typeof job?.id === 'string' &&
    typeof job?.target === 'string' &&
    typeof job?.status === 'string'
  ) {
    const { id, target, status, result_file = null, workflow = null } = job;
    const facts = { result_exists: Boolean(result_file && fileExistsRetry(result_file)) };
    if (workflow && result_file && fileExistsRetry(result_file + '.status.json')) {
      facts.final = readFinalStatusMeta(job);
    }
    const decision = invokeNativeReadonlyQuery('query.result', {
      job: { id, target, status, result_file, workflow },
      facts,
    });
    if (decision !== null) return decision.result_available === true;
  }
  if (!job.result_file || !fileExistsRetry(job.result_file)) return false;
  if (!job.workflow) return true;
  if (job.status === 'running') return false;
  const final = readFinalStatusMeta(job);
  if (final) return TERMINAL_STATUSES.has(final.status) && final.status === job.status;
  return (
    (job.workflow.execution_seq ?? 1) === 1 && !fileExistsRetry(job.result_file + '.status.json')
  );
}

function cancelMarker(job) {
  if (job.cancel_requested_at || !job.spec_file) return job.cancel_requested_at;
  // 标记先于 state.json 落盘；只接受本轮派发以后的时间戳。
  try {
    const stamp = readTextRetry(job.spec_file + '.cancel').trim();
    const start = job.workflow?.execution_seq > 1 ? job.execution_started_at : job.started_at;
    if (Date.parse(stamp) >= Date.parse(start)) return stamp;
  } catch (error) {
    if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
  }
}

export function sameExecution(job, prior) {
  return Boolean(
    job &&
    prior &&
    job.id === prior.id &&
    job.started_at === prior.started_at &&
    job.spec_file === prior.spec_file &&
    (job.workflow?.execution_seq ?? 1) === (prior.workflow?.execution_seq ?? 1)
  );
}

export function sameWorker(job, prior) {
  return (
    sameExecution(job, prior) &&
    job.pid === prior.pid &&
    job.worker_started_at === prior.worker_started_at &&
    job.worker_identity?.pid === prior.worker_identity?.pid &&
    job.worker_identity?.linux_start === prior.worker_identity?.linux_start &&
    job.worker_identity?.born === prior.worker_identity?.born
  );
}

// 同一个 worker 的启动登记、身份补写和清理回执只能依次推进。普通任务没有独立的轮次号。
export function sameTargetExecution(job, prior) {
  return (
    sameWorker(job, prior) &&
    job.target_pid === prior.target_pid &&
    job.execution_started_at === prior.execution_started_at &&
    job.hard_deadline_at === prior.hard_deadline_at &&
    job.target_identity?.pid === prior.target_identity?.pid &&
    job.target_identity?.linux_start === prior.target_identity?.linux_start &&
    job.target_identity?.born === prior.target_identity?.born &&
    job.target_identity?.parent === prior.target_identity?.parent &&
    job.tree_cleanup?.confirmed === prior.tree_cleanup?.confirmed &&
    JSON.stringify(job.tree_cleanup?.descendants) ===
      JSON.stringify(prior.tree_cleanup?.descendants) &&
    job.tree_cleanup?.reason === prior.tree_cleanup?.reason
  );
}

// 旧记录没有清理回执，仍由调用方核验 worker 和目标。新记录必须明确确认。
export function treeCleanupReason(job) {
  const receipt = job.tree_cleanup;
  if (receipt == null || receipt.confirmed === true) return null;
  return typeof receipt.reason === 'string' && /^[a-z][a-z0-9_]{0,63}$/u.test(receipt.reason)
    ? receipt.reason
    : 'cleanup_unconfirmed';
}

export function workerGone(check) {
  return check?.state === 'exited' || check?.state === 'reused';
}

// 正常交付时目标已经退出，worker 还可能在补投。旧记录没有清理字段。
export function completedExecution(job) {
  return (
    job.status === 'done' &&
    !job.cancel_requested_at &&
    job.reason !== 'incomplete_teardown' &&
    !treeCleanupReason(job)
  );
}

// .status.json 先于 state.json 写入。仅在 worker 已退出时允许用它补全丢失的提交。
export function settledInState(job, view) {
  return job.status !== 'running' || workerGone(view?.worker_check) || !job.pid;
}

// Read-only projection. Never query the OS process table from a locked mutation or prune.
export function inspectJob(job, probe) {
  if (TERMINAL_STATUSES.has(job.status)) return { status: job.status };
  const check =
    typeof probe === 'function'
      ? probe
      : createWorkerProbe(stateLockHeld() ? { table: () => null } : {});
  const worker_check = check(job);
  const gone = workerGone(worker_check);
  const final = readFinalStatusMeta(job);
  // Flow publishes its report before committing the checkpoint. Do not release wait early.
  if (
    TERMINAL_STATUSES.has(final?.status) &&
    (!job.workflow || gone || (!job.pid && !job.workflow.resume_claim_token))
  ) {
    return {
      status: final.status,
      reason: final.reason,
      finished_at: final.finished_at,
      worker_check,
    };
  }
  if (!job.pid && !job.spec_file && fileExistsRetry(job.result_file))
    return { status: 'done', worker_check };
  if (!gone) return { status: 'running', worker_check };
  const cancel_requested_at = cancelMarker(job);
  if (cancel_requested_at)
    return { status: 'canceled', reason: 'canceled', cancel_requested_at, worker_check };
  if (job.workflow?.phase === 'waiting_approval')
    return { status: 'attention', reason: 'waiting_approval', worker_check };
  if (!job.spec_file && fileExistsRetry(job.result_file)) return { status: 'done', worker_check };
  return { status: 'crashed', reason: 'worker_crashed', worker_check };
}

// Caller either received the child exit event or revalidated the exact record under the lock.
export function applyWorkerExit(job, check) {
  if (job.status === 'running') {
    const view = inspectJob(job, () => check);
    const final = readFinalStatusMeta(job);
    if (TERMINAL_STATUSES.has(final?.status)) {
      for (const key of [
        'status',
        'reason',
        'finished_at',
        'failure_certainty',
        'warnings',
        'native',
        'verification',
      ]) {
        if (Object.hasOwn(final, key)) job[key] = final[key];
      }
    } else {
      job.status = view.status;
      job.reason = view.reason;
      if (view.cancel_requested_at) job.cancel_requested_at = view.cancel_requested_at;
    }
    job.finished_at ||= new Date().toISOString();
    job.worker_check = check;
  }
  for (const receipt of job.callback_receipts || []) {
    if (!currentExecution(job, receipt) || receipt.status !== 'pending') continue;
    receipt.status = 'unknown';
    receipt.error = 'Delivery interrupted. Verify with the receiver.';
  }
  return job;
}

export function recoverWorkerExit(id, root, pid, executionSeq, prior) {
  return updateTrajectoryState(
    workspaceStateDir(root),
    (state) => {
      const job = state.jobs.find((item) => item.id === id);
      if (
        !job ||
        job.pid !== pid ||
        (job.workflow?.execution_seq ?? 1) !== executionSeq ||
        (prior && !sameWorker(job, prior))
      )
        return null;
      return applyWorkerExit(job, {
        state: 'exited',
        reason: 'exit_notification',
        checked_at: new Date().toISOString(),
      });
    },
    { skipNull: true }
  );
}

export function liveJobStatus(job, probe) {
  return inspectJob(job, probe).status;
}

export function currentCallbacks(job) {
  return Array.isArray(job.callback_receipts)
    ? job.callback_receipts.filter((r) => currentExecution(job, r))
    : [];
}

export function jobMonitor(job) {
  const worker = job.worker_check;
  const report = job.report_reinject;
  const callbacks = currentCallbacks(job).map(({ kind, status, outcome_unknown }) => ({
    kind,
    status: outcome_unknown ? 'unknown' : status,
    retryable: status === 'failed' && !outcome_unknown,
  }));
  return {
    execution_seq: job.workflow?.execution_seq ?? 1,
    worker_started_at: job.worker_started_at ?? null,
    ...(worker ? { worker_check: worker } : {}),
    ...(job.cancel_requested_at ? { cancel_requested_at: job.cancel_requested_at } : {}),
    ...(worker?.state === 'unknown'
      ? {
          next_step:
            'Identity unverified; no signal authorized. Recheck with braid observe ' + job.id,
        }
      : {}),
    ...(report || callbacks.length
      ? { delivery: { report: report?.status ?? null, callbacks } }
      : {}),
  };
}

export function refreshJobs(state, probe = createWorkerProbe()) {
  for (const job of state.jobs || []) Object.assign(job, inspectJob(job, probe));
}

function terminalCompletedMs(job) {
  const direct = Date.parse(job.finished_at || '');
  if (Number.isFinite(direct)) return direct;
  const final = readFinalStatusMeta(job);
  const fromStatus = Date.parse(final?.finished_at || '');
  if (Number.isFinite(fromStatus)) return fromStatus;
  const start = Date.parse(job.started_at || '');
  return Number.isFinite(start) ? start : 0;
}

function terminalCompletedSeq(job) {
  if (Number.isInteger(job.completed_seq)) return job.completed_seq;
  if (!TERMINAL_STATUSES.has(job.status) && readFinalStatusMeta(job)) {
    return Number.MAX_SAFE_INTEGER;
  }
  return 0;
}

function resolveMaxRetainedJobs(root) {
  try {
    const n = loadEffectiveConfig({ workspaceRoot: root }).config?.maxRetainedJobs;
    if (Number.isInteger(n) && n >= 1) return n;
  } catch {}
  return MAX_RETAINED_JOBS;
}

function resolveMaxRetainedDays(root) {
  try {
    const n = loadEffectiveConfig({ workspaceRoot: root }).config?.maxRetainedDays;
    // 0 is a legal "off" value here, so it must not be swallowed by a `|| 5` fallback.
    if (Number.isInteger(n) && n >= 0) return n;
  } catch {}
  return DEFAULT_MAX_RETAINED_DAYS;
}

export function collectActiveFlowIds(jobs) {
  const activeFlowIds = new Set();
  for (const job of Array.isArray(jobs) ? jobs : []) {
    const p = job?.workflow?.phase;
    if (job?.id && (p === 'running' || p === 'waiting_approval')) activeFlowIds.add(job.id);
  }
  return activeFlowIds;
}

export function isJobProtectedFromPrune(job, activeFlowIds = new Set()) {
  if (!job) return false;
  if (job.status === 'running' || liveJobStatus(job) === 'running') return true;
  if (job.archived_at) return true;
  const wfPhase = job.workflow?.phase;
  if (wfPhase && wfPhase !== 'done' && wfPhase !== 'failed') return true;
  if (job.workflow_task?.flow_id && activeFlowIds.has(job.workflow_task.flow_id)) return true;
  if (job.parent_job_id && activeFlowIds.has(job.parent_job_id)) return true;
  return false;
}

// A multi-turn thread shares one fate: an archived, running or recent turn pins every sibling
// turn, so the age sweep never splits a conversation apart.
const THREAD_LINK_FIELDS = ['continued_from', 'handed_off_from', 'restarted_from', 'parent_job_id'];

function collectThreadRoots(jobs) {
  const parent = new Map(jobs.map((job) => [job.id, job.id]));
  const rootOf = (id) => {
    let cur = id;
    while (parent.get(cur) !== cur) cur = parent.get(cur);
    return cur;
  };
  const union = (a, b) => {
    const ra = rootOf(a);
    const rb = rootOf(b);
    if (ra !== rb) parent.set(ra, rb);
  };
  const firstOfKey = new Map();
  for (const job of jobs) {
    for (const field of THREAD_LINK_FIELDS) {
      const from = job[field];
      if (from && parent.has(from)) union(job.id, from);
    }
    const keys = [
      job.thread_id ? `tid:${job.thread_id}` : '',
      job.conversation_id ? `conv:${job.target}:${job.conversation_id}` : '',
    ];
    for (const key of keys) {
      if (!key) continue;
      const first = firstOfKey.get(key);
      if (first) union(job.id, first);
      else firstOfKey.set(key, job.id);
    }
  }
  return rootOf;
}

function expiredJobIds(jobs, maxRetainedDays, nowMs, rootOf) {
  const cutoffMs = nowMs - maxRetainedDays * 86_400_000;
  const activeFlowIds = collectActiveFlowIds(jobs);
  const pinned = new Set();
  const newestMs = new Map();
  for (const job of jobs) {
    const root = rootOf(job.id);
    if (isJobProtectedFromPrune(job, activeFlowIds)) pinned.add(root);
    const ms = terminalCompletedMs(job);
    const prev = newestMs.get(root);
    if (prev === undefined || ms > prev) newestMs.set(root, ms);
  }
  const expired = new Set();
  for (const job of jobs) {
    const root = rootOf(job.id);
    const newest = newestMs.get(root);
    // A thread with no readable timestamp has an unknown age: only count-pruning touches it.
    if (newest > 0 && newest < cutoffMs && !pinned.has(root)) expired.add(job.id);
  }
  return expired;
}

function pruneOldJobs(
  jobs,
  maxRetained = MAX_RETAINED_JOBS,
  maxRetainedDays = DEFAULT_MAX_RETAINED_DAYS,
  nowMs = Date.now()
) {
  if (!Array.isArray(jobs)) return [];
  if (jobs.length && resolveCoreBackend() !== 'js') {
    const result = invokeNativeStateOp('retention_prune', {
      jobs: JSON.parse(JSON.stringify(jobs)),
      config: { maxRetainedJobs: maxRetained, maxRetainedDays },
      now: nowMs,
    });
    if (result) {
      const removed = new Set(result.matched_ids);
      return removed.size ? jobs.filter((job) => !removed.has(job.id)) : jobs;
    }
  }
  let kept = jobs;
  if (maxRetainedDays > 0 && kept.length > 0) {
    const expired = expiredJobIds(kept, maxRetainedDays, nowMs, collectThreadRoots(kept));
    if (expired.size > 0) {
      kept = kept.filter((job) => !expired.has(job.id));
    }
  }
  const activeFlowIds = collectActiveFlowIds(kept);
  const rootOf = collectThreadRoots(kept);
  const pinned = new Set(
    kept.filter((job) => isJobProtectedFromPrune(job, activeFlowIds)).map((job) => rootOf(job.id))
  );
  const terminal = [];
  for (let i = 0; i < kept.length; i++) {
    if (!pinned.has(rootOf(kept[i].id))) {
      terminal.push({
        job: kept[i],
        idx: i,
        completedMs: terminalCompletedMs(kept[i]),
        seq: terminalCompletedSeq(kept[i]),
      });
    }
  }
  if (terminal.length <= maxRetained) return kept;
  terminal.sort((a, b) => a.completedMs - b.completedMs || a.seq - b.seq || a.idx - b.idx);
  const evictable = terminal.slice(0, terminal.length - maxRetained).map((e) => e.job);
  const evictedIds = new Set(evictable.map((j) => j.id));
  return kept.filter((j) => !evictedIds.has(j.id));
}

function writeStateFile(file, state, mutation) {
  const data = JSON.stringify(state, null, 2) + '\n';
  // A pending cleanup is published by the host that owns the bigint lstat
  // evidence. No unlink is allowed until its final rename succeeds.
  if (!state.pending_artifacts?.length) {
    const saved = mutation
      ? invokeNativeStateOp(mutation.operation, {
          dir: path.resolve(path.dirname(file)),
          id: mutation.id,
          snapshot: data,
        })
      : invokeNativeStateOp('atomic_write', { file: path.resolve(file), data });
    if (saved) return;
  }
  const tmp = `${file}.tmp-${process.pid}`;
  try {
    fs.writeFileSync(tmp, data);
    replaceFile(tmp, file);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

// 计划和记录删除一起落盘。持锁完成清理，崩溃后 doctor 可从已提交状态安全重试。
function commitState(file, state, before, mutation) {
  const kept = new Set(state.jobs.map((job) => job.id));
  const removed = before.filter((job) => !kept.has(job.id));
  for (const job of removed) delete state.sessions[job.id];
  if (removed.length && state.pending_followups) {
    state.pending_followups = state.pending_followups.filter((item) => kept.has(item.job_id));
  }
  if (removed.length && Array.isArray(state.steer_receipts)) {
    const deleted = new Set(removed.map((job) => job.id));
    state.steer_receipts = state.steer_receipts.filter((row) => !deleted.has(row?.job_id));
  }
  const dir = path.dirname(file);
  const plan = removed.length ? planArtifactCleanup(dir, removed) : [];
  if (plan.length) state.pending_artifacts = [...(state.pending_artifacts || []), ...plan];
  writeStateFile(file, state, mutation && kept.has(mutation.id) ? mutation : null);
  if (plan.length) settleArtifacts(file, state);
}

export function settleArtifacts(file, state, dryRun = false) {
  const plan = state.pending_artifacts;
  const report = cleanJobArtifacts(path.dirname(file), state.jobs, plan, dryRun);
  if (!dryRun && report.failed.length !== plan.length) {
    if (report.failed.length) state.pending_artifacts = report.failed;
    else delete state.pending_artifacts;
    // 删除已提交，记账失败时保留磁盘上的原始计划，下次按身份重新核对。
    try {
      writeStateFile(file, state);
    } catch (error) {
      process.stderr.write(`braid warning: pending artifact cleanup: ${error.message}\n`);
    }
  }
  return report;
}

export function artifactFileIds(dir, plan) {
  const jobs = path.resolve(dir, 'jobs');
  if (!fs.lstatSync(jobs, { throwIfNoEntry: false })?.isDirectory()) return [];
  const ids = [];
  for (const row of plan) {
    if (
      typeof row?.name !== 'string' ||
      /[/\\:\0]/u.test(row.name) ||
      path.basename(row.name) !== row.name
    )
      continue;
    const file = path.join(jobs, row.name);
    try {
      const s = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
      if (s?.isFile())
        ids.push([file, [s.dev, s.ino, s.birthtimeNs, s.mtimeNs, s.ctimeNs, s.size].join(':')]);
    } catch {} // Missing proof is never permission to unlink.
  }
  return ids;
}

export function nativeCleanup(operation, dir, jobs, options) {
  if (resolveCoreBackend() === 'js') return null;
  const home = path.resolve(braidHomeDir());
  const name = path.basename(dir);
  if (path.resolve(dir) !== path.join(home, 'trajectories', name)) return null;
  const fileIds = planArtifactCleanup(dir, jobs).map(({ name, identity }) => [
    path.resolve(dir, 'jobs', name),
    identity,
  ]);
  return invokeNativeStateOp(operation, { home, name, fileIds, ...options });
}

export function retryArtifactCleanup(dir, { dryRun = false } = {}) {
  const file = path.join(dir, 'state.json');
  if (
    resolveCoreBackend() !== 'js' &&
    path.dirname(path.resolve(dir)) === path.resolve(braidHomeDir(), 'trajectories')
  ) {
    const pending = loadStateFile(file).pending_artifacts;
    if (!Array.isArray(pending) || !pending.length) return null;
    const result = invokeNativeStateOp('artifact_cleanup', {
      home: path.resolve(braidHomeDir()),
      name: path.basename(dir),
      fileIds: artifactFileIds(dir, pending),
      dryRun,
    });
    if (result) return { matched: result.matched, removed: result.removed, failed: result.failed };
  }
  const inspect = () => {
    const state = loadStateFile(file);
    if (!Array.isArray(state.pending_artifacts) || !state.pending_artifacts.length) return null;
    return settleArtifacts(file, state, dryRun);
  };
  return dryRun ? inspect() : withStoreLock(path.join(dir, 'state.lock'), inspect);
}

// Registration and target startup are callback-based in the worker. Capture
// only the fields needed to distinguish them, never run a callback twice.
function mutateLocked(file, state, mutator, patchId) {
  if (!nativeStateLockHeld(path.dirname(file))) return { result: mutator(state) };
  const jobs = state.jobs;
  const before = jobs.map(
    ({
      id,
      status,
      pid,
      started_at,
      spec_file,
      workflow,
      worker_started_at,
      target_pid,
      target_identity,
      tree_cleanup,
    }) => ({
      id,
      status,
      pid,
      started_at,
      spec_file,
      execution_seq: workflow?.execution_seq,
      worker_started_at,
      target_pid,
      target_identity,
      tree_cleanup,
    })
  );
  const result = mutator(state);
  let mutation;
  if (
    state.jobs === jobs &&
    jobs.length === before.length + 1 &&
    jobs.at(-1)?.status === 'running' &&
    jobs.at(-1).id
  ) {
    mutation = { operation: 'job_register', id: jobs.at(-1).id };
  } else if (state.jobs === jobs && jobs.length === before.length) {
    const identity = jobs.find(
      (job, i) =>
        before[i].id === job.id &&
        before[i].status === 'running' &&
        job.status === 'running' &&
        before[i].started_at === job.started_at &&
        before[i].spec_file === job.spec_file &&
        before[i].execution_seq === job.workflow?.execution_seq &&
        (before[i].pid == null || before[i].pid === job.pid) &&
        ['worker_started_at', 'target_pid', 'target_identity', 'tree_cleanup'].some(
          (key) => job[key] !== before[i][key]
        )
    );
    if (identity) mutation = { operation: 'job_publish_identity', id: identity.id };
    else if (patchId && result) mutation = { operation: 'job_patch', id: patchId };
  }
  return { result, mutation };
}

export function updateState(mutator, root = repoRoot()) {
  return updateWorkspace(mutator, root);
}

function updateWorkspace(mutator, root = repoRoot(), patchId) {
  const lock = lockDirPath(root);
  const file = stateFilePath(root);
  const maxRetained = resolveMaxRetainedJobs(root);
  const maxRetainedDays = resolveMaxRetainedDays(root);
  return withStoreLock(lock, () => {
    const state = loadStateFile(file);
    state.jobs ||= [];
    state.sessions ||= {};
    if (root && typeof root === 'string') {
      state.workspace_root = path.normalize(path.resolve(root));
    }
    const before = state.jobs;
    const { result, mutation } = mutateLocked(file, state, mutator, patchId);
    const candidates = state.jobs;
    state.jobs = pruneOldJobs(candidates, maxRetained, maxRetainedDays);
    commitState(file, state, before === candidates ? before : before.concat(candidates), mutation);
    try {
      registerRepoTrajectory(root);
    } catch {}
    return result;
  });
}

const PRUNE_THROTTLE_MS = 5 * 60_000;
const pruneThrottle = new Map();

// Read paths call this so a board opened after a long idle stretch still self-cleans. The unlocked
// read returns false without writing unless an unprotected job really is past the age cutoff.
export function maybePruneExpiredJobs(
  root,
  { nowMs = Date.now(), minIntervalMs = PRUNE_THROTTLE_MS } = {}
) {
  const key = path.normalize(path.resolve(root));
  const last = pruneThrottle.get(key);
  if (minIntervalMs > 0 && last !== undefined && nowMs - last < minIntervalMs) return false;
  pruneThrottle.set(key, nowMs);
  const days = resolveMaxRetainedDays(root);
  if (!(days > 0)) return false;
  let jobs;
  try {
    jobs = loadStateFile(stateFilePath(root, { create: false })).jobs;
  } catch {
    return false;
  }
  if (!Array.isArray(jobs) || jobs.length === 0) return false;
  if (expiredJobIds(jobs, days, nowMs, collectThreadRoots(jobs)).size === 0) return false;
  updateState(() => {}, root);
  return true;
}

// Mutate one trajectory directory directly, for trajectories whose workspace_root
// is unknown (legacy dirs whose hash no longer maps back to a live repo path).
export function updateTrajectoryState(trajDir, mutator, { skipNull = false } = {}) {
  const file = path.join(trajDir, 'state.json');
  return withStoreLock(path.join(trajDir, 'state.lock'), () => {
    const state = loadStateFile(file);
    state.jobs ||= [];
    state.sessions ||= {};
    const before = state.jobs;
    const { result, mutation } = mutateLocked(file, state, mutator);
    if (!skipNull || result !== null) commitState(file, state, before, mutation);
    return result;
  });
}

export function makeJobId(target) {
  const stamp = new Date()
    .toISOString()
    .replace(/[-:TZ.]/g, '')
    .slice(2, 14);
  return `${target}-${stamp}-${randomUUID().slice(0, 6)}`;
}

export function loadTrajectoryJobs(trajDir, { strict = false } = {}) {
  const file = path.join(trajDir, 'state.json');
  try {
    const raw = readStateText(file);
    if (raw === null) return [];
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.jobs)) {
      throw new Error(`Invalid state file structure: ${file}`);
    }
    return parsed.jobs;
  } catch (err) {
    if (err?.code === 'ENOENT') return [];
    if (strict) throw err;
    return [];
  }
}

// Continue/restart/handoff rebuild the launch spec from the previous job; without this
// the worktree badge, cleanup button and --verify command disappear from the new job.
// A readonly follow-up never inherits --verify: the worker would run a write-mode command.
export function jobLaunchContinuity(job, { readonly = Boolean(job?.readonly) } = {}) {
  if (!job) return {};
  return {
    ...(job.worktree_path
      ? {
          worktreeMeta: {
            path: job.worktree_path,
            branch: job.worktree_branch || null,
            name: job.worktree_name || null,
            ...(job.worktree_base_commit ? { base_commit: job.worktree_base_commit } : {}),
          },
        }
      : {}),
    ...(job.verify_cmd && !readonly ? { verifyCmd: job.verify_cmd } : {}),
  };
}

// Porcelain prefixes come in three shapes: the 2-column `git status --porcelain` form
// (`"M  path"`, `" M path"`), the 1-column trimmed form written by `computePorcelainDelta`
// (`"M path"`), and the synthetic `"reverted/cleaned path"` marker for reverted files.
const DELTA_STATUS_PREFIX =
  /^(?:reverted\/cleaned\s+|(?:[MADRCU?!][ MADRCU?!]| [MADRCU?!])\s+|[MADRCU?!]\s+)/u;

/** Drop a porcelain status prefix, rename arrow and quotes, keeping the path itself intact. */
export function stripWorkspaceDeltaPrefix(raw) {
  let s = String(raw ?? '')
    .replace(/[\r\n]+$/u, '')
    .replace(DELTA_STATUS_PREFIX, '')
    .trim();
  if (s.startsWith('"') && s.endsWith('"')) {
    try {
      return JSON.parse(s);
    } catch {
      // Older records can contain two separately quoted paths around a rename arrow.
    }
  }
  const arrow = s.indexOf(' -> ');
  if (arrow >= 0) s = s.slice(arrow + 4).trim();
  return s.replace(/^["']|["']$/gu, '');
}

/** Normalize a git porcelain entry (or a plain path) into a repo-relative path. */
export function normalizeWorkspaceDeltaPath(raw) {
  // Never trim the leading space first: `git status --porcelain=v1` marks unstaged changes
  // as `" M path"` / `" D path"`, so trimming would leave a path that still starts with `M `.
  const s = stripWorkspaceDeltaPrefix(raw);
  if (!s) return '';
  const clean = s.replaceAll('\\', '/').replace(/^\.\//u, '');
  if (!clean || clean.startsWith('..') || clean.startsWith('/') || /^[A-Za-z]:\//u.test(clean)) {
    return '';
  }
  return clean;
}

/** Delta paths of a finished job; tolerates porcelain strings, old objects and status.json. */
export function extractWorkspaceDeltaPaths(job) {
  const paths = [];
  const push = (entry) => {
    const clean = normalizeWorkspaceDeltaPath(typeof entry === 'string' ? entry : entry?.path);
    if (clean && !paths.includes(clean)) paths.push(clean);
  };
  for (const entry of Array.isArray(job?.workspace_delta) ? job.workspace_delta : []) push(entry);
  const finalMeta = readFinalStatusMeta(job);
  for (const entry of Array.isArray(finalMeta?.workspace_delta) ? finalMeta.workspace_delta : []) {
    push(entry);
  }
  return paths;
}

export function lookupJob(id, root = repoRoot()) {
  const localJobs = loadState(root).jobs || [];
  if (!id) {
    const latest = localJobs.at(-1) || null;
    return latest ? { job: latest, root } : null;
  }
  const localJob = localJobs.find((j) => j.id === id);
  if (localJob) return { job: localJob, root };
  for (const entry of resolveFamilyTrajectories(root)) {
    if (entry.is_primary) continue;
    const siblingJob = loadTrajectoryJobs(entry.trajectory_dir).find((j) => j.id === id);
    if (siblingJob) return { job: siblingJob, root: entry.workspace_root };
  }
  return null;
}

export function resolveJob(id, root = repoRoot()) {
  const found = lookupJob(id, root);
  if (!found) {
    die(
      id
        ? `no job "${id}" recorded in this repository`
        : 'no braid jobs recorded in this repository'
    );
  }
  return found;
}

export function findJob(id, root = repoRoot()) {
  return resolveJob(id, root).job;
}

export function updateJob(jobId, fields, root) {
  return updateWorkspace(
    (state) => {
      const job = state.jobs.find((j) => j.id === jobId);
      if (job) Object.assign(job, typeof fields === 'function' ? fields(job) : fields);
      return job;
    },
    root,
    jobId
  );
}

export function writeJobResult(current, body, preview) {
  const metadata = {
    status: preview.status,
    ...(preview.workflow ? { execution_seq: preview.workflow.execution_seq } : {}),
    ...(preview.verification ? { verification: preview.verification } : {}),
    reason: preview.reason || null,
    ...(preview.failure_certainty ? { failure_certainty: preview.failure_certainty } : {}),
    finished_at: preview.finished_at,
    warnings: Boolean(preview.warnings),
    ...(preview.native ? { native: preview.native } : {}),
  };
  const dir = path.dirname(path.dirname(current.result_file));
  if (
    nativeStateLockHeld(dir) &&
    current.target &&
    typeof body === 'string' &&
    current.result_file === path.join(dir, 'jobs', `${current.id}.result.md`) &&
    current.workflow?.execution_seq === preview.workflow?.execution_seq &&
    preview.status !== 'canceled'
  ) {
    const saved = invokeNativeStateOp('job_publish_result', {
      dir: path.resolve(dir),
      expected: current,
      body,
      metadata: JSON.parse(JSON.stringify(metadata)),
    });
    if (saved) return;
  }
  const tmpResult = `${current.result_file}.tmp-${process.pid}`;
  fs.writeFileSync(tmpResult, body);
  replaceFile(tmpResult, current.result_file);
  atomicJSON(current.result_file + '.status.json', metadata);
}

export function finishJob(
  jobId,
  bodyOrBuilder,
  fieldsOrBuilder,
  root,
  { expectedSeq = null, expectedWorker = null } = {}
) {
  function publish(current) {
    const extra =
      typeof fieldsOrBuilder === 'function' ? fieldsOrBuilder(current) : fieldsOrBuilder;
    const fields = { ...extra, finished_at: new Date().toISOString() };
    const preview = { ...current, ...fields };
    const body = typeof bodyOrBuilder === 'function' ? bodyOrBuilder(preview) : bodyOrBuilder;
    writeJobResult(current, body, preview);
    return fields;
  }

  // 报告与状态在同一把锁内发布，迟到的 worker 不得改写新一轮的正文。
  return updateState((state) => {
    const job = state.jobs.find((j) => j.id === jobId);
    if (!job || job.status !== 'running') return null;
    if (expectedSeq !== null && (job.workflow?.execution_seq ?? 1) !== expectedSeq) return null;
    if (expectedWorker && !sameTargetExecution(job, expectedWorker)) return null;
    const fields = publish(job);
    const seq = (Number.isInteger(state.completed_seq) ? state.completed_seq : 0) + 1;
    state.completed_seq = seq;
    Object.assign(job, fields, { completed_seq: seq });
    return job;
  }, root);
}
