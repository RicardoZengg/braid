import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readBoardPreferences } from './board-cache.mjs';
import { isSameDirPath, workspaceTrajectoryDir } from './config.mjs';
import { CONFIG_SET_TARGETS } from './config-patch.mjs';
import {
  executeControlAction,
  isSteerAction,
  resolveControlWorkspace,
} from './control-actions.mjs';
import { createCodexDeletedProbe, reconcileDeletedHostSessions } from './host-session-sync.mjs';
import {
  isJobVisibleToHost,
  listCodexStateDbs,
  loadDatabaseSync,
  normalizeHostId,
  openCodexStateDbReadOnly,
  resolveCodexHome,
  resolveHostSessions,
} from './host-sessions.mjs';
import { listAllTrajectories } from './job-manage.mjs';
import { readWithWorkerProbe } from './process-tree.mjs';
import { loadTrajectoryJobs, repoRoot } from './job-store.mjs';
import { validateToolCwd } from './mcp/exec.mjs';
import { listWorkspaceBoard, readBoardJobDetail } from './sidebar-state.mjs';

const ROLLOUT_HEAD_CHUNK = 64 * 1024;
const ROLLOUT_HEAD_LIMIT = 1024 * 1024;

function isSafeCodexThreadId(sessionId) {
  return (
    typeof sessionId === 'string' &&
    sessionId.length > 0 &&
    sessionId.length <= 256 &&
    !/[/\\\0]/u.test(sessionId) &&
    !sessionId.includes('..')
  );
}

function normalizeCodexCwd(raw) {
  if (typeof raw !== 'string') return null;
  let value = raw.trim();
  if (!value || value.includes('\0')) return null;
  if (/^\\\\\?\\UNC\\/iu.test(value)) value = `\\\\${value.slice(8)}`;
  else if (value.startsWith('\\\\?\\')) value = value.slice(4);
  if (!path.isAbsolute(value)) return null;
  const checked = validateToolCwd(value);
  return checked.ok ? repoRoot(checked.cwd) : null;
}

function readCodexStateCwd(sessionId, home) {
  const DatabaseSync = loadDatabaseSync();
  if (!DatabaseSync) return null;
  for (const dbPath of listCodexStateDbs(home)) {
    let db;
    try {
      db = openCodexStateDbReadOnly(dbPath, DatabaseSync);
      const row = db.prepare('SELECT cwd FROM threads WHERE id = ?').get(sessionId);
      const workspace = normalizeCodexCwd(row?.cwd);
      if (workspace) return workspace;
    } catch {
      // 忽略正在迁移或被锁定的状态库，回退到旧库或 rollout 首行。
    } finally {
      try {
        db?.close();
      } catch {}
    }
  }
  return null;
}

function readFirstJsonLine(filePath) {
  let fd;
  try {
    fd = fs.openSync(filePath, 'r');
    const chunks = [];
    let total = 0;
    while (total < ROLLOUT_HEAD_LIMIT) {
      const size = Math.min(ROLLOUT_HEAD_CHUNK, ROLLOUT_HEAD_LIMIT - total);
      const buf = Buffer.allocUnsafe(size);
      const bytesRead = fs.readSync(fd, buf, 0, size, total);
      if (bytesRead <= 0) break;
      const slice = buf.subarray(0, bytesRead);
      const nl = slice.indexOf(0x0a);
      chunks.push(nl === -1 ? slice : slice.subarray(0, nl));
      if (nl !== -1) break;
      total += bytesRead;
    }
    const line = Buffer.concat(chunks)
      .toString('utf8')
      .replace(/^\uFEFF/u, '')
      .replace(/\r$/u, '')
      .trim();
    return line ? JSON.parse(line) : null;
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

function readCodexRolloutCwd(sessionId, home) {
  const suffix = `-${sessionId}.jsonl`;
  for (const dir of ['sessions', 'archived_sessions']) {
    const root = path.join(home, dir);
    let entries;
    try {
      entries = fs.readdirSync(root, { recursive: true, encoding: 'utf8' });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const base = path.basename(entry);
      if (!base.startsWith('rollout-') || !base.endsWith(suffix)) continue;
      const meta = readFirstJsonLine(path.join(root, entry));
      const metaId = meta?.payload?.id ?? meta?.id;
      if (metaId && metaId !== sessionId) continue;
      const workspace = normalizeCodexCwd(meta?.payload?.cwd ?? meta?.cwd);
      if (workspace) return workspace;
    }
  }
  return null;
}

export function resolveCodexThreadWorkspace(sessionId, { codexHome = null } = {}) {
  if (!isSafeCodexThreadId(sessionId)) return null;
  const home = resolveCodexHome(codexHome);
  return readCodexStateCwd(sessionId, home) || readCodexRolloutCwd(sessionId, home);
}

function belongsToThread(job, sessionId) {
  const caller = job.root_caller;
  return (
    !job.archived_at &&
    normalizeHostId(caller?.host || job.caller_host) === 'codex' &&
    (caller?.session_id || job.caller_session_id) === sessionId
  );
}

async function readGlobalPrimaryBoard(trajectoryId) {
  if (!trajectoryId) return null;
  try {
    const scope = resolveGlobal({ trajectoryId });
    const board = await readWithWorkerProbe((probe) =>
      listWorkspaceBoard(scope.workspace, {
        probe,
        currentHost: 'codex',
        callerSessionId: null,
        trajectoryDir: scope.trajectoryDir,
        jobFilter: scope.jobFilter,
      })
    );
    board.ui = readBoardPreferences(null).ui;
    return { ok: true, ...board };
  } catch {
    return null;
  }
}

// A deleted Codex thread takes its delegated history with it; keep the sweep off the board path.
function scheduleCodexDeletedReconcile({
  workspace,
  trajectoryDir,
  allWorkspaces,
  liveSessionIds,
} = {}) {
  const configured = process.env.CODEX_HOME;
  if (process.env.NODE_TEST_CONTEXT) {
    const defaultHome = path.join(os.homedir(), '.codex');
    if (!configured || isSameDirPath(configured, defaultHome)) return;
  }
  // Defer past the current response turn so synchronous SQLite/rollout probes never block paint.
  const codexHome = resolveCodexHome(configured);
  const timer = setTimeout(() => {
    void reconcileDeletedHostSessions({
      host: 'codex',
      probeDeleted: createCodexDeletedProbe({ codexHome }),
      workspace,
      trajectoryDir,
      allWorkspaces,
      liveSessionIds,
    }).catch(() => {});
  }, 0);
  timer.unref?.();
}

const codexTrajectories = () =>
  readWithWorkerProbe((probe) => listAllTrajectories({ currentHost: 'codex', probe }));

async function contextFor(surface, sessionId) {
  const thread = surface === 'thread';
  if (thread && !sessionId) return { identified: false };
  const trajectories = await codexTrajectories();
  if (!thread) {
    scheduleCodexDeletedReconcile({ allWorkspaces: true });
    const primary = trajectories.find((row) => row.total)?.id;
    return { trajectories, primary, primaryBoard: await readGlobalPrimaryBoard(primary) };
  }
  // 入口参数为空。优先按当前会话归属匹配；新会话读取 Codex 本地线程 cwd，缺失时再回退到已有工作区候选。
  const existing = trajectories.filter((row) => row.workspace_exists && row.workspace_root);
  const threadRoots = [
    ...new Set(
      existing
        .filter((row) =>
          loadTrajectoryJobs(row.trajectory_dir).some((job) => belongsToThread(job, sessionId))
        )
        .map((row) => row.workspace_root)
    ),
  ];
  const codexWorkspace = threadRoots.length === 0 ? resolveCodexThreadWorkspace(sessionId) : null;
  const workspace = threadRoots.length === 1 ? threadRoots[0] : codexWorkspace;
  const roots = threadRoots.length
    ? threadRoots
    : workspace
      ? [workspace]
      : [...new Set(existing.map((row) => row.workspace_root))];
  const resolved = resolveHostSessions([{ host: 'codex', sessionId }], { currentHost: 'codex' });
  const sessionTitle = resolved.flat[`codex:${sessionId}`] || resolved.flat[sessionId] || null;
  return {
    identified: true,
    sessionId,
    sessionTitle,
    workspace,
    roots,
  };
}

function resolveThread(payload, sessionId, action = null) {
  if (!sessionId || sessionId !== payload.sessionId)
    throw new Error('Open Braid in the current Codex thread.');
  const cwd = payload.workspace;
  if (typeof cwd !== 'string' || !path.isAbsolute(cwd))
    throw new Error('Enter an absolute workspace path.');
  let workspace;
  if (action === 'steer:receipt' && !fs.existsSync(cwd)) {
    workspace = repoRoot(path.resolve(cwd));
  } else {
    const checked = validateToolCwd(cwd);
    if (!checked.ok) throw new Error(checked.error);
    workspace = repoRoot(checked.cwd);
  }
  const trajectoryDir = workspaceTrajectoryDir(workspace);
  if (payload.trajectoryId && payload.trajectoryId !== path.basename(trajectoryDir)) {
    throw new Error('Workspace changed. Reopen the task.');
  }
  return { workspace, trajectoryDir, jobFilter: (job) => belongsToThread(job, sessionId) };
}

function resolveGlobal(payload) {
  if (!payload.trajectoryId) throw new Error('Choose a workspace in Braid.');
  // 全局视图中的每一行都固定到自己的轨迹，避免同名项目和嵌套仓库相互覆盖。
  const scope = resolveControlWorkspace({
    trajectoryId: payload.trajectoryId,
    action: 'trajectory:jobs',
  });
  if (!scope.ok || !scope.trajectoryDir) throw new Error(scope.error || 'Invalid trajectory');
  return { ...scope, jobFilter: (job) => isJobVisibleToHost(job, 'codex') };
}

function checkTargets({ trajectoryDir, jobFilter }, payload, allowMissing = false) {
  const jobs = new Map(loadTrajectoryJobs(trajectoryDir).map((job) => [job.id, job]));
  const ids = payload.ids || [payload.id];
  // 已删除的行交给批处理返回 not_found。仍存在却不属于当前会话的任务必须拒绝。
  const visible = (id) => {
    if (typeof id !== 'string' || !id.trim() || id !== id.trim()) return false;
    const job = jobs.get(id);
    return job ? jobFilter(job) : allowMissing;
  };
  if (!Array.isArray(ids) || !ids.length || !ids.every(visible)) {
    throw Object.assign(new Error('Task unavailable in this view.'), {
      status: 403,
      code: 'task_unavailable',
    });
  }
}

function controlBody({ ok, status, body }) {
  return ok ? body : { ...body, status, code: body.code || body.reason };
}

const SETTINGS_ACTIONS = new Set([
  'models',
  'settings:get',
  'settings:patch',
  'routing:status',
  'routing:preview',
  'routing:reset',
  'config',
  'doctor',
  'update:check',
  'update:apply',
]);

function validateDispatchCwd(raw) {
  if (typeof raw !== 'string') throw new Error('Invalid cwd');
  const value = raw.trim();
  if (!value || value.includes('\0') || !path.isAbsolute(value)) {
    throw new Error('Enter an absolute working directory path.');
  }
  const checked = validateToolCwd(value);
  if (!checked.ok) throw new Error(checked.error);
  return checked.cwd;
}

function resolveGlobalSendWorkspace(payload) {
  const trajId = typeof payload?.trajectoryId === 'string' ? payload.trajectoryId.trim() : '';
  if (trajId) {
    const scope = resolveControlWorkspace({ trajectoryId: trajId, action: 'send' });
    if (!scope.ok) throw new Error(scope.error || 'Invalid trajectory');
    if (scope.workspace) return repoRoot(validateDispatchCwd(scope.workspace));
  }
  if (typeof payload?.workspace === 'string' && payload.workspace.trim()) {
    return repoRoot(validateDispatchCwd(payload.workspace));
  }
  throw new Error('Choose a workspace in Braid.');
}

function dispatchInput(payload, defaultCwd) {
  const { to, prompt, model, effort, readonly } = payload;
  if (!CONFIG_SET_TARGETS.has(to) || typeof prompt !== 'string' || !prompt.trim()) {
    throw new Error('Select an agent and enter a prompt.');
  }
  const cwdSource =
    typeof payload.cwd === 'string' && payload.cwd.trim() ? payload.cwd : defaultCwd;
  const input = { cwd: validateDispatchCwd(cwdSource), to, prompt };
  if (typeof readonly === 'boolean') input.readonly = readonly;
  for (const [key, value] of Object.entries({ model, effort })) {
    if (value === undefined) continue;
    if (typeof value !== 'string' || !value.trim()) throw new Error('Invalid ' + key);
    input[key] = value.trim();
  }
  if (payload.worktree !== undefined && payload.worktree !== null && payload.worktree !== false) {
    if (typeof payload.worktree === 'boolean') {
      input.worktree = true;
    } else if (typeof payload.worktree === 'string' && payload.worktree.trim()) {
      input.worktree = payload.worktree.trim();
    } else {
      throw new Error('Invalid worktree');
    }
  }
  if (payload.timeout !== undefined && payload.timeout !== null) {
    if (typeof payload.timeout !== 'string' || !payload.timeout.trim()) {
      throw new Error('Invalid timeout');
    }
    input.timeout = payload.timeout.trim();
  }
  if (payload.verifyCmd !== undefined && payload.verifyCmd !== null) {
    if (typeof payload.verifyCmd !== 'string') throw new Error('Invalid verifyCmd');
    const verifyCmd = payload.verifyCmd.trim();
    if (verifyCmd) input.verifyCmd = verifyCmd;
  }
  if (typeof payload.raw === 'boolean') input.raw = payload.raw;
  return input;
}

async function handleThreadSend(threadScope, sessionId, payload) {
  const response = await executeControlAction({
    action: 'send',
    workspace: threadScope.workspace,
    sessionId,
    currentHost: 'codex',
    payload: dispatchInput(payload, threadScope.workspace),
  });
  return controlBody(response);
}

async function handleGlobalSend(payload) {
  const workspace = resolveGlobalSendWorkspace(payload);
  const response = await executeControlAction({
    action: 'send',
    workspace,
    currentHost: 'codex',
    payload: dispatchInput(payload, workspace),
  });
  return controlBody(response);
}

async function handleWorktreeAction({ surface, action, payload, sessionId, threadScope }) {
  const p = payload || {};
  if (surface !== 'thread' && action === 'worktree:list' && p.allWorkspaces === true) {
    const response = await executeControlAction({
      action,
      currentHost: 'codex',
      payload: p,
    });
    return controlBody(response);
  }
  // Worktree cleanup/preflight never goes through `checkTargets`: it has no job id, and the
  // control action itself enforces repo-family scoping, managed bucket bounds, and running-job
  // protection even when `force` is true.
  const scope = threadScope || resolveGlobal(p);
  const response = await executeControlAction({
    action,
    workspace: scope.workspace,
    trajectoryDir: scope.trajectoryDir,
    currentHost: 'codex',
    sessionId,
    payload: p,
  });
  return controlBody(response);
}

async function handleFlowAction({ action, payload, sessionId, threadScope }) {
  const p = payload || {};
  // Global flow rows resolve through their trajectoryId; thread rows stay pinned to threadScope.
  const scope = threadScope || resolveGlobal(p);
  const id = String(p.flowId || p.flow_id || p.id || '').trim();
  if (id) checkTargets(scope, { id });
  const response = await executeControlAction({
    action,
    workspace: scope.workspace,
    trajectoryDir: scope.trajectoryDir,
    currentHost: 'codex',
    sessionId,
    payload: p,
  });
  return controlBody(response);
}

export async function boardAction({ surface, action, payload = {} }, sessionId) {
  const thread = surface === 'thread';
  if (!thread && surface !== 'global') throw new Error('Unknown Braid surface.');
  if (action === 'context') return contextFor(surface, sessionId);
  if (action === 'trajectories:list') {
    return { ok: true, trajectories: await codexTrajectories() };
  }
  if (!thread && action === 'list' && !payload.trajectoryId) {
    return { ok: true, jobs: [], ...readBoardPreferences(null) };
  }
  // 全局设置在首次派发前也可使用。会话设置读取该工作区的覆盖值。
  const threadScope = thread ? resolveThread(payload, sessionId, action) : null;
  if (SETTINGS_ACTIONS.has(action)) {
    const result = await executeControlAction({
      action,
      payload,
      sessionId,
      currentHost: 'codex',
      workspace: threadScope?.workspace ?? null,
    });
    return controlBody(result);
  }
  if (thread && action === 'send') return handleThreadSend(threadScope, sessionId, payload);
  if (!thread && action === 'send') return handleGlobalSend(payload);
  if (
    action === 'worktree:list' ||
    action === 'worktree:cleanup' ||
    action === 'worktree:preflight'
  ) {
    return handleWorktreeAction({
      surface: thread ? 'thread' : 'global',
      action,
      payload,
      sessionId,
      threadScope,
    });
  }
  if (action === 'flow:approve' || action === 'flow:cancel' || action === 'flow:rerun') {
    return handleFlowAction({
      action,
      payload,
      sessionId: thread ? sessionId : null,
      threadScope,
    });
  }
  if (action === 'session:note') {
    const scope = threadScope || resolveGlobal(payload);
    const response = await executeControlAction({
      action,
      workspace: scope.workspace,
      trajectoryDir: scope.trajectoryDir,
      currentHost: 'codex',
      sessionId,
      payload,
    });
    return controlBody(response);
  }
  return workspaceAction(
    threadScope || resolveGlobal(payload),
    action,
    payload,
    thread ? sessionId : null
  );
}

async function workspaceAction(scope, action, payload, sessionId) {
  const { workspace, trajectoryDir, jobFilter } = scope;
  if (action === 'list') {
    scheduleCodexDeletedReconcile(
      sessionId
        ? { workspace, trajectoryDir, liveSessionIds: new Set([sessionId]) }
        : { workspace, trajectoryDir }
    );
    const board = await readWithWorkerProbe((probe) =>
      listWorkspaceBoard(workspace, {
        probe,
        currentHost: 'codex',
        callerSessionId: sessionId,
        trajectoryDir,
        jobFilter,
      })
    );
    if (!sessionId) board.ui = readBoardPreferences(null).ui;
    return { ok: true, ...board };
  }
  if (action === 'detail') {
    return readWithWorkerProbe((probe) =>
      readBoardJobDetail(workspace, payload.id, {
        probe,
        trajectoryDir,
        jobFilter,
        trajectoryId: payload.trajectoryId,
        executionId: payload.executionId,
        currentHost: 'codex',
        sessionId,
        full: payload.full,
        sinceOffset: payload.sinceOffset,
        timelineOnly: payload.timelineOnly,
      })
    );
  }
  if (isSteerAction(action)) {
    const { id, trajectoryId, executionId, operationId, prompt, confirmedWorkerId, previewId } =
      payload;
    checkTargets(scope, { id });
    if (
      !workspace ||
      trajectoryId !== path.basename(trajectoryDir) ||
      (action !== 'steer:receipt' &&
        !isSameDirPath(workspaceTrajectoryDir(repoRoot(workspace)), trajectoryDir))
    )
      throw new Error('Workspace changed. Reopen the task.');
    const response = await executeControlAction({
      action,
      workspace,
      ...(action === 'steer:receipt' ? { trajectoryDir } : {}),
      currentHost: 'codex',
      sessionId,
      steerAccess: { canSteer: true, global: !sessionId },
      payload: { id, trajectoryId, executionId, operationId, prompt, confirmedWorkerId, previewId },
    });
    return controlBody(response);
  }
  const allowed = [
    'diff',
    'export-markdown',
    'handoff-summary',
    'continue',
    'restart',
    'handoff',
    'fork',
    'cancel',
    'delete',
    'callback:retry',
  ];
  if (!sessionId) allowed.push('archive');
  if (!allowed.includes(action)) throw new Error('Unknown board action.');
  const args =
    action === 'archive' || action === 'delete'
      ? payload
      : {
          id: payload.id,
          trajectoryId: payload.trajectoryId,
          executionId: payload.executionId,
          recoveryRevision: payload.recoveryRevision,
          mode: payload.mode,
          prompt: payload.prompt,
          to: payload.to,
          timeout: payload.timeout,
          model: payload.model,
          effort: payload.effort,
          kind: payload.kind,
          attemptId: payload.attemptId,
          worktree: payload.worktree,
          baseCommit: payload.baseCommit ?? payload.base_commit,
          mirrorEnv: payload.mirrorEnv ?? payload.mirror_env,
          readonly: payload.readonly,
        };
  checkTargets(scope, args, action === 'delete' || action === 'archive');
  const response = await executeControlAction({
    action,
    workspace,
    trajectoryDir,
    currentHost: 'codex',
    sessionId,
    payload: args,
  });
  return controlBody(response);
}
