import path from 'node:path';
import { readBoardPreferences } from './board-cache.mjs';
import { workspaceTrajectoryDir } from './config.mjs';
import { CONFIG_SET_TARGETS } from './config-patch.mjs';
import { executeControlAction, resolveControlWorkspace } from './control-actions.mjs';
import { isJobVisibleToHost, normalizeHostId, resolveHostSessions } from './host-sessions.mjs';
import { listAllTrajectories } from './job-manage.mjs';
import { loadTrajectoryJobs, repoRoot } from './job-store.mjs';
import { validateToolCwd } from './mcp/exec.mjs';
import { listWorkspaceBoard, readBoardJobDetail } from './sidebar-state.mjs';

function belongsToThread(job, sessionId) {
  const caller = job.root_caller;
  return (
    !job.archived_at &&
    normalizeHostId(caller?.host || job.caller_host) === 'codex' &&
    (caller?.session_id || job.caller_session_id) === sessionId
  );
}

function contextFor(surface, sessionId) {
  const thread = surface === 'thread';
  if (thread && !sessionId) return { identified: false };
  const trajectories = listAllTrajectories({ currentHost: 'codex' });
  if (!thread) return { trajectories, primary: trajectories.find((row) => row.total)?.id };
  // 入口参数为空。优先按当前会话归属匹配；新会话回退到已有工作区候选，避免误用插件目录。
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
  const roots = threadRoots.length
    ? threadRoots
    : [...new Set(existing.map((row) => row.workspace_root))];
  const resolved = resolveHostSessions([{ host: 'codex', sessionId }], { currentHost: 'codex' });
  const sessionTitle = resolved.flat[`codex:${sessionId}`] || resolved.flat[sessionId] || null;
  return {
    identified: true,
    sessionId,
    sessionTitle,
    workspace: threadRoots.length === 1 ? threadRoots[0] : null,
    roots,
  };
}

function resolveThread(payload, sessionId) {
  if (!sessionId || sessionId !== payload.sessionId)
    throw new Error('Open Braid in the current Codex thread.');
  const cwd = payload.workspace;
  if (typeof cwd !== 'string' || !path.isAbsolute(cwd))
    throw new Error('Enter an absolute workspace path.');
  const checked = validateToolCwd(cwd);
  if (!checked.ok) throw new Error(checked.error);
  const workspace = repoRoot(checked.cwd);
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

function checkTargets({ trajectoryDir, jobFilter }, payload) {
  const jobs = loadTrajectoryJobs(trajectoryDir).filter(jobFilter);
  const ids = payload.ids || [payload.id];
  if (!Array.isArray(ids) || !ids.length || !ids.every((id) => jobs.some((job) => job.id === id))) {
    throw new Error('Task unavailable in this view.');
  }
}

const SETTINGS_ACTIONS = new Set(['models', 'settings:get', 'settings:patch', 'config', 'doctor']);

function dispatchInput(payload) {
  const { to, prompt, model, effort, readonly } = payload;
  if (!CONFIG_SET_TARGETS.has(to) || typeof prompt !== 'string' || !prompt.trim()) {
    throw new Error('Select an agent and enter a prompt.');
  }
  const input = { cwd: payload.workspace, to, prompt };
  if (typeof readonly === 'boolean') input.readonly = readonly;
  for (const [key, value] of Object.entries({ model, effort })) {
    if (value === undefined) continue;
    if (typeof value !== 'string' || !value.trim()) throw new Error('Invalid ' + key);
    input[key] = value.trim();
  }
  return input;
}

export async function boardAction({ surface, action, payload = {} }, sessionId, send) {
  const thread = surface === 'thread';
  if (!thread && surface !== 'global') throw new Error('Unknown Braid surface.');
  if (action === 'context') return contextFor(surface, sessionId);
  if (!thread && action === 'trajectories:list') {
    return { ok: true, trajectories: listAllTrajectories({ currentHost: 'codex' }) };
  }
  if (!thread && action === 'list' && !payload.trajectoryId) {
    return { ok: true, jobs: [], ...readBoardPreferences(null) };
  }
  // 全局设置在首次派发前也可使用。会话设置读取该工作区的覆盖值。
  const threadScope = thread ? resolveThread(payload, sessionId) : null;
  if (SETTINGS_ACTIONS.has(action)) {
    const result = await executeControlAction({
      action,
      payload,
      currentHost: 'codex',
      workspace: threadScope?.workspace ?? null,
    });
    return result.body;
  }
  if (thread && action === 'send') return send(dispatchInput(payload));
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
    const board = listWorkspaceBoard(workspace, {
      currentHost: 'codex',
      callerSessionId: sessionId,
      trajectoryDir,
      jobFilter,
    });
    if (!sessionId) board.ui = readBoardPreferences(null).ui;
    return { ok: true, ...board };
  }
  if (action === 'detail') {
    return readBoardJobDetail(workspace, payload.id, {
      trajectoryDir,
      jobFilter,
      full: payload.full,
      sinceOffset: payload.sinceOffset,
      timelineOnly: payload.timelineOnly,
    });
  }
  const allowed = ['diff', 'continue', 'handoff', 'cancel', 'delete'];
  if (!sessionId) allowed.push('archive');
  if (!allowed.includes(action)) throw new Error('Unknown board action.');
  const args =
    action === 'archive' || action === 'delete'
      ? payload
      : { id: payload.id, prompt: payload.prompt, to: payload.to };
  checkTargets(scope, args);
  const response = await executeControlAction({
    action,
    workspace,
    trajectoryDir,
    currentHost: 'codex',
    payload: args,
  });
  return response.body;
}
