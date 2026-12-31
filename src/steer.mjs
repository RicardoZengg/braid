import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { JOB_EXIT_CODES, MAX_INLINE_BYTES, parseValidSendTimeout } from './cli-args.mjs';
import { selectDescendants, unresolvedJobProcesses } from './commands/cancel-tree.mjs';
import { isPermissionMode } from './config-patch.mjs';
import { dshSessionStoreStatus } from './drivers/dsh-protocol.mjs';
import { gitBranch } from './envelope.mjs';
import { readTail } from './job-diagnostics.mjs';
import { effortsForTarget } from './model-parsers.mjs';
import { invokeNativeDispatchOp } from './native-core.mjs';
import { createWorkerProbe, workerIdentity } from './process-tree.mjs';
import { isExecutableFile, resolveTargetBinary } from './targets.mjs';
import { matchesManagedWorktree } from './worktree.mjs';
import { isValidTrajectoryId } from './trajectory-manage.mjs';
import { getDriverCapabilities } from './driver-capabilities.mjs';
import { normalizeHostId } from './host-registry.mjs';
import { isSafeSessionId } from './host-sessions.mjs';
import { resolveJobRootCaller } from './session-tree.mjs';
import {
  braidHomeDir,
  isAgentEnabled,
  isSameDirPath,
  loadEffectiveConfig,
  resolveEffectivePermissions,
  workspaceTrajectoryDir,
} from './config.mjs';
import {
  completedExecution,
  inspectJob,
  pidAlive,
  loadState,
  repoRoot,
  sameExecution,
  sameTargetExecution,
  sameWorker,
  treeCleanupReason,
  updateTrajectoryState,
  workerGone,
} from './job-store.mjs';

const digest = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const denied = (reason, origin) => ({
  ...origin,
  ok: false,
  reason,
  method: null,
  interrupts: false,
});

// 对外用不含 spec 路径的标识；锁内仍用 sameExecution / sameWorker 核对原记录。
export function steerExecutionId(job) {
  const { id, started_at, spec_file } = job;
  const execution_seq = job.workflow?.execution_seq ?? 1;
  if (!Number.isSafeInteger(execution_seq) || execution_seq < 1)
    return digest([id, started_at, spec_file, execution_seq]);
  const native = invokeNativeDispatchOp('steer_execution_id', {
    job: {
      id: id ?? null,
      started_at: started_at ?? null,
      spec_file: spec_file ?? null,
      workflow: { execution_seq },
    },
  });
  return native?.executionId ?? digest([id, started_at, spec_file, execution_seq]);
}

const validId = (id) => isSafeSessionId(id) && id === id.trim() && !id.startsWith('-');

function validate(scope, request, lookup) {
  if (
    !scope ||
    !['cli', 'workbench'].includes(scope.entry) ||
    !Array.isArray(scope.roots) ||
    scope.canSteer !== true
  )
    return 'forbidden';
  if (
    !validId(request?.jobId) ||
    !validId(request.operationId) ||
    (request.trajectoryId !== undefined && !isValidTrajectoryId(request.trajectoryId)) ||
    (request.executionId !== undefined && !validId(request.executionId))
  )
    return 'invalid_id';
  if (
    scope.entry === 'workbench' &&
    (!scope.host ||
      !request.trajectoryId ||
      !request.executionId ||
      (!scope.sessionId && !scope.global))
  )
    return 'selection_required';
  if (!lookup) {
    if (typeof request.prompt !== 'string' || !request.prompt.trim()) return 'invalid_prompt';
    const max = Math.min(scope.maxPromptBytes ?? MAX_INLINE_BYTES, MAX_INLINE_BYTES);
    if (!Number.isSafeInteger(max) || Buffer.byteLength(request.prompt) > max)
      return 'prompt_too_long';
  }
}

function ownerId(job) {
  const { host, sessionId } = resolveJobRootCaller(job);
  return digest([host, sessionId]);
}

function authorized(scope, job) {
  const { host, sessionId } = resolveJobRootCaller(job);
  return (
    (!scope.host || normalizeHostId(scope.host) === host) &&
    (!scope.sessionId || scope.sessionId === sessionId)
  );
}

// roots 为入口已授权的仓库族成员，不接受请求里的路径、宿主或会话作为授权依据。
export function locateSteer(scope, request, lookup = false) {
  const error = validate(scope, request, lookup);
  if (error) return denied(error);
  const matches = [];
  const family = [];
  try {
    for (const root of scope.roots) {
      if (!path.isAbsolute(root)) return denied('forbidden');
      const dir = workspaceTrajectoryDir(root);
      if (
        fs.lstatSync(dir, { throwIfNoEntry: false })?.isSymbolicLink() ||
        fs.lstatSync(path.join(dir, 'state.json'), { throwIfNoEntry: false })?.isSymbolicLink()
      )
        return denied('workspace_mismatch');
      const state = loadState(root);
      if (!Array.isArray(state.jobs)) return denied('state_unavailable');
      if (state.workspace_root && !isSameDirPath(state.workspace_root, root))
        return denied('workspace_mismatch');
      const trajectory_id = path.basename(dir);
      for (const job of state.jobs) {
        family.push(job);
        if (
          job.id !== request.jobId ||
          (request.trajectoryId && request.trajectoryId !== trajectory_id)
        )
          continue;
        const origin = {
          trajectory_id,
          job_id: job.id,
          execution_id: steerExecutionId(job),
          workspace: path.basename(root),
        };
        matches.push({ root, dir, state, job, origin, family });
      }
    }
  } catch {
    return denied('state_unavailable');
  }
  if (matches.length !== 1) return denied(matches.length ? 'ambiguous_job' : 'not_found');
  if (!authorized(scope, matches[0].job)) return denied('forbidden');
  return matches[0];
}

function launchBarrier({ job, root }, scope) {
  const { target, model, effort, permissions, readonly, cwd } = job;
  const caps = getDriverCapabilities(target);
  if (!caps || typeof target !== 'string' || target !== target.toLowerCase())
    return 'unsupported_target';
  let config;
  try {
    ({ config } = loadEffectiveConfig({ workspaceRoot: root, includeRoutingLayers: true }));
  } catch {
    return 'config_unavailable';
  }
  if (!isAgentEnabled(config, target)) return 'target_disabled';
  if (!isExecutableFile(resolveTargetBinary(target))) return 'binary_unavailable';
  if (
    (model != null &&
      (typeof model !== 'string' || !/^[^\s-]\S*$/u.test(model) || model.includes('\0'))) ||
    (effort != null && !effortsForTarget(target, model).includes(effort))
  )
    return 'invalid_model';
  if (
    !isPermissionMode(permissions) ||
    typeof readonly !== 'boolean' ||
    (readonly && !caps.readonly) ||
    (permissions === 'restricted' && !caps.supportsSandbox) ||
    (!readonly && scope.readonly) ||
    (permissions === 'unrestricted' &&
      (scope.restricted || resolveEffectivePermissions(config, target) === 'restricted'))
  )
    return 'permission_denied';
  try {
    parseValidSendTimeout(job.timeout);
  } catch {
    return 'invalid_timeout';
  }
  try {
    if (!cwd || !path.isAbsolute(cwd) || !fs.statSync(cwd).isDirectory()) return 'cwd_unavailable';
    fs.accessSync(cwd, fs.constants.R_OK | fs.constants.X_OK);
    if (!isSameDirPath(repoRoot(fs.realpathSync.native(cwd)), root)) return 'workspace_mismatch';
    if (
      (job.worktree_path || job.worktree_branch || job.worktree_name) &&
      (!job.worktree_path ||
        !path.isAbsolute(job.worktree_path) ||
        !isSameDirPath(job.worktree_path, root) ||
        (job.worktree_name && job.worktree_name !== path.basename(root)) ||
        !matchesManagedWorktree(root, job.worktree_branch))
    )
      return 'worktree_mismatch';
    if (job.branch && gitBranch(cwd) !== job.branch) return 'branch_changed';
  } catch {
    return 'cwd_unavailable';
  }
}

function needsExitCheck(job) {
  return (
    job.cancel_requested_at || job.status === 'canceled' || job.reason === 'incomplete_teardown'
  );
}

function targetUnverifiable(job) {
  // spawn 失败也会记尝试时间，但没有创建目标进程；仍须单独核验 worker 退出。
  if (job.target_pid == null)
    return Boolean(
      (job.execution_started_at && job.reason !== 'launch_error') || job.target_identity
    );
  return (
    !Number.isInteger(job.target_pid) ||
    job.target_pid <= 1 ||
    (job.target_identity != null && job.target_identity.pid !== job.target_pid)
  );
}

function conflict({ job, origin, state, family }, scope, probe, cleared) {
  if (state.pending_followups && !Array.isArray(state.pending_followups))
    return denied('state_unavailable', origin);
  if (
    state.pending_followups?.some(
      (item) =>
        !item ||
        (item.job_id === job.id &&
          item.execution_id === origin.execution_id &&
          !abandonedFollowup(item))
    )
  )
    return denied('operation_busy', origin);
  // continue/restart 在原轨迹内关联；会话占用则要跨轨迹检查。
  const successor = state.jobs.find(
    (other) => other.continued_from === job.id || other.restarted_from === job.id
  );
  if (successor) {
    const result = denied('successor_exists', origin);
    if (authorized(scope, successor) && validId(successor.id))
      result.successor_job_id = successor.id;
    return result;
  }
  for (const other of family) {
    if (other === job) continue;
    if (
      other.target !== job.target ||
      !job.conversation_id ||
      other.conversation_id !== job.conversation_id
    )
      continue;
    if (other.status === 'running' || targetUnverifiable(other) || treeCleanupReason(other))
      return denied('session_busy', origin);
    if (completedExecution(other) || (!needsExitCheck(other) && !other.target_pid)) continue;
    // 锁内只接受锁外已经核实过的同一条退出记录。
    const key = digest([
      other.id,
      other.started_at,
      other.spec_file,
      other.pid,
      other.worker_identity,
      other.worker_started_at,
      other.execution_started_at,
      other.target_pid,
      other.target_identity,
      other.status,
      other.reason,
      other.cancel_requested_at,
    ]);
    if (probe && executionExited(other, probe)) cleared.add(key);
    if (!cleared.has(key)) return denied('session_busy', origin);
  }
}

function hasCancelMarker(job) {
  if (!job.spec_file) return false;
  try {
    return Boolean(fs.lstatSync(job.spec_file + '.cancel', { throwIfNoEntry: false }));
  } catch {
    return true;
  }
}

function cancelAvailable({ job, dir }) {
  const jobs = path.join(dir, 'jobs');
  const spec = path.join(jobs, `${job.id}.spec.json`);
  try {
    if (
      job.spec_file !== spec ||
      !fs.lstatSync(spec).isFile() ||
      fs.lstatSync(jobs).isSymbolicLink()
    )
      return false;
    fs.accessSync(jobs, fs.constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

// 列表只提供静态能力提示；是否允许提交仍由 planFor 实时核验。
export function steerCapability(job, capabilities = getDriverCapabilities) {
  const caps = capabilities(job.target);
  const native = caps?.nativeSteer;
  if (
    job.status === 'running' &&
    native?.verified === true &&
    native.requestId === true &&
    native.acknowledgement === true &&
    native.receiptQuery === true
  )
    return 'native';
  if (caps?.supportsResume !== true) return 'resume_unsupported';
  if (!validId(job.conversation_id)) return 'missing_session';
  return job.status === 'running' ? 'cancel_continue' : 'continue';
}

export function planFor(
  found,
  scope,
  { capabilities = getDriverCapabilities, probe = createWorkerProbe() }
) {
  const { job, origin } = found;
  if (scope.stale) return denied('stale_snapshot', origin);
  if (job.reason === 'waiting_approval' || job.workflow?.phase === 'waiting_approval')
    return denied('waiting_approval', origin);
  if (job.target === 'flow' || job.workflow || job.flow_id || job.workflow_task || job.flow_stage) {
    const parent = job.flow_id || job.workflow_task?.flow_id || job.parent_job_id;
    const result = denied('flow_managed', origin);
    if (validId(parent) && parent !== job.id) result.parent_job_id = parent;
    return result;
  }
  const barrier = launchBarrier(found, scope);
  if (barrier) return denied(barrier, origin);
  if (!Number.isFinite(Date.parse(job.started_at)) || !Object.hasOwn(JOB_EXIT_CODES, job.status))
    return denied('execution_unknown', origin);
  if (targetUnverifiable(job)) return denied('target_unverified', origin);
  const cleanup = job.status !== 'running' && treeCleanupReason(job);
  if (cleanup) return denied(cleanup, origin);
  found.cleared = new Set();
  const blocked = conflict(found, scope, probe, found.cleared);
  if (blocked) return blocked;
  const running = job.status === 'running';
  if (running) {
    if (job.cancel_requested_at || hasCancelMarker(job)) return denied('cancel_pending', origin);
    const view = inspectJob(job, probe);
    if (!Number.isFinite(Date.parse(job.worker_started_at)))
      return denied('worker_unverified', origin);
    if (view.worker_check?.state === 'reused') return denied('pid_reused', origin);
    if (view.worker_check?.state === 'exited') return denied('stale_execution', origin);
    if (view.worker_check?.state !== 'matched' || view.status !== 'running')
      return denied('worker_unverified', origin);
  } else if (!executionExited(job, probe)) {
    return denied('cancel_pending', origin);
  }
  const capability = steerCapability(job, capabilities);
  if (capability === 'native') return { ...origin, ok: true, method: 'native', interrupts: false };
  if (capability === 'resume_unsupported' || capability === 'missing_session')
    return denied(capability, origin);
  // 未持久化 dsh_session_isolated 的旧版 DSH 任务若在隔离库与旧库同时命中，拒绝猜测续接目标。
  if (
    job.target === 'dsh' &&
    typeof job.dsh_session_isolated !== 'boolean' &&
    dshSessionStoreStatus(job.conversation_id) === 'ambiguous'
  )
    return denied('missing_session', origin);
  if (running && !cancelAvailable(found)) return denied('cancel_unavailable', origin);
  if (!running) return { ...origin, ok: true, method: 'continue', interrupts: false };
  return {
    ...origin,
    ok: true,
    method: 'cancel_continue',
    interrupts: true,
    worker_id: steerWorkerId(found),
  };
}

function steerWorkerId({ origin, job }) {
  return digest([
    origin.trajectory_id,
    origin.execution_id,
    job.pid,
    job.worker_started_at,
    job.worker_identity?.pid,
    job.worker_identity?.born,
  ]);
}

// 回执留在轨迹而不是 job 上，避免 status --json 等完整任务投影带出内部摘要。
function receiptView(row, claimed = false) {
  const {
    trajectory_id,
    job_id,
    execution_id,
    operation_id,
    method,
    progress,
    updated_at,
    reason,
  } = row;
  const receipt = {
    trajectory_id,
    job_id,
    execution_id,
    operation_id,
    method: ['native', 'cancel_continue', 'continue'].includes(method) ? method : null,
    progress: [
      'registered',
      'waiting_exit',
      'verifying',
      'injected',
      'continued',
      'stopped',
      'unknown',
    ].includes(progress)
      ? progress
      : null,
    updated_at:
      typeof updated_at === 'string' && Number.isFinite(Date.parse(updated_at))
        ? new Date(updated_at).toISOString()
        : null,
    reason: typeof reason === 'string' && /^[a-z][a-z0-9_]{0,63}$/u.test(reason) ? reason : null,
  };
  receipt.continued_job_id =
    progress === 'continued' && validId(row.continued_job_id) ? row.continued_job_id : null;
  if (typeof row.original_status === 'string' && Object.hasOwn(JOB_EXIT_CODES, row.original_status))
    receipt.original_status = row.original_status;
  if (Number.isFinite(Date.parse(row.exit_verified_at)))
    receipt.exit_verified_at = new Date(row.exit_verified_at).toISOString();
  if (released(row)) receipt.can_retry = true;
  return { ok: true, claimed, receipt };
}

function released(row) {
  const native = invokeNativeDispatchOp('steer_execute', {
    receipt: {
      progress: row.progress ?? null,
      no_effect: row.no_effect === true,
      continued_job_id: row.continued_job_id || null,
      reserved_job_id: row.reserved_job_id || null,
    },
  });
  if (native) return native.canRetry;
  return (
    row.progress === 'stopped' &&
    row.no_effect === true &&
    !row.continued_job_id &&
    !row.reserved_job_id
  );
}

let cachedDispatcherIdentity;
let dispatcherIdentityLoaded = false;

// 进程生命周期内只探测一次派发者身份，避免登记和读回执重复拉起系统探针。
function currentDispatcherIdentity() {
  if (!dispatcherIdentityLoaded) {
    dispatcherIdentityLoaded = true;
    try {
      cachedDispatcherIdentity = workerIdentity(process.pid);
    } catch {
      cachedDispatcherIdentity = null;
    }
  }
  return cachedDispatcherIdentity;
}

function dispatcherGone(row, probe) {
  if (!row.dispatcher_pid) return false;
  if (!pidAlive(row.dispatcher_pid)) return true;
  if (!row.dispatcher_identity && !row.dispatcher_started_at) return false;
  if (
    row.dispatcher_pid === process.pid &&
    row.dispatcher_identity?.born &&
    row.dispatcher_identity.born === cachedDispatcherIdentity?.born
  )
    return false;
  const check = probe({
    pid: row.dispatcher_pid,
    worker_identity: row.dispatcher_identity,
    worker_started_at: row.dispatcher_started_at,
  });
  return workerGone(check);
}

// 查证只投影事实。预留、spec 和派发者消失都不是创建成功的证据。
function recoverReceipt(row, state, dir, probe) {
  if (!['registered', 'waiting_exit', 'verifying', 'unknown'].includes(row.progress)) return row;
  if (validId(row.reserved_job_id)) {
    const matches = state.jobs.filter(
      (child) =>
        child.id === row.reserved_job_id ||
        (child.continued_from === row.job_id &&
          child.steer_operation_id === row.operation_id &&
          child.steer_execution_id === row.execution_id)
    );
    const child = matches[0];
    if (
      matches.length === 1 &&
      child.id === row.reserved_job_id &&
      child.continued_from === row.job_id &&
      child.steer_operation_id === row.operation_id &&
      child.steer_execution_id === row.execution_id &&
      ownerId(child) === row.owner_id
    )
      return { ...row, progress: 'continued', continued_job_id: child.id, reason: null };
  }
  if (!dir) return row;
  if (row.progress !== 'unknown' && dispatcherGone(row, probe)) {
    return {
      ...row,
      progress: 'unknown',
      reason: row.reserved_job_id ? 'launch_unverified' : 'dispatcher_interrupted',
    };
  }
  return row;
}

function history(
  { state, origin, job, dir, family },
  request,
  lookup = false,
  probe = createWorkerProbe()
) {
  const rows = state.steer_receipts ?? [];
  if (!Array.isArray(rows)) return denied('state_unavailable');
  // 缺少执行标识不能证明是旧轮次，也不能把未核实的字段投影到回执。
  const relevant = [];
  for (const row of rows) {
    if (!validId(row?.job_id)) return denied('operation_unverified');
    if (row.job_id !== origin.job_id) continue;
    if (
      row.trajectory_id !== origin.trajectory_id ||
      typeof row.execution_id !== 'string' ||
      !/^[a-f0-9]{64}$/u.test(row.execution_id) ||
      !validId(row.operation_id)
    )
      return denied('operation_unverified', origin);
    relevant.push(row);
  }
  const prior = relevant.filter(
    (row) =>
      row.operation_id === request.operationId &&
      (!request.executionId || row.execution_id === request.executionId)
  );
  if (prior.length > 1) return denied('ambiguous_operation');
  if (prior.length) {
    if (prior[0].owner_id !== ownerId(job)) return denied('forbidden');
    if (!lookup && prior[0].prompt_digest !== digest(request.prompt))
      return denied('operation_conflict', origin);
    const row = recoverReceipt(prior[0], state, dir, probe);
    const result = receiptView(row);
    return dir ? interruptedEvidence({ dir, job, origin, family }, row, result, probe) : result;
  }
  if (lookup) return denied('receipt_not_found');
  if (request.executionId && request.executionId !== origin.execution_id)
    return denied('stale_execution', origin);
  for (const row of relevant) {
    if (row.execution_id !== origin.execution_id) continue;
    if (row.owner_id !== ownerId(job)) return denied('forbidden');
    if (released(row)) continue;
    const prior = recoverReceipt(row, state);
    if (prior.progress === 'continued' && validId(prior.continued_job_id))
      return { ...denied('successor_exists', origin), successor_job_id: prior.continued_job_id };
    return denied('operation_busy', origin);
  }
}

export function readSteerReceipt(scope, request, probe) {
  const found = locateSteer(scope, request, true);
  return found.job ? history(found, request, true, probe) : found;
}

function interruptedEvidence(found, row, result, probe) {
  const receipt = result.receipt;
  if (receipt?.progress !== 'unknown') return result;
  // 不从旧轮次读取当前进程证据，也不将 spec 的存在推断为启动成功。
  if (validId(row.reserved_job_id)) {
    const specFile = path.join(found.dir, 'jobs', row.reserved_job_id + '.spec.json');
    receipt.launch_evidence = 'unverified';
    try {
      if (
        !fs.lstatSync(path.dirname(specFile)).isSymbolicLink() &&
        fs.lstatSync(specFile).isFile()
      ) {
        const spec = JSON.parse(fs.readFileSync(specFile, 'utf8'));
        if (
          spec.id === row.reserved_job_id &&
          spec.continued_from === row.job_id &&
          spec.steer_execution_id === row.execution_id &&
          spec.steer_operation_id === row.operation_id
        ) {
          receipt.launch_evidence = 'spec_only';
          // 启动行仅作旁证；日志可能截断，不能代替唯一的子任务记录。
          const log = path.join(found.dir, 'jobs', row.reserved_job_id + '.log');
          if (fs.lstatSync(log, { throwIfNoEntry: false })?.isFile()) {
            const started = /^\[braid\] worker started (\S+) pid=\d+$/u;
            if (
              readTail(log)
                .split(/\r?\n/u)
                .some((line) => started.exec(line)?.[1] === spec.id)
            )
              receipt.launch_evidence = 'worker_started';
          }
        }
      }
    } catch {
      /* 缺失或不可读都不能重发。 */
    }
  } else if (
    receipt.method === 'cancel_continue' &&
    receipt.execution_id === found.origin.execution_id &&
    row.worker_id === steerWorkerId(found)
  ) {
    receipt.cancel_requested = Boolean(found.job.cancel_requested_at || hasCancelMarker(found.job));
    if (typeof found.job.status === 'string' && Object.hasOwn(JOB_EXIT_CODES, found.job.status))
      receipt.original_status = found.job.status;
    receipt.exit_verified = [found.job, ...steerDescendants(found)].every((job) =>
      executionExited(job, probe)
    );
  }
  return result;
}

// 预览摘要只绑定选择与输入，不能代替提交时的授权、进程和配置核验。
function previewId({ job, origin }, scope, request) {
  return digest([
    origin,
    ownerId(job),
    scope.host,
    scope.sessionId,
    scope.global,
    scope.readonly,
    scope.restricted,
    job.cwd,
    job.branch,
    job.target,
    job.conversation_id,
    job.readonly,
    job.permissions,
    job.model,
    job.effort,
    request.operationId,
    request.prompt,
  ]);
}

function planBeforeClaim(found, scope, request, options) {
  const plan = planFor(found, scope, options);
  if (!plan.ok) return plan;
  const { root, job, origin } = found;
  // Legacy host IDs may contain ':' or '@', outside the core's filesystem-safe ID alphabet.
  if ([job.id, job.conversation_id, request.operationId].some((id) => /[:@]/u.test(id))) {
    if (scope.requirePreview) plan.preview_id = previewId(found, scope, request);
    return plan;
  }
  // launchBarrier has checked the binary, branch and managed worktree for this exact job.
  found.dispatch = {
    home: braidHomeDir(),
    root,
    now: new Date().toISOString(),
    entry: scope.entry === 'workbench' ? 'control' : 'cli',
    request: {
      jobId: job.id,
      operationId: request.operationId,
      trajectoryId: origin.trajectory_id,
      executionId: origin.execution_id,
      prompt: request.prompt,
    },
    facts: {
      canSteer: scope.canSteer,
      host: scope.host ?? null,
      sessionId: scope.sessionId ?? null,
      global: scope.global ?? null,
      readonly: scope.readonly ?? null,
      restricted: scope.restricted ?? null,
      requirePreview: Boolean(scope.requirePreview),
      maxPromptBytes: scope.maxPromptBytes ?? MAX_INLINE_BYTES,
      branch: job.branch ?? job.worktree_branch ?? null,
      worktreeMatch: Boolean(job.worktree_path),
      available: [job.target],
      nativeSteer:
        plan.method === 'native'
          ? { verified: true, requestId: true, acknowledgement: true, receiptQuery: true }
          : null,
    },
  };
  let native;
  try {
    native = invokeNativeDispatchOp('steer_preview', found.dispatch);
  } catch (error) {
    if (error.category === 'corrupt_state') return denied('state_unavailable');
    if (error.category === 'not_found') return denied('stale_execution', origin);
    if (error.category === 'unauthorized') return denied('forbidden');
    // Injected process snapshots and concurrent claims are resolved by the locked recheck.
    if (error.category !== 'stale_evidence') throw error;
  }
  if (!native) {
    if (scope.requirePreview) plan.preview_id = previewId(found, scope, request);
    return plan;
  }
  if (native.method !== plan.method || native.worker_id !== plan.worker_id)
    return denied('stale_execution', origin);
  if (!scope.requirePreview) delete native.preview_id;
  return native;
}

export function previewSteer(scope, request, options = {}) {
  const found = locateSteer(scope, request);
  if (!found.job) return found;
  const prior = history(found, request, false, options.probe);
  if (prior?.receipt)
    return { ...denied('operation_exists', found.origin), receipt: prior.receipt };
  return prior || planBeforeClaim(found, scope, request, options);
}

// 仅登记。进程、Git、配置探测全部在锁外；重放和拒绝均不提交 state.json。
export function registerSteer(scope, request, options = {}) {
  return claimSteer(scope, request, options).result;
}

export function claimSteer(scope, request, options) {
  let found = locateSteer(scope, request);
  let result = register(found, scope, request, options);
  // 探测与加锁之间可能自然完成。只对同一 worker 的已完成快照重判一次，不重试副作用。
  if (
    found.job?.status === 'running' &&
    ['worker_unverified', 'stale_execution', 'pid_reused'].includes(result.reason)
  ) {
    const fresh = locateSteer(scope, request);
    if (fresh.job?.status === 'done' && matchesSource(found, fresh.job)) {
      found = fresh;
      result = register(found, scope, request, options);
    }
  }
  if (!result.claimed) return { result };
  const context = {
    ...found,
    scope,
    request: { ...request, trajectoryId: found.origin.trajectory_id },
    method: result.receipt.method,
  };
  return { result, context };
}

function register(found, scope, request, options) {
  if (!found.job) return found;
  const prior = history(found, request);
  if (prior) return prior;
  const { job, origin, dir } = found;
  if (!request.executionId) return denied('selection_required', origin);
  const plan = planBeforeClaim(found, scope, request, options);
  if (!plan.ok) return plan;
  if (plan.interrupts && request.confirmedWorkerId !== plan.worker_id)
    return denied('interrupt_confirmation_required', origin);
  if (scope.requirePreview && request.previewId !== plan.preview_id)
    return denied('stale_snapshot', origin);
  const now = new Date().toISOString();
  const row = {
    trajectory_id: origin.trajectory_id,
    job_id: job.id,
    execution_id: origin.execution_id,
    operation_id: request.operationId,
    owner_id: ownerId(job),
    dispatcher_pid: process.pid,
    dispatcher_started_at: now,
    dispatcher_identity: currentDispatcherIdentity(),
    worker_id: plan.worker_id,
    prompt_digest: digest(request.prompt),
    method: plan.method,
    progress: 'registered',
    updated_at: now,
    reason: null,
    continued_job_id: null,
  };
  let result;
  try {
    updateTrajectoryState(
      dir,
      (state) => {
        const matches = state.jobs.filter((item) => item.id === job.id);
        const current = matches[0];
        if (matches.length !== 1 || !authorized(scope, current)) {
          result = denied('forbidden');
          return null;
        }
        if (state.workspace_root !== found.state.workspace_root) {
          result = denied('workspace_mismatch');
          return null;
        }
        result = history({ state, origin, job: current }, request);
        if (result) return null;
        if (
          !sameExecution(current, job) ||
          ((job.status === 'running' || needsExitCheck(job)) && !sameWorker(current, job)) ||
          ownerId(current) !== row.owner_id ||
          launchChanged(current, job)
        ) {
          result = denied('stale_execution', origin);
          return null;
        }
        if (current.status === 'running' && hasCancelMarker(current)) {
          result = denied('cancel_pending', origin);
          return null;
        }
        result = conflict(
          { job: current, state, family: state.jobs, origin },
          scope,
          null,
          found.cleared
        );
        if (result) return null;
        if (state.pending_followups) {
          state.pending_followups = state.pending_followups.filter(
            (item) => !abandonedFollowup(item)
          );
          if (!state.pending_followups.length) delete state.pending_followups;
        }
        (state.steer_receipts ??= []).push(row);
        result = receiptView(row, true);
        return result;
      },
      { skipNull: true }
    );
  } catch {
    return denied('state_unavailable', origin);
  }
  return result;
}

function launchChanged(current, prior, allowFinish = false) {
  return (
    [
      'target',
      ...(allowFinish ? [] : ['status', 'reason', 'cancel_requested_at']),
      ...(allowFinish && !prior.branch ? [] : ['branch']),
      'raw',
      'verify_cmd',
      'stall_timeout',
      'thread_id',
      'worktree_base_commit',
      'target_pid',
      'execution_started_at',
      'conversation_id',
      'dsh_session_isolated',
      'cwd',
      'readonly',
      'permissions',
      'model',
      'effort',
      'timeout',
      'worktree_path',
      'worktree_branch',
      'worktree_name',
      'flow_id',
      'flow_stage',
      'parent_job_id',
    ].some((key) => current[key] !== prior[key]) ||
    (!allowFinish && current.tree_cleanup?.confirmed !== prior.tree_cleanup?.confirmed) ||
    current.target_identity?.pid !== prior.target_identity?.pid ||
    current.target_identity?.born !== prior.target_identity?.born ||
    current.workflow ||
    current.workflow_task
  );
}

// 每次写回都重新绑定原操作与执行；迟到响应不得推进另一个轮次。
function operation(state, ctx, progress) {
  const { job, origin, scope, request } = ctx;
  const jobs = state.jobs.filter((item) => item.id === job.id);
  const current = jobs[0];
  const rows = state.steer_receipts?.filter(
    (row) =>
      row.job_id === job.id &&
      row.execution_id === origin.execution_id &&
      row.trajectory_id === origin.trajectory_id &&
      row.operation_id === request.operationId
  );
  const row = rows?.[0];
  if (
    jobs.length !== 1 ||
    !sameWorker(current, job) ||
    !authorized(scope, current) ||
    state.workspace_root !== ctx.state.workspace_root ||
    rows?.length !== 1 ||
    row.owner_id !== ownerId(current) ||
    row.owner_id !== ownerId(job) ||
    row.method !== ctx.method ||
    row.prompt_digest !== digest(request.prompt) ||
    !progress.includes(row.progress)
  )
    return null;
  return row;
}

export function matchesSource(ctx, current, state, phase) {
  return (
    sameWorker(current, ctx.job) &&
    !launchChanged(current, ctx.job, true) &&
    ownerId(current) === ownerId(ctx.job) &&
    (!state || Boolean(operation(state, ctx, [phase])))
  );
}

export function advanceSteer(ctx, from, patch) {
  return updateTrajectoryState(
    ctx.dir,
    (state) => {
      const row = operation(state, ctx, from);
      if (!row || (row.reserved_job_id && patch.progress !== 'unknown')) return null;
      if (row.method !== 'native') {
        const current = state.jobs.find((job) => job.id === row.job_id);
        if (current.status !== 'running') row.original_status = current.status;
      }
      Object.assign(row, patch, { updated_at: new Date().toISOString() });
      return receiptView(row, true);
    },
    { skipNull: true }
  );
}

export function executionExited(job, probe) {
  if (
    typeof job.status !== 'string' ||
    targetUnverifiable(job) ||
    (job.worker_identity != null && job.worker_identity.pid !== job.pid) ||
    job.reason === 'incomplete_teardown' ||
    !Object.hasOwn(JOB_EXIT_CODES, job.status)
  )
    return false;
  if (
    job.status !== 'running' &&
    job.tree_cleanup?.confirmed === true &&
    job.worker_check?.state === 'reused'
  )
    return true;
  if (completedExecution(job)) return true;
  const check = probe(job);
  return workerGone(check) && !unresolvedJobProcesses(job, check, probe).length;
}

export { executionExited as recoveryJobExited };

export function steerDescendants(found) {
  return selectDescendants(
    found.job.id,
    found.family.map((job) => ({ job }))
  ).map(({ job }) => job);
}

// 慢探测结束后重新读取仓库族，不能把旧进程证据套到新后代或新的会话占用上。
export function recheckSteer(ctx, verified) {
  const fresh = locateSteer(ctx.scope, ctx.request);
  if (!fresh.job) return fresh.reason;
  if (!matchesSource(ctx, fresh.job) || launchChanged(fresh.job, verified.job))
    return 'source_changed';
  if (digest(steerDescendants(fresh)) !== digest(steerDescendants(verified)))
    return 'descendant_changed';
  return conflict(fresh, ctx.scope, null, verified.cleared)?.reason;
}

function abandonedFollowup(item) {
  if (!Number.isSafeInteger(item?.dispatcher_pid) || item.dispatcher_pid <= 1) return false;
  try {
    process.kill(item.dispatcher_pid, 0);
    return false;
  } catch (err) {
    return err.code === 'ESRCH';
  }
}

// 普通续问和重启也须在派生前占位。只有同一轨迹的写入可与纠偏竞争。
export function reserveFollowup(dir, source, childId, steer) {
  const executionId = steerExecutionId(source);
  updateTrajectoryState(
    dir,
    (state) => {
      const current = state.jobs.find((job) => job.id === source.id);
      if (
        !current &&
        !steer &&
        (!source.spec_file || path.dirname(path.dirname(source.spec_file)) !== dir)
      )
        return null; // 旧版固定轨迹。
      if (!sameTargetExecution(current, source) || state.jobs.some((job) => job.id === childId))
        throw new Error('Source execution changed');
      if (steer) {
        const { ctx, verified } = steer;
        const row = operation(state, ctx, ['verifying']);
        if (
          !row ||
          row.reserved_job_id ||
          !sameWorker(current, verified.job) ||
          launchChanged(current, verified.job) ||
          launchChanged(source, verified.job) ||
          !matchesSource(ctx, current) ||
          current.status === 'running' ||
          conflict(
            { job: current, state, family: state.jobs, origin: ctx.origin },
            ctx.scope,
            null,
            verified.cleared
          ) ||
          digest(steerDescendants({ job: current, family: state.jobs })) !==
            digest(steerDescendants({ job: verified.job, family: verified.state.jobs }))
        )
          throw new Error('Steer verification changed');
        Object.assign(row, {
          reserved_job_id: childId,
          original_status: current.status,
          exit_verified_at: steer.exitVerifiedAt,
          updated_at: new Date().toISOString(),
        });
        return row;
      }
      const blocked = state.steer_receipts?.some(
        (row) =>
          row.job_id === source.id &&
          row.execution_id === executionId &&
          !released(row) &&
          row.progress !== 'injected'
      );
      if (blocked)
        throw new Error('Steer operation already claimed this execution; check its receipt.');
      (state.pending_followups ??= []).push({
        job_id: source.id,
        execution_id: executionId,
        child_id: childId,
        dispatcher_pid: process.pid,
        created_at: new Date().toISOString(),
      });
      return childId;
    },
    { skipNull: true }
  );
}

export function settleFollowup(state, childId, steer) {
  if (steer) {
    const row = operation(state, steer.ctx, ['verifying']);
    const current = state.jobs.find((job) => job.id === steer.ctx.job.id);
    if (
      !row ||
      row.reserved_job_id !== childId ||
      launchChanged(current, steer.verified.job) ||
      state.jobs.some(
        (job) =>
          job.id === childId ||
          job.continued_from === current.id ||
          job.restarted_from === current.id
      )
    )
      throw new Error('Steer reservation changed');
    Object.assign(row, {
      progress: 'continued',
      continued_job_id: childId,
      updated_at: new Date().toISOString(),
    });
  } else if (state.pending_followups) {
    state.pending_followups = state.pending_followups.filter((item) => item.child_id !== childId);
    if (!state.pending_followups.length) delete state.pending_followups;
  }
}
