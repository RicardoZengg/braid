import fs from 'node:fs';
import { MAX_INLINE_BYTES, parseValidSendTimeout } from './cli-args.mjs';
import { dshSessionStoreStatus } from './drivers/dsh-protocol.mjs';
import { getDriver } from './drivers/index.mjs';
import {
  jobLaunchContinuity,
  liveJobStatus,
  loadState,
  repoRoot,
  resolveJob,
  treeCleanupReason,
} from './job-store.mjs';
import { launchDetachedJob } from './job-worker.mjs';
import { loadEffectiveConfig, resolveEffectivePermissions } from './targets.mjs';
import {
  cleanupManagedWorktree,
  createManagedWorktree,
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
    record = launchDetachedJob(
      buildSendLaunchOpts(options, {
        driverId: driver.id,
        config,
        permissions,
        timeout,
        worktreeMeta: anchored.worktreeMeta,
        cwd: anchored.cwd,
      })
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
  if (
    prev.target === 'dsh' &&
    typeof prev.dsh_session_isolated !== 'boolean' &&
    dshSessionStoreStatus(prev.conversation_id) === 'ambiguous'
  ) {
    throw new Error(
      `job ${prev.id} has an ambiguous legacy DSH session "${prev.conversation_id}" in both ` +
        'isolated and legacy DSH session stores; refusing to guess which store to continue'
    );
  }
  const targetCwd = resolveExistingJobCwd(prev, jobRoot);
  const prompt = typeof options.readPrompt === 'function' ? options.readPrompt() : options.prompt;
  const timeout = parseValidSendTimeout(options.timeout || prev.timeout);
  const record = launchDetachedJob(
    buildContinueLaunchOpts(prev, options, { prompt, targetCwd, timeout })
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
  const record = launchDetachedJob({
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
  });
  return {
    record,
    prev,
    root: repoRoot(targetCwd),
    timeout: resolvedTimeout,
    detail: `restarted ${prev.id} on ${record.target}`,
  };
}
