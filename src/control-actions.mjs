import path from 'node:path';
import { etagMatches } from './board-cache.mjs';
import {
  enabledAgentsMap,
  globalConfigFilePath,
  isSameDirPath,
  loadEffectiveConfig,
  patchGlobalConfig,
  routingRevision,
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
import { liveJobStatus, loadState, loadTrajectoryJobs, lookupJob, repoRoot } from './job-store.mjs';
import { discoverAllModelsAsync } from './model-catalog.mjs';
import {
  cancelBoardJob,
  listWorkspaceBoard,
  readBoardJobDetail,
  resolveBoardWorkspace,
} from './sidebar-state.mjs';
import { dispatchSend, formatSendJsonPayload } from './dispatch-service.mjs';
import { launchForkJob } from './fork.mjs';
import { buildCompactHandoffSummary, launchHandoffJob } from './handoff.mjs';
import { dispatchJobCallbacks } from './job-callbacks.mjs';
import { collectUsageLedger } from './usage-ledger.mjs';
import { discoverAllTargetsAsync } from './targets.mjs';
import { continueJobFromControl, restartJobFromControl } from './sidecar/exec-actions.mjs';
import {
  cancelStagedFlowRun,
  rerunStagedFlowWorker,
  resumeStagedFlowWorker,
} from './flow/staged-runner.mjs';
import {
  buildWorktreeDeliverySummary,
  cleanupManagedWorktree,
  listManagedWorktrees,
  preflightManagedWorktree,
} from './worktree.mjs';
import { isInSameRepoFamily, resolveFamilyTrajectories } from './repo-family.mjs';
import { resolveEffectiveRouting } from './config-patch.mjs';
import { getActiveCooldowns, readRoutingState, resetRoutingState } from './routing-state.mjs';
import { saveSessionNote } from './session-tree.mjs';
import {
  applyBraidUpdate,
  checkForUpdate,
  detectInstallMode,
  readCachedUpdateSnapshot,
} from './update-check.mjs';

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
  'worktree:list',
  'worktree:preflight',
  'routing:status',
  'routing:reset',
  'update:check',
  'update:apply',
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

async function handleSettingsGet(workspace, payload, currentHost = 'agy') {
  const opts = { workspaceRoot: workspace ? resolveBoardWorkspace(workspace) : null };
  const loaded = loadEffectiveConfig(opts);
  const body = {
    ok: true,
    config: loaded.config,
    overrides: loaded.overrides,
    enabled_agents: enabledAgentsMap(loaded.config),
    config_path: globalConfigFilePath(),
    // Cached snapshot only: opening Settings must never hit the network.
    update: readCachedUpdateSnapshot({ config: loaded.config, currentHost }),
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
    if (payload?.scope !== undefined && payload.scope !== 'global') {
      throw new Error('settings:patch only supports global settings.');
    }
    const applied = patchGlobalConfig(patch, {
      expectedRoutingRevision: payload?.routing_revision,
    });
    const opts = { workspaceRoot: workspace ? resolveBoardWorkspace(workspace) : null };
    const loaded = loadEffectiveConfig(opts);
    return {
      ok: true,
      status: 200,
      body: {
        ok: true,
        path: applied.path,
        ...(Object.hasOwn(patch, 'routing') && {
          routing_revision: routingRevision(applied.config.routing),
        }),
        config: loaded.config,
        enabled_agents: enabledAgentsMap(loaded.config),
      },
    };
  } catch (err) {
    if (err.code === 'ROUTING_CONFLICT') {
      return { ok: false, status: 409, body: { ok: false, code: err.code, error: err.message } };
    }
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

function handleForkAction({
  workspace,
  trajectoryDir,
  payload,
  sessionId = null,
  currentHost = null,
}) {
  const p = payload || {};
  const res = launchForkJob({
    workspace,
    trajectoryDir,
    jobId: p.id || p.jobId,
    to: p.to,
    prompt: p.prompt ?? '',
    model: p.model,
    effort: p.effort,
    timeout: p.timeout,
    readonly: p.readonly,
    permissions: p.permissions || null,
    explicitConfigPath: p.explicitConfigPath || p.config || null,
    worktree: p.worktree,
    baseCommit: p.baseCommit ?? p.base_commit ?? null,
    mirrorEnv: Boolean(p.mirrorEnv || p.mirror_env),
    callerHost: p.callerHost || currentHost || null,
    callerSessionId: p.callerSessionId || sessionId || null,
    callerSessionTitle: p.callerSessionTitle || null,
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

// The worktree bucket is keyed by the main repo, so one inventory read per repo root is enough.
// Jobs from every trajectory in the repo family are correlated by path or managed name.
function buildWorktreeInventory(workspaceRoot) {
  const res = listManagedWorktrees(workspaceRoot);
  if (!res.ok) return res;
  const family = resolveFamilyTrajectories(res.repo_root).map((entry) => ({
    entry,
    trajectoryId: path.basename(entry.trajectory_dir),
    jobs: loadTrajectoryJobs(entry.trajectory_dir),
  }));
  const worktrees = res.worktrees.map((wt) => {
    const owner = family.find(
      ({ entry }) =>
        (entry.workspace_root && isSameDirPath(entry.workspace_root, wt.path)) ||
        entry.worktree_name === wt.name
    );
    const matched = [];
    for (const item of family) {
      for (const job of item.jobs) {
        if (
          (job.worktree_path && isSameDirPath(job.worktree_path, wt.path)) ||
          job.worktree_name === wt.name
        ) {
          matched.push({ job, trajectoryId: item.trajectoryId });
        }
      }
    }
    let latest = null;
    for (const item of matched) {
      const at = item.job.finished_at || item.job.started_at || '';
      if (!latest || String(at) > String(latest.at)) latest = { ...item, at };
    }
    const running = matched.filter(({ job }) => liveJobStatus(job) === 'running');
    const ownerId = owner?.trajectoryId || null;
    return {
      ...wt,
      repo_root: res.repo_root,
      trajectory_id:
        latest?.trajectoryId || (ownerId && resolveTrajectoryDirById(ownerId) ? ownerId : null),
      job_count: matched.length,
      running_count: running.length,
      running_job_ids: running.map(({ job }) => job.id),
      latest_job_id: latest?.job.id || null,
      latest_job_status: latest ? liveJobStatus(latest.job) : null,
      latest_job_at: latest?.at || null,
      merge_diff_cmd: `git diff HEAD...${wt.branch}`,
      merge_cmd: `git merge --no-ff ${wt.branch}`,
    };
  });
  return { ...res, worktrees };
}

function handleWorktreeList({ workspace, payload }) {
  if (payload?.allWorkspaces === true) {
    const roots = [];
    const worktrees = [];
    for (const traj of listAllTrajectories()) {
      if (!traj?.workspace_root || traj.workspace_exists === false) continue;
      let root;
      try {
        root = repoRoot(traj.workspace_root);
      } catch {
        continue;
      }
      if (roots.some((known) => isSameDirPath(known, root))) continue;
      const inventory = buildWorktreeInventory(root);
      if (!inventory.ok) continue;
      // A linked worktree has its own `repoRoot()` but shares the main repo's managed bucket.
      if (roots.some((known) => isSameDirPath(known, inventory.repo_root))) continue;
      roots.push(inventory.repo_root);
      worktrees.push(...inventory.worktrees);
    }
    return { ok: true, status: 200, body: { ok: true, worktrees } };
  }
  let ws = workspace;
  if (payload?.trajectoryId) {
    const scope = resolveControlWorkspace({ trajectoryId: String(payload.trajectoryId) });
    if (!scope.ok) {
      return { ok: false, status: 404, body: { ok: false, error: scope.error } };
    }
    if (scope.workspace) ws = scope.workspace;
  }
  if (!ws) {
    return { ok: false, status: 400, body: { ok: false, error: 'Missing workspace.' } };
  }
  const inventory = buildWorktreeInventory(resolveBoardWorkspace(ws));
  if (!inventory.ok) {
    return { ok: false, status: 400, body: inventory };
  }
  return {
    ok: true,
    status: 200,
    body: { ok: true, repo_root: inventory.repo_root, worktrees: inventory.worktrees },
  };
}

// Bind workspace-scoped controls to the caller's workspace/repo-family. Client-supplied
// `trajectoryId`, `workspace`, or `repoRoot` can never redirect an operation into another project.
function resolveFamilyBoundScope({ workspace, payload, action = null }) {
  const p = payload || {};
  let ws = workspace;
  const traj = String(p.trajectoryId || '').trim();
  if (traj) {
    const scope = resolveControlWorkspace(
      action ? { trajectoryId: traj, action } : { trajectoryId: traj }
    );
    if (!scope.ok) {
      return { ok: false, status: 404, body: { ok: false, error: scope.error } };
    }
    if (scope.workspace) {
      if (ws && !isInSameRepoFamily(ws, repoRoot(ws), repoRoot(scope.workspace))) {
        return {
          ok: false,
          status: 400,
          body: { ok: false, error: 'trajectoryId does not belong to the workspace repo family.' },
        };
      }
      ws = scope.workspace;
    }
  }
  if (!ws) {
    return { ok: false, status: 400, body: { ok: false, error: 'Missing workspace.' } };
  }
  let root;
  try {
    root = repoRoot(resolveBoardWorkspace(ws));
  } catch (err) {
    return {
      ok: false,
      status: 400,
      body: { ok: false, error: err?.message || 'Invalid workspace.' },
    };
  }
  for (const key of ['workspace', 'repoRoot', 'repo_root']) {
    const raw = p[key];
    if (typeof raw !== 'string' || !raw.trim()) continue;
    let candidate;
    try {
      candidate = repoRoot(resolveBoardWorkspace(raw.trim()));
    } catch {
      return { ok: false, status: 400, body: { ok: false, error: `Invalid payload.${key}.` } };
    }
    if (!isInSameRepoFamily(root, root, candidate)) {
      return {
        ok: false,
        status: 400,
        body: {
          ok: false,
          error: `payload.${key} does not belong to the bound workspace repo family.`,
        },
      };
    }
  }
  return { ok: true, root, workspace: resolveBoardWorkspace(ws) };
}

function handleWorktreeCleanup({ workspace, payload }) {
  const bound = resolveFamilyBoundScope({ workspace, payload, action: 'worktree:cleanup' });
  if (!bound.ok) return bound;
  const res = cleanupManagedWorktree(bound.workspace, payload?.name || payload?.path || '', {
    force: Boolean(payload?.force),
  });
  // `force` may discard edits but never kills running work: a blocked job is a conflict, not a
  // bad request, so the UI can offer an explicit follow-up instead of silently retrying.
  const blocked =
    !res.ok && (res.dirty || (Array.isArray(res.active_jobs) && res.active_jobs.length > 0));
  return { ok: res.ok, status: res.ok ? 200 : blocked ? 409 : 400, body: res };
}

function handleWorktreePreflight({ workspace, payload }) {
  const p = payload || {};
  const bound = resolveFamilyBoundScope({ workspace, payload: p, action: 'worktree:preflight' });
  if (!bound.ok) return bound;
  const target = String(p.name || p.path || '').trim();
  if (!target) {
    return {
      ok: false,
      status: 400,
      body: { ok: false, error: 'Missing worktree name or path.' },
    };
  }
  const rawTargetRef =
    p.target_ref !== undefined && p.target_ref !== null ? p.target_ref : p.targetRef;
  if (rawTargetRef !== undefined && rawTargetRef !== null && typeof rawTargetRef !== 'string') {
    return { ok: false, status: 400, body: { ok: false, error: 'Invalid target ref.' } };
  }
  const targetRef =
    typeof rawTargetRef === 'string' && rawTargetRef.trim() ? rawTargetRef.trim() : null;
  const preflight = preflightManagedWorktree(bound.workspace, target, { targetRef });
  const summary = buildWorktreeDeliverySummary(bound.workspace, target, { targetRef, preflight });
  const ok = preflight.ok && summary.ok;
  return {
    ok,
    status: ok ? 200 : 400,
    body: {
      ok,
      ...preflight,
      preflight,
      summary: summary.summary || '',
      delivery_summary: summary,
    },
  };
}

function flowIdFromPayload(payload) {
  return String(payload?.flowId || payload?.flow_id || payload?.id || '').trim();
}

function resolveBoundFlowScope({ workspace, payload, action }) {
  return resolveFamilyBoundScope({ workspace, payload, action });
}

function resolveBoundFlow(scope, payload) {
  const id = flowIdFromPayload(payload);
  if (!id) {
    return { error: { ok: false, status: 400, body: { ok: false, error: 'Missing flowId.' } } };
  }
  const found = lookupJob(id, scope.root);
  if (!found?.job) {
    return {
      error: { ok: false, status: 404, body: { ok: false, error: `Flow job "${id}" not found.` } },
    };
  }
  if (found.job.target !== 'flow' || !found.job.workflow) {
    return {
      error: {
        ok: false,
        status: 400,
        body: { ok: false, error: `Job "${id}" is not a staged checkpointed workflow.` },
      },
    };
  }
  return { id, found };
}

async function handleFlowApprove({ workspace, payload }) {
  const scope = resolveBoundFlowScope({ workspace, payload, action: 'flow:approve' });
  if (!scope.ok) return scope;
  const resolved = resolveBoundFlow(scope, payload);
  if (resolved.error) return resolved.error;
  const { id, found } = resolved;
  const rawStage = payload?.stageKey ?? payload?.stage;
  const stageKey = typeof rawStage === 'string' ? rawStage.trim() : '';
  const resume = resumeStagedFlowWorker(id, found.root, {
    approveStageKey: stageKey,
    approvedVia: 'ui',
  });
  if (!resume.ok) {
    const status = resume.notFound ? 404 : resume.conflict ? 409 : 400;
    return {
      ok: false,
      status,
      body: {
        ok: false,
        error: resume.error || `Failed to approve flow "${id}".`,
        flow_id: id,
      },
    };
  }
  return {
    ok: true,
    status: 200,
    body: {
      ...resume,
      ok: true,
      flow_id: id,
      stage_key: resume.approved_stage || stageKey,
      approved: true,
      already_approved: Boolean(resume.already_approved),
    },
  };
}

async function handleFlowCancel({ workspace, payload }) {
  const scope = resolveBoundFlowScope({ workspace, payload, action: 'flow:cancel' });
  if (!scope.ok) return scope;
  const resolved = resolveBoundFlow(scope, payload);
  if (resolved.error) return resolved.error;
  const { id, found } = resolved;
  const canceled = await cancelStagedFlowRun(id, found.root);
  if (!canceled.ok || canceled.notFound) {
    return {
      ok: false,
      status: canceled.notFound ? 404 : 400,
      body: { ok: false, error: canceled.error || `Failed to cancel flow "${id}".` },
    };
  }
  const finalStatus = canceled.already_terminal ? canceled.status : 'canceled';
  return {
    ok: true,
    status: 200,
    body: {
      ok: true,
      flow_id: id,
      status: finalStatus,
      was_running: Boolean(canceled.was_running),
      ...(canceled.already_terminal ? { already_terminal: true } : {}),
      execution_seq: canceled.execution_seq ?? null,
      ...(canceled.settled ? { settled: canceled.settled } : {}),
    },
  };
}

function handleFlowRerun({ workspace, payload }) {
  const scope = resolveBoundFlowScope({ workspace, payload, action: 'flow:rerun' });
  if (!scope.ok) return scope;
  const resolved = resolveBoundFlow(scope, payload);
  if (resolved.error) return resolved.error;
  const { id, found } = resolved;
  const rawFrom = payload?.fromStage ?? payload?.from_stage ?? payload?.stage;
  const fromStage = typeof rawFrom === 'string' ? rawFrom.trim() : '';
  if (!fromStage) {
    return { ok: false, status: 400, body: { ok: false, error: 'Missing fromStage.' } };
  }
  if (liveJobStatus(found.job) === 'running') {
    return {
      ok: false,
      status: 409,
      body: {
        ok: false,
        running: true,
        error: 'Flow is currently running; cancel it before rerunning.',
      },
    };
  }
  const res = rerunStagedFlowWorker(id, found.root, { fromStageKey: fromStage });
  if (!res.ok) {
    const status = res.running ? 409 : /not found/iu.test(res.error || '') ? 404 : 400;
    return {
      ok: false,
      status,
      body: { ...res, ok: false, error: res.error || `Failed to rerun flow "${id}".` },
    };
  }
  return { ok: true, status: 200, body: { ok: true, ...res } };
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

function buildHandoffSummaryForControl(workspace, jobId, trajectoryDir) {
  const id = String(jobId || '').trim();
  if (!id) return { ok: false, error: 'Missing job id' };
  let found = null;
  if (trajectoryDir) {
    const job = loadTrajectoryJobs(trajectoryDir).find((entry) => entry?.id === id) || null;
    if (job) found = { job, root: job.cwd || workspace || trajectoryDir };
  } else {
    const root = repoRoot(resolveBoardWorkspace(workspace || process.cwd()));
    found = lookupJob(id, root);
  }
  if (!found?.job) return { ok: false, error: `Job "${id}" not found.` };
  const summary = buildCompactHandoffSummary({
    job: found.job,
    root: found.root || found.job.cwd || workspace || null,
  });
  return {
    ok: true,
    job_id: found.job.id,
    summary: summary.summary,
    bytes: summary.bytes,
    truncated: summary.truncated,
  };
}

function handleSessionNoteAction({ workspace, trajectoryDir, payload }) {
  const p = payload || {};
  const sessionKey = typeof p.sessionKey === 'string' ? p.sessionKey : '';
  if (!sessionKey.trim()) {
    return { ok: false, status: 400, body: { ok: false, error: 'Missing sessionKey.' } };
  }
  let targetTrajDir = trajectoryDir;
  if (!targetTrajDir) {
    const trajId = String(p.trajectoryId || '').trim();
    if (trajId) {
      const scope = resolveControlWorkspace({ trajectoryId: trajId, action: 'session:note' });
      if (!scope.ok) {
        return { ok: false, status: 404, body: { ok: false, error: scope.error } };
      }
      targetTrajDir =
        scope.trajectoryDir ||
        (scope.workspace ? workspaceTrajectoryDir(repoRoot(scope.workspace)) : null);
    }
  }
  if (!targetTrajDir) {
    if (!workspace) {
      return {
        ok: false,
        status: 400,
        body: { ok: false, error: 'Missing workspace or trajectoryId.' },
      };
    }
    targetTrajDir = workspaceTrajectoryDir(repoRoot(resolveBoardWorkspace(workspace)));
  }
  if (!targetTrajDir) {
    return {
      ok: false,
      status: 400,
      body: { ok: false, error: 'Could not resolve the owning trajectory.' },
    };
  }
  const res = saveSessionNote(targetTrajDir, sessionKey, p.note);
  if (!res.ok) return { ok: false, status: 400, body: res };
  return {
    ok: true,
    status: 200,
    body: { ok: true, session_key: res.session_key, note: res.note },
  };
}

// Running/queued jobs across every trajectory must block an in-place auto-update.
function collectRunningJobs() {
  const running = [];
  for (const traj of listAllTrajectories()) {
    const dir = traj?.trajectory_dir;
    if (!dir) continue;
    for (const job of loadTrajectoryJobs(dir)) {
      const status = liveJobStatus(job);
      if (status === 'running' || job.status === 'queued') {
        running.push({ id: job.id, status, trajectory_dir: dir });
      }
    }
  }
  return running;
}

function handleRoutingStatus({ workspace, payload }) {
  const now = Date.now();
  let routingWorkspace = workspace;
  const trajectoryId = String(payload?.trajectoryId || '').trim();
  if (trajectoryId) {
    const scope = resolveControlWorkspace({ trajectoryId });
    if (!scope.ok) return { ok: false, status: 404, body: { ok: false, error: scope.error } };
    routingWorkspace = scope.workspace;
  }
  const opts = {
    workspaceRoot: routingWorkspace ? resolveBoardWorkspace(routingWorkspace) : null,
  };
  let loaded;
  try {
    loaded = loadEffectiveConfig({ ...opts, includeRoutingLayers: true });
  } catch (err) {
    return { ok: false, status: 400, body: { ok: false, error: err.message } };
  }
  const globalRouting =
    loaded.routingLayers.find((layer) => layer.scope === 'global')?.routing ?? {};
  const effectiveRouting = resolveEffectiveRouting(loaded.config.routing);
  const state = readRoutingState({ now });
  const cooldowns = getActiveCooldowns({ now });
  const sessions = Object.entries(state.sessions).map(([session_key, entry]) => ({
    session_key,
    count: entry.count,
    updated_at: entry.updated_at,
  }));
  return {
    ok: true,
    status: 200,
    body: {
      ok: true,
      now,
      routing: loaded.config.routing,
      global_routing: globalRouting,
      routing_revision: routingRevision(globalRouting),
      routing_overrides: loaded.routingLayers.filter((layer) => layer.scope !== 'global'),
      effective_routing: effectiveRouting,
      ui: loaded.config.ui,
      overrides: loaded.overrides,
      config_path: globalConfigFilePath(),
      enabled_agents: enabledAgentsMap(loaded.config),
      max_auto_delegates_per_session: effectiveRouting?.maxAutoDelegatesPerSession ?? 3,
      cooldowns,
      sessions,
    },
  };
}

function handleRoutingReset({ payload }) {
  const p = payload || {};
  const all = Boolean(p.all);
  const target = typeof p.target === 'string' && p.target.trim() ? p.target.trim() : null;
  const model = typeof p.model === 'string' && p.model.trim() ? p.model.trim() : null;
  const sessions = all || Boolean(p.sessions);
  const result = resetRoutingState({ target, model, sessions, all });
  const now = Date.now();
  const state = readRoutingState({ now });
  return {
    ok: true,
    status: 200,
    body: {
      ok: true,
      ...result,
      cooldowns: getActiveCooldowns({ now }),
      sessions: Object.entries(state.sessions).map(([session_key, entry]) => ({
        session_key,
        count: entry.count,
        updated_at: entry.updated_at,
      })),
    },
  };
}

async function handleUpdateCheck({ workspace, currentHost }) {
  const loaded = loadEffectiveConfig({
    workspaceRoot: workspace ? resolveBoardWorkspace(workspace) : null,
  });
  const info = await checkForUpdate({
    force: true,
    ignoreConfigDisable: true,
    timeoutMs: 4000,
    config: loaded.config,
  });
  const mode = detectInstallMode({ currentHost, targetVersion: info.latest_version });
  return { ok: true, status: 200, body: { ok: true, update: { ...info, ...mode } } };
}

async function handleUpdateApply({ payload, currentHost }) {
  const targetVersion =
    payload?.version || readCachedUpdateSnapshot({ currentHost }).latest_version;
  const res = await applyBraidUpdate({
    targetVersion,
    currentHost,
    listRunningJobs: collectRunningJobs,
  });
  return { ok: res.ok, status: res.ok ? 200 : res.downgraded ? 409 : 400, body: res };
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
      readJobWorkspaceDiff(ws, id, { trajectoryDir, mode: payload?.mode })
    ),
  'export-markdown': ({ workspace, trajectoryDir, payload }) =>
    handleJobLookupAction(workspace, payload, (ws, id, p) =>
      buildRedactedMarkdownExport(ws, id, {
        includeThread: p?.includeThread !== false,
        trajectoryDir,
      })
    ),
  'handoff-summary': ({ workspace, trajectoryDir, payload }) =>
    handleJobLookupAction(workspace, payload, (ws, id) =>
      buildHandoffSummaryForControl(ws, id, trajectoryDir)
    ),
  'session:note': handleSessionNoteAction,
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
  fork: handleForkAction,
  'callback:retry': handleCallbackRetry,
  'worktree:list': handleWorktreeList,
  'worktree:cleanup': handleWorktreeCleanup,
  'worktree:preflight': handleWorktreePreflight,
  'flow:approve': handleFlowApprove,
  'flow:cancel': handleFlowCancel,
  'flow:rerun': handleFlowRerun,
  models: ({ workspace, payload }) => handleModels(workspace, payload),
  config: ({ workspace, payload }) => handleConfigSet(workspace, payload),
  'settings:get': ({ workspace, payload, currentHost }) =>
    handleSettingsGet(workspace, payload, currentHost),
  'settings:patch': ({ workspace, payload }) => handleSettingsPatch(workspace, payload),
  'routing:status': handleRoutingStatus,
  'routing:reset': handleRoutingReset,
  'update:check': handleUpdateCheck,
  'update:apply': handleUpdateApply,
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
