import { etagMatches } from './board-cache.mjs';
import {
  enabledAgentsMap,
  globalConfigFilePath,
  isSameDirPath,
  loadEffectiveConfig,
  patchGlobalConfig,
  setGlobalConfigValue,
  workspaceTrajectoryDir,
} from './config.mjs';
import { DRIVERS } from './drivers/index.mjs';
import { effortsForDriver } from './driver-capabilities.mjs';
import { buildRedactedMarkdownExport } from './export-markdown.mjs';
import {
  archiveWorkspaceJobs,
  deleteTrajectoryById,
  deleteWorkspaceJobs,
  hasTrajectoryById,
  listAllTrajectories,
  openGlobalConfigFile,
  readJobWorkspaceDiff,
  resolveTrajectoryDirById,
  resolveTrajectoryWorkspaceById,
  runEnvironmentDoctor,
} from './job-manage.mjs';
import { loadState, loadTrajectoryJobs, lookupJob, repoRoot } from './job-store.mjs';
import { discoverAllModelsAsync } from './model-catalog.mjs';
import {
  cancelBoardJob,
  listWorkspaceBoard,
  readBoardJobDetail,
  resolveBoardWorkspace,
} from './sidebar-state.mjs';
import { dispatchSend, formatSendJsonPayload } from './dispatch-service.mjs';
import { launchHandoffJob } from './handoff.mjs';
import { dispatchJobCallbacks } from './job-callbacks.mjs';
import { collectUsageLedger } from './usage-ledger.mjs';
import { discoverAllTargetsAsync } from './targets.mjs';
import { continueJobFromControl, restartJobFromControl } from './sidecar/exec-actions.mjs';
import { cleanupManagedWorktree, listManagedWorktrees } from './worktree.mjs';

export const GLOBAL_CONTROL_ACTIONS = new Set([
  'settings:get',
  'settings:patch',
  'models',
  'config',
  'trajectories:list',
  'trajectory:delete',
  'doctor',
  'usage',
  'open-config',
]);

const TARGETS_CACHE_TTL_MS = 30_000;
let targetsCache = { at: 0, value: null };
let targetsInFlight = null;

async function getCachedTargetsAsync() {
  const now = Date.now();
  if (targetsCache.value && now - targetsCache.at < TARGETS_CACHE_TTL_MS) {
    return targetsCache.value;
  }
  if (!targetsInFlight) {
    targetsInFlight = discoverAllTargetsAsync()
      .then((value) => {
        targetsCache = { at: Date.now(), value };
        return value;
      })
      .finally(() => {
        targetsInFlight = null;
      });
  }
  return targetsInFlight;
}

function extractJobId(payload) {
  return String(payload?.id || payload?.jobId || '').trim();
}

function describeDefaultEffectiveModel(driver, { kind, config, scope }) {
  const { model, effort } = driver.resolveConfig({ kind, config });
  const modelKey = kind === 'ask' ? 'askModel' : 'model';
  const effortKey = kind === 'ask' ? 'askEffort' : 'effort';
  const efforts =
    typeof driver.effortsForModel === 'function'
      ? driver.effortsForModel(model, config)
      : effortsForDriver(driver.id);
  return {
    model,
    baseModel: model,
    effort,
    efforts,
    modelSource: scope(modelKey),
    effortSource: scope(effortKey),
  };
}

function readEffectiveModelConfig(workspace) {
  const { config, overrides } = loadEffectiveConfig({
    workspaceRoot: workspace ? resolveBoardWorkspace(workspace) : null,
  });
  const effective = {};
  for (const [id, driver] of Object.entries(DRIVERS)) {
    const scope = (key) => overrides['defaults.' + id + '.' + key]?.scope || 'builtin';
    const entry = {
      efforts: effortsForDriver(id),
      effortEncodedInModel: Boolean(driver.capabilities?.effortEncodedInModel),
    };
    for (const kind of ['send', 'ask']) {
      entry[kind] =
        typeof driver.describeEffectiveModel === 'function'
          ? driver.describeEffectiveModel({ kind, config, overrides, scope })
          : describeDefaultEffectiveModel(driver, { kind, config, scope });
    }
    effective[id] = entry;
  }
  return { defaults: config.defaults, mappings: config.mappings, effective };
}

export function resolveControlWorkspace({
  workspace,
  trajectoryId,
  fallback = null,
  action = null,
} = {}) {
  const traj = typeof trajectoryId === 'string' ? trajectoryId.trim() : '';
  if (traj) {
    const trajDir = resolveTrajectoryDirById(traj);
    if (!trajDir) {
      return {
        ok: false,
        existsEmpty: hasTrajectoryById(traj),
        error: 'Unknown or invalid trajectoryId.',
      };
    }
    // Legacy dirs can lack workspace_root; callers then operate on trajectoryDir directly.
    const trajWorkspace = resolveTrajectoryWorkspaceById(traj, { includeJobCwd: true });
    return {
      ok: true,
      workspace: trajWorkspace,
      trajectoryDir: shouldIsolateTrajectory(trajWorkspace, trajDir, action) ? trajDir : null,
    };
  }
  const ws = workspace || fallback || process.cwd();
  return { ok: true, workspace: ws, trajectoryDir: null };
}

// A live repo trajectory keeps repo-family resolution so sibling worktree jobs stay visible and
// operable; only legacy/drifted dirs (or an explicit `trajectory:jobs` read) pin one directory.
function shouldIsolateTrajectory(workspace, trajDir, action) {
  if (action === 'trajectory:jobs') return true;
  if (!workspace) return true;
  try {
    return !isSameDirPath(workspaceTrajectoryDir(repoRoot(workspace)), trajDir);
  } catch {
    return true;
  }
}

async function handleSettingsGet(workspace, payload) {
  const opts = { workspaceRoot: workspace ? resolveBoardWorkspace(workspace) : null };
  const loaded = loadEffectiveConfig(opts);
  const body = {
    ok: true,
    config: loaded.config,
    overrides: loaded.overrides,
    enabled_agents: enabledAgentsMap(loaded.config),
    config_path: globalConfigFilePath(),
  };
  if (payload?.includeTargets) body.targets = await getCachedTargetsAsync();
  return { ok: true, status: 200, body };
}

function handleSettingsPatch(workspace, payload) {
  const patch = payload?.patch && typeof payload.patch === 'object' ? payload.patch : payload;
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    return {
      ok: false,
      status: 400,
      body: { ok: false, error: 'settings:patch requires a patch object.' },
    };
  }
  try {
    const applied = patchGlobalConfig(patch);
    const opts = { workspaceRoot: workspace ? resolveBoardWorkspace(workspace) : null };
    const loaded = loadEffectiveConfig(opts);
    return {
      ok: true,
      status: 200,
      body: {
        ok: true,
        path: applied.path,
        config: loaded.config,
        enabled_agents: enabledAgentsMap(loaded.config),
      },
    };
  } catch (err) {
    return { ok: false, status: 400, body: { ok: false, error: err.message } };
  }
}

function handleConfigSet(workspace, payload) {
  const target = String(payload?.target || '').trim();
  const key = String(payload?.key || '').trim();
  const value = payload?.value;
  if (!target || !key) {
    return {
      ok: false,
      status: 400,
      body: { ok: false, error: 'Config requires both target and key.' },
    };
  }
  // `JSON.stringify` drops `undefined`; persisting it would write the literal string "undefined".
  if (value === undefined || value === '') {
    return {
      ok: false,
      status: 400,
      body: { ok: false, error: 'Config requires a non-empty value.' },
    };
  }
  try {
    const applied = setGlobalConfigValue(
      `defaults.${target}.${key}=${value === null ? 'null' : value}`
    );
    return {
      ok: true,
      status: 200,
      body: { ok: true, ...applied, ...readEffectiveModelConfig(workspace) },
    };
  } catch (err) {
    return { ok: false, status: 400, body: { ok: false, error: err.message } };
  }
}

async function handleModels(workspace, payload) {
  const target = typeof payload?.target === 'string' ? payload.target.trim() : '';
  const result = await discoverAllModelsAsync({
    targets: target ? [target] : undefined,
    refresh: Boolean(payload?.refresh),
    fast: Boolean(payload?.fast),
  });
  return {
    ok: true,
    status: 200,
    body: { ok: true, ...result, ...readEffectiveModelConfig(workspace) },
  };
}

async function handleDelete(workspace, payload, trajectoryDir) {
  const ids = Array.isArray(payload?.ids) ? payload.ids : payload?.id ? [payload.id] : [];
  const res = await deleteWorkspaceJobs(workspace, {
    ids,
    includeThread: Boolean(payload?.includeThread),
    includeFlowChildren: Boolean(payload?.includeFlowChildren),
    cancelRunning: Boolean(payload?.cancelRunning),
    trajectoryDir,
  });
  const status = res.ok ? 200 : res.not_found?.length ? 404 : 400;
  return { ok: res.ok, status, body: res };
}

function handleArchive(workspace, payload, trajectoryDir) {
  const ids = Array.isArray(payload?.ids) ? payload.ids : payload?.id ? [payload.id] : [];
  const res = archiveWorkspaceJobs(workspace, {
    ids,
    includeThread: payload?.includeThread !== false,
    includeFlowChildren: Boolean(payload?.includeFlowChildren),
    archived: payload?.archived !== false,
    trajectoryDir,
  });
  return { ok: res.ok, status: res.ok ? 200 : 400, body: res };
}

function handleListAction({
  workspace,
  trajectoryDir,
  sessionId,
  payload,
  liveTitles,
  currentHost,
}) {
  const singleDir =
    trajectoryDir ||
    (payload?.trajectoryId ? resolveTrajectoryDirById(payload.trajectoryId) : null);
  const board = listWorkspaceBoard(workspace, {
    callerSessionId: sessionId,
    currentHost,
    trajectoryDir: singleDir,
    liveTitles,
  });
  if (etagMatches(payload?.etag, board.etag)) {
    return { ok: true, status: 200, body: { ok: true, not_modified: true, etag: board.etag } };
  }
  return { ok: true, status: 200, body: { ok: true, ...board } };
}

function handleJobLookupAction(workspace, payload, reader) {
  const id = extractJobId(payload);
  if (!id) return { ok: false, status: 400, body: { ok: false, error: 'Missing job id' } };
  const result = reader(workspace, id, payload);
  return { ok: result.ok, status: result.ok ? 200 : 404, body: result };
}

async function handleCancelAction({ workspace, trajectoryDir, payload, currentHost }) {
  const id = extractJobId(payload);
  if (!id) return { ok: false, status: 400, body: { ok: false, error: 'Missing job id' } };
  const res = await cancelBoardJob(workspace, id, { trajectoryDir });
  const status = currentHost === 'dsh' && !res.ok ? (res.status === null ? 404 : 400) : 200;
  return { ok: res.ok, status, body: res };
}

function buildControlSendOptions({ workspace, sessionId, payload, currentHost, cwd }) {
  const p = payload || {};
  return {
    to: p.to,
    prompt: p.prompt,
    cwd,
    workspaceRoot: workspace || undefined,
    readonly: p.readonly,
    restricted: Boolean(p.restricted),
    unrestricted: Boolean(p.unrestricted),
    explicitConfigPath: p.explicitConfigPath || p.config || null,
    raw: Boolean(p.raw),
    model: p.model,
    effort: p.effort,
    timeout: p.timeout,
    worktree: p.worktree === 'auto' ? true : p.worktree,
    mirrorEnv: Boolean(p.mirrorEnv || p.mirror_env),
    verifyCmd: p.verifyCmd || p.verify || null,
    callerHost: p.callerHost || currentHost || null,
    callerSessionId: p.callerSessionId || sessionId || null,
    callerSessionTitle: p.callerSessionTitle || null,
  };
}

function handleSendAction({ workspace, sessionId, payload, currentHost }) {
  const cwd = payload?.cwd || workspace;
  if (!cwd) {
    return { ok: false, status: 400, body: { ok: false, error: 'Missing workspace.' } };
  }
  try {
    const opts = buildControlSendOptions({ workspace, sessionId, payload, currentHost, cwd });
    const { record } = dispatchSend(opts);
    return {
      ok: true,
      status: 200,
      body: { ok: true, ...formatSendJsonPayload(record), job: record },
    };
  } catch (err) {
    return {
      ok: false,
      status: 400,
      body: { ok: false, error: err?.message || 'Send failed.' },
    };
  }
}

function handleHandoffAction({ workspace, trajectoryDir, payload }) {
  const res = launchHandoffJob({
    workspace,
    trajectoryDir,
    jobId: payload?.id || payload?.jobId,
    to: payload?.to,
    prompt: payload?.prompt || '',
    model: payload?.model,
    effort: payload?.effort,
    timeout: payload?.timeout,
    readonly: payload?.readonly,
  });
  return { ok: res.ok, status: res.status, body: res.body };
}

async function handleCallbackRetry({ workspace, trajectoryDir, payload }) {
  const id = extractJobId(payload);
  const kind = String(payload?.kind || payload?.callbackKind || '').trim();
  if (!id) {
    return { ok: false, status: 400, body: { ok: false, error: 'Missing job id' } };
  }
  if (kind !== 'webhook' && kind !== 'command') {
    return {
      ok: false,
      status: 400,
      body: { ok: false, error: 'kind must be "webhook" or "command".' },
    };
  }
  let job = null;
  let stateRoot = null;
  let configRoot = null;
  if (trajectoryDir) {
    job = loadTrajectoryJobs(trajectoryDir).find((item) => item?.id === id) || null;
    const wsRoot = job?.cwd || workspace || process.cwd();
    configRoot = resolveBoardWorkspace(wsRoot);
    stateRoot = repoRoot(wsRoot);
  } else {
    const ws = resolveBoardWorkspace(workspace || process.cwd());
    const found = lookupJob(id, repoRoot(ws));
    if (found?.job) {
      job = found.job;
      stateRoot = found.root || repoRoot(ws);
      configRoot = ws;
    }
  }
  if (!job) {
    return { ok: false, status: 404, body: { ok: false, error: `Job "${id}" not found.` } };
  }
  const receipts = Array.isArray(job.callback_receipts) ? job.callback_receipts : [];
  const previous = receipts.find((item) => item?.kind === kind) || null;
  if (!previous) {
    return {
      ok: false,
      status: 400,
      body: { ok: false, error: 'No delivery record for the selected channel.' },
    };
  }
  if (previous.status === 'unknown' || previous.outcome_unknown) {
    return {
      ok: false,
      status: 409,
      body: {
        ok: false,
        code: 'callback_outcome_unknown',
        error: 'Delivery outcome unknown. Verify with the receiver before taking further action.',
      },
    };
  }
  if (previous.status !== 'failed') {
    return {
      ok: false,
      status: 400,
      body: {
        ok: false,
        error: 'Only a failed channel configured for the current execution can be retried.',
      },
    };
  }
  const { config } = loadEffectiveConfig({ workspaceRoot: configRoot });
  const [receipt] = await dispatchJobCallbacks(job, {
    config,
    root: stateRoot,
    retryKind: kind,
    resultText: job.callback_summary,
  });
  if (!receipt) {
    return {
      ok: false,
      status: 400,
      body: {
        ok: false,
        error: 'Only a failed channel configured for the current execution can be retried.',
      },
    };
  }
  let latest = null;
  try {
    latest = loadState(stateRoot).jobs?.find((item) => item?.id === id) || null;
  } catch {}
  if (!latest) {
    latest = {
      ...job,
      callback_receipts: receipts.map((item) => (item?.kind === kind ? receipt : item)),
    };
  }
  return { ok: true, status: 200, body: { ok: true, receipt, job: latest } };
}

function handleWorktreeCleanup({ workspace, payload }) {
  if (!workspace) {
    return { ok: false, status: 400, body: { ok: false, error: 'Missing workspace.' } };
  }
  const res = cleanupManagedWorktree(
    resolveBoardWorkspace(workspace),
    payload?.name || payload?.path || '',
    { force: Boolean(payload?.force) }
  );
  return { ok: res.ok, status: res.ok ? 200 : res.dirty ? 409 : 400, body: res };
}

function handleTrajectoriesList({ workspace, liveTitles, currentHost }) {
  const trajectories = listAllTrajectories({
    activeWorkspace: workspace || null,
    currentHost,
  });
  const hasTitles = Object.keys(liveTitles).length > 0;
  return {
    ok: true,
    status: 200,
    body: { ok: true, trajectories, ...(hasTitles ? { session_titles: liveTitles } : {}) },
  };
}

function handleTrajectoryDelete({ workspace, payload }) {
  const trajectoryId = String(payload?.trajectoryId || payload?.id || '').trim();
  if (!trajectoryId) {
    return { ok: false, status: 400, body: { ok: false, error: 'Missing trajectoryId.' } };
  }
  const activeWs = workspace ? resolveBoardWorkspace(workspace) : null;
  const res = deleteTrajectoryById(trajectoryId, {
    activeWorkspace: activeWs,
    includeExtras: Boolean(payload?.includeExtras),
    dryRun: Boolean(payload?.dryRun),
  });
  return { ok: res.ok, status: res.status || (res.ok ? 200 : 400), body: res };
}

const CONTROL_ACTION_HANDLERS = {
  list: handleListAction,
  'trajectory:jobs': handleListAction,
  detail: ({ workspace, trajectoryDir, payload }) =>
    handleJobLookupAction(workspace, payload, (ws, id, p) =>
      readBoardJobDetail(ws, id, {
        full: Boolean(p?.full),
        trajectoryDir,
        sinceOffset: p?.sinceOffset,
        timelineOnly: p?.timelineOnly,
      })
    ),
  diff: ({ workspace, trajectoryDir, payload }) =>
    handleJobLookupAction(workspace, payload, (ws, id) =>
      readJobWorkspaceDiff(ws, id, { trajectoryDir })
    ),
  'export-markdown': ({ workspace, trajectoryDir, payload }) =>
    handleJobLookupAction(workspace, payload, (ws, id, p) =>
      buildRedactedMarkdownExport(ws, id, {
        includeThread: p?.includeThread !== false,
        trajectoryDir,
      })
    ),
  cancel: handleCancelAction,
  delete: ({ workspace, trajectoryDir, payload }) =>
    handleDelete(workspace, payload, trajectoryDir),
  archive: ({ workspace, trajectoryDir, payload }) =>
    handleArchive(workspace, payload, trajectoryDir),
  send: handleSendAction,
  continue: ({ workspace, trajectoryDir, payload }) =>
    continueJobFromControl({ workspace, trajectoryDir, payload }),
  restart: ({ workspace, trajectoryDir, payload }) =>
    restartJobFromControl({ workspace, trajectoryDir, payload }),
  handoff: handleHandoffAction,
  'callback:retry': handleCallbackRetry,
  'worktree:list': ({ workspace }) => {
    if (!workspace) {
      return { ok: false, status: 400, body: { ok: false, error: 'Missing workspace.' } };
    }
    const res = listManagedWorktrees(resolveBoardWorkspace(workspace));
    return { ok: res.ok, status: 200, body: res };
  },
  'worktree:cleanup': handleWorktreeCleanup,
  models: ({ workspace, payload }) => handleModels(workspace, payload),
  config: ({ workspace, payload }) => handleConfigSet(workspace, payload),
  'settings:get': ({ workspace, payload }) => handleSettingsGet(workspace, payload),
  'settings:patch': ({ workspace, payload }) => handleSettingsPatch(workspace, payload),
  'trajectories:list': handleTrajectoriesList,
  'trajectory:delete': handleTrajectoryDelete,
  doctor: ({ workspace }) => ({
    ok: true,
    status: 200,
    body: runEnvironmentDoctor({ workspaceRoot: workspace }),
  }),
  usage: ({ workspace, payload }) => ({
    ok: true,
    status: 200,
    body: collectUsageLedger({
      workspace: workspace || null,
      allWorkspaces: Boolean(payload?.allWorkspaces),
      days: payload?.days !== undefined ? Number(payload.days) : 30,
    }),
  }),
  'open-config': ({ payload }) => {
    const res = openGlobalConfigFile({ dryRun: Boolean(payload?.dryRun) });
    return { ok: res.ok, status: res.ok ? 200 : 500, body: res };
  },
};

export async function executeControlAction({
  action,
  workspace = null,
  trajectoryDir = null,
  sessionId = null,
  payload = {},
  liveTitles = {},
  currentHost = 'agy',
} = {}) {
  const act = String(action || 'list').trim();
  const handler = Object.prototype.hasOwnProperty.call(CONTROL_ACTION_HANDLERS, act)
    ? CONTROL_ACTION_HANDLERS[act]
    : null;
  if (!handler) {
    return {
      ok: false,
      status: 400,
      body: { ok: false, error: `Unknown control action "${act}"` },
    };
  }
  return handler({ workspace, trajectoryDir, sessionId, payload, liveTitles, currentHost });
}
