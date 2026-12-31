import fs from 'node:fs';
import path from 'node:path';
import { MAX_INLINE_BYTES, parseValidSendTimeout } from './cli-args.mjs';
import { resolveDshSessionIsolation } from './drivers/dsh-protocol.mjs';
import { getDriver } from './drivers/index.mjs';
import { gitBranch } from './envelope.mjs';
import {
  jobLaunchContinuity,
  liveJobStatus,
  loadState,
  makeJobId,
  repoRoot,
  resolveJob,
  treeCleanupReason,
} from './job-store.mjs';
import { launchDetachedJob } from './job-worker.mjs';
import { getNativeCoreStatus, invokeNativeDispatchOp } from './native-core.mjs';
import { resolveEffectiveRoutingDepth } from './routing-state.mjs';
import {
  assertAgentEnabled,
  braidHomeDir,
  loadEffectiveConfig,
  resolveEffectivePermissions,
  resolveJobModelAndEffort,
  resolveTargetBinary,
} from './targets.mjs';
import {
  cleanupManagedWorktree,
  createManagedWorktree,
  matchesManagedWorktree,
  resolveWorktreeAnchoredCwd,
} from './worktree.mjs';

function validateSendOptions({ to, prompt, restricted, unrestricted, model, effort }) {
  const targetRaw = typeof to === 'string' ? to.trim() : '';
  if (!targetRaw) {
    throw new Error('`send` requires `--to <agy|codex|claude|dsh|grok>`');
  }
  if (restricted && unrestricted) {
    throw new Error('cannot combine `--restricted` and `--unrestricted`');
  }
  if (typeof prompt !== 'string' || !prompt.trim()) {
    throw new Error('task prompt cannot be empty');
  }
  if (Buffer.byteLength(prompt, 'utf8') > MAX_INLINE_BYTES) {
    throw new Error(
      `task prompt exceeds ${MAX_INLINE_BYTES} bytes ceiling; ` +
        'reference files in the workspace instead of inlining them.'
    );
  }
  if (model !== undefined && model !== null && (typeof model !== 'string' || !model.trim())) {
    throw new Error('Invalid model');
  }
  if (effort !== undefined && effort !== null && (typeof effort !== 'string' || !effort.trim())) {
    throw new Error('Invalid effort');
  }
  return getDriver(targetRaw);
}

/** `--worktree` from a monorepo package must run in the same package inside the worktree. */
function anchorWorktreeCwd(invokeCwd, root, { worktree, mirrorEnv, baseCommit, onNotice }) {
  let worktreeMeta;
  try {
    worktreeMeta = createManagedWorktree(root, {
      name: typeof worktree === 'string' ? worktree : null,
      mirrorEnv: Boolean(mirrorEnv),
      baseCommit: baseCommit || null,
    });
  } catch (error) {
    error.reason = 'isolation_failed';
    throw error;
  }
  const anchor = resolveWorktreeAnchoredCwd(invokeCwd, root, worktreeMeta.path);
  if (anchor.missing_in_head && typeof onNotice === 'function') {
    onNotice(
      `[braid] worktree "${worktreeMeta.name}" does not contain "${anchor.rel_subdir}" ` +
        'at HEAD; using worktree root.'
    );
  }
  return { worktreeMeta, cwd: anchor.cwd };
}

export function formatSendJsonPayload(record) {
  return {
    job_id: record.id,
    target: record.target,
    status: record.status,
    readonly: record.readonly,
    permissions: record.permissions,
    model: record.model,
    effort: record.effort,
    timeout: record.timeout,
    ...(record.worktree_path
      ? {
          worktree_path: record.worktree_path,
          worktree_branch: record.worktree_branch,
          ...(record.worktree_base_commit
            ? { worktree_base_commit: record.worktree_base_commit }
            : {}),
        }
      : {}),
    started_at: record.started_at,
  };
}

function buildSendSummary(record) {
  const access = record.readonly ? 'readonly' : 'writable';
  return (
    `target=${record.target}, access=${access}, permissions=${record.permissions}, ` +
    `model=${record.model || 'default'}` +
    (record.effort ? `, effort=${record.effort}` : '')
  );
}

function buildSendLaunchOpts(
  options,
  { driverId, config, permissions, timeout, worktreeMeta, cwd }
) {
  return {
    target: driverId,
    prompt: options.prompt,
    readonly: options.readonly ?? Boolean(config.defaultReadonly),
    permissions,
    explicitConfigPath: options.explicitConfigPath || null,
    raw: Boolean(options.raw),
    model: typeof options.model === 'string' ? options.model.trim() : undefined,
    effort: typeof options.effort === 'string' ? options.effort.trim() : undefined,
    timeout,
    stallTimeout: options.stallTimeout,
    worktreeMeta,
    verifyCmd: options.verifyCmd || null,
    cwd,
    forkedFrom: options.forkedFrom || null,
    callerHost: options.callerHost || null,
    callerSessionId: options.callerSessionId || null,
    callerSessionTitle: options.callerSessionTitle || null,
  };
}

function launchPlanned(action, root, launch, options) {
  const { target, followupSource: source, worktreeMeta: tree } = launch;
  const facts = {
    available: resolveTargetBinary(target) ? [target] : [],
    routingDepth: resolveEffectiveRoutingDepth(0, process.env),
    host: launch.callerHost ?? null,
    sessionId: launch.callerSessionId ?? null,
    sessionTitle: launch.callerSessionTitle ?? null,
  };
  if (source?.branch || source?.worktree_branch) facts.branch = gitBranch(root) ?? null;
  if (source?.worktree_path)
    facts.worktreeMatch = matchesManagedWorktree(root, source.worktree_branch);
  const createWorktree = Boolean(tree) && (action === 'send' || action === 'fork');
  if (createWorktree) facts.worktree = { name: tree.name, path: tree.path, branch: tree.branch };
  const payload = {
    action,
    entry: source?.flow_id || source?.workflow_task ? 'flow' : 'cli',
    id: makeJobId(target),
    home: braidHomeDir(),
    root,
    now: new Date().toISOString(),
    facts,
    request: {
      to: target,
      ...(source && { id: source.id }),
      ...(createWorktree && { worktree: tree.name, baseCommit: tree.base_commit ?? null }),
      cwd: path.resolve(createWorktree ? options.cwd || root : launch.cwd),
      prompt: launch.prompt ?? null,
      readonly: launch.readonly,
      raw: Boolean(launch.raw),
      ...(options.unrestricted ? { unrestricted: true } : { permissions: launch.permissions }),
      model: launch.model ?? null,
      effort: launch.effort ?? null,
      timeout: launch.timeout,
      stallTimeout: launch.stallTimeout ?? null,
      verifyCmd: launch.verifyCmd ?? null,
    },
  };
  // Routed sends carry the resolved session (including null) and no raw-mode override.
  const isolated = action === 'send' && (tree || launch.readonly);
  const routed = isolated && Object.hasOwn(options, 'callerSessionId') && !('raw' in options);
  let plan;
  try {
    plan = routed
      ? invokeNativeDispatchOp('dispatch_auto_plan', { ...payload, reserved: true })
      : invokeNativeDispatchOp('dispatch_plan', payload);
  } catch (err) {
    // A missing binding must not be mistaken for a missing target CLI.
    if (err.category === 'capability_unavailable' && !getNativeCoreStatus().backend) throw err;
    // Pre-P5 snapshots can have no stored prompt or a sentinel pid. Host reservations
    // still validate their original execution and any competing steer before launch.
    if (source && (source.pid === -1 || (action === 'restart' && !launch.prompt))) {
      return launchDetachedJob(launch);
    }
    if (launch.steer && err.category === 'stale_evidence' && err.effect === 'not_applied') {
      return launchDetachedJob(launch);
    }
    // Preserve the public driver diagnostics instead of surfacing an opaque policy category.
    const { config } = loadEffectiveConfig({
      workspaceRoot: root,
      explicitConfigPath: launch.explicitConfigPath,
    });
    assertAgentEnabled(config, target);
    resolveJobModelAndEffort({ ...launch, driver: getDriver(target), config });
    if (!facts.available.length) return launchDetachedJob(launch);
    throw err;
  }
  const { spec } = plan;
  return launchDetachedJob({
    ...launch,
    jobId: spec.id,
    target: spec.target,
    prompt: spec.prompt,
    readonly: spec.readonly,
    permissions: spec.permissions,
    timeout: spec.timeout,
    conversationId: spec.conversation_id,
  });
}

export function dispatchSend(options = {}) {
  const driver = validateSendOptions(options);
  const invokeCwd = options.cwd || options.workspaceRoot || process.cwd();
  const root = options.workspaceRoot ? repoRoot(options.workspaceRoot) : repoRoot(invokeCwd);
  const { config } = loadEffectiveConfig({
    workspaceRoot: root,
    explicitConfigPath: options.explicitConfigPath || null,
  });
  const timeout = parseValidSendTimeout(options.timeout || config.timeouts?.send);
  const permissions = resolveEffectivePermissions(config, driver.id, {
    restricted: Boolean(options.restricted),
    unrestricted: Boolean(options.unrestricted),
  });
  const anchored = options.worktree
    ? anchorWorktreeCwd(invokeCwd, root, {
        worktree: options.worktree,
        mirrorEnv: options.mirrorEnv,
        baseCommit: options.worktreeBaseCommit || null,
        onNotice: options.onNotice,
      })
    : { worktreeMeta: null, cwd: invokeCwd };

  let record;
  try {
    record = launchPlanned(
      'send',
      root,
      buildSendLaunchOpts(options, {
        driverId: driver.id,
        config,
        permissions,
        timeout,
        worktreeMeta: anchored.worktreeMeta,
        cwd: anchored.cwd,
      }),
      options
    );
  } catch (err) {
    // Validation/binary failures must not leak the worktree we just created.
    if (anchored.worktreeMeta) {
      try {
        cleanupManagedWorktree(root, anchored.worktreeMeta.path, { force: true });
      } catch {}
    }
    throw err;
  }

  return { record, root, timeout, summary: buildSendSummary(record) };
}

function resolveExistingJobCwd(job, fallbackRoot, explicitCwd = null) {
  const targetCwd = explicitCwd || job.cwd || fallbackRoot || process.cwd();
  if (!fs.existsSync(targetCwd)) {
    throw new Error(`recorded working directory "${targetCwd}" for job ${job.id} no longer exists`);
  }
  return targetCwd;
}

function resolveContinuationSourceJob({ id, last, to }, root) {
  if (!last) {
    if (!id) throw new Error('`continue` requires `--id <job-id>` or `--last`');
    return resolveJob(id, root);
  }
  const targetFilter = to ? String(to).toLowerCase() : null;
  const jobs = loadState(root).jobs || [];
  const prev = [...jobs]
    .reverse()
    .find(
      (j) =>
        liveJobStatus(j) !== 'running' &&
        j.conversation_id &&
        (!targetFilter || j.target === targetFilter)
    );
  if (!prev) {
    throw new Error(
      to
        ? `no previous resumable "${to}" job found in this workspace`
        : 'no previous resumable braid job found in this workspace'
    );
  }
  return { job: prev, root };
}

function buildRestartPrior(prev, spec) {
  return {
    ...spec,
    id: prev.id,
    thread_id: prev.thread_id || spec.thread_id || prev.id,
    root_caller: prev.root_caller || spec.root_caller || null,
    caller_host: prev.caller_host || spec.caller_host || null,
    caller_session_id: prev.caller_session_id || spec.caller_session_id || null,
    caller_session_title: prev.caller_session_title || spec.caller_session_title || null,
  };
}

function buildContinueLaunchOpts(prev, options, { prompt, targetCwd, timeout }) {
  const readonly =
    options.readonly !== undefined ? Boolean(options.readonly) : Boolean(prev.readonly);
  return {
    target: prev.target,
    prompt,
    readonly,
    permissions: options.permissions || prev.permissions || null,
    explicitConfigPath: options.explicitConfigPath || null,
    raw: options.raw !== undefined ? Boolean(options.raw) : Boolean(prev.raw),
    model: options.model,
    effort: options.effort,
    prior: prev,
    ...(typeof prev.dsh_session_isolated === 'boolean'
      ? { dshSessionIsolated: prev.dsh_session_isolated }
      : {}),
    timeout,
    stallTimeout: options.stallTimeout ?? prev.stall_timeout ?? null,
    conversationId: prev.conversation_id,
    continuedFrom: prev.id,
    followupSource: prev,
    steer: options.steer,
    cwd: targetCwd,
    ...jobLaunchContinuity(prev, { readonly }),
    callerHost: options.callerHost || null,
    callerSessionId: options.callerSessionId || null,
    callerSessionTitle: options.callerSessionTitle || null,
  };
}

export function dispatchContinue(options = {}) {
  const root = repoRoot(options.cwd || process.cwd());
  const { job: prev, root: jobRoot } = resolveContinuationSourceJob(
    { id: options.id || null, last: Boolean(options.last), to: options.to || null },
    root
  );
  if (liveJobStatus(prev) === 'running') {
    throw new Error(`job ${prev.id} is still running — wait for it or cancel it before continuing`);
  }
  const cleanup = treeCleanupReason(prev);
  if (cleanup) {
    throw new Error(
      `job ${prev.id} cleanup unconfirmed (${cleanup}); cannot continue this session`
    );
  }
  if (!prev.conversation_id) {
    throw new Error(
      `job ${prev.id} has no recorded session/conversation ID to continue ` +
        `(use \`restart ${prev.id}\` instead)`
    );
  }
  // 未持久化 dsh_session_isolated 的旧版 DSH 任务若在隔离库与旧库同时命中，拒绝猜测续接目标。
  if (prev.target === 'dsh')
    resolveDshSessionIsolation({
      workspace: jobRoot,
      conversationId: prev.conversation_id,
      isolateSessions: prev.dsh_session_isolated,
    });
  const targetCwd = resolveExistingJobCwd(prev, jobRoot);
  const prompt = typeof options.readPrompt === 'function' ? options.readPrompt() : options.prompt;
  const timeout = parseValidSendTimeout(options.timeout || prev.timeout);
  const record = launchPlanned(
    'continue',
    jobRoot,
    buildContinueLaunchOpts(prev, options, { prompt, targetCwd, timeout }),
    options
  );
  return {
    record,
    prev,
    root: repoRoot(targetCwd),
    jobRoot,
    timeout,
    detail: `continuing ${prev.id} on ${record.target}, session=${record.conversation_id}`,
  };
}

export function dispatchRestart(options = {}) {
  const {
    id = null,
    cwd = process.cwd(),
    permissions = null,
    explicitConfigPath = null,
    model,
    effort,
    timeout,
  } = options;
  if (!id) throw new Error('`restart` requires `<job-id>`');
  const root = repoRoot(cwd);
  const { job: prev, root: jobRoot } = resolveJob(id, root);
  if (prev.target === 'flow') {
    const rawTarget = String(prev.flow_specifier || prev.model || '<flow-name>');
    const flowTarget = /\s/u.test(rawTarget) ? JSON.stringify(rawTarget) : rawTarget;
    throw new Error(
      `cannot \`restart\` flow job ${prev.id}; ` +
        `rerun with \`braid flow ${flowTarget} --prompt "..."\``
    );
  }
  if (liveJobStatus(prev) === 'running') {
    throw new Error(`job ${prev.id} is still running — cancel it before restarting`);
  }
  if (!prev.spec_file || !fs.existsSync(prev.spec_file)) {
    throw new Error(`job ${prev.id} has no stored spec_file to restart`);
  }
  const spec = JSON.parse(fs.readFileSync(prev.spec_file, 'utf8'));
  const targetCwd = resolveExistingJobCwd(prev, jobRoot, spec.cwd);
  const resolvedTimeout = parseValidSendTimeout(timeout || spec.timeout);
  const readonly = Boolean(spec.readonly);
  const record = launchPlanned(
    'restart',
    jobRoot,
    {
      target: spec.target,
      prompt: spec.prompt,
      readonly,
      permissions: permissions || spec.permissions || null,
      explicitConfigPath,
      raw: spec.raw,
      model,
      effort,
      prior: buildRestartPrior(prev, spec),
      timeout: resolvedTimeout,
      stallTimeout: options.stallTimeout ?? spec.stall_timeout,
      restartedFrom: prev.id,
      followupSource: prev,
      cwd: targetCwd,
      ...jobLaunchContinuity(spec, { readonly }),
    },
    options
  );
  return {
    record,
    prev,
    root: repoRoot(targetCwd),
    timeout: resolvedTimeout,
    detail: `restarted ${prev.id} on ${record.target}`,
  };
}
