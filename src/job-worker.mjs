import fs from 'node:fs';
import path from 'node:path';
import {
  buildPromptEnvelope,
  computePorcelainDelta,
  FOOTER_DELTA_HEADER,
  FOOTER_WARNING_HEADER,
  gitBranch,
  gitPorcelain,
  quoteGitPath,
  resolveEnvelopeResponseLanguage,
} from './envelope.mjs';
import { reserveFollowup, settleFollowup } from './steer.mjs';
import { isSameDirPath } from './config.mjs';
import { resolveDshSessionIsolation } from './drivers/dsh-protocol.mjs';
import { getDriver } from './drivers/index.mjs';
import { captureGitBaseline, collectGitFiles, gitHeadSha } from './flow/git-delta.mjs';
import { isTimeoutReason } from './job-diagnostics.mjs';
import { resolveEffectiveRouting } from './config-patch.mjs';
import { recordChannelOutcome, resolveEffectiveRoutingDepth } from './routing-state.mjs';
import { atomicJSON, runStreaming } from './stream-worker.mjs';
import { formatVerificationFooter, runWorkspaceVerification } from './verify-runner.mjs';
import {
  assertAgentEnabled,
  buildSpawnCommand,
  loadEffectiveConfig,
  resolveEffectivePermissions,
  resolveJobModelAndEffort,
  resolveTargetBinary,
} from './targets.mjs';
import { die, resolveSendBudgetMs } from './cli-args.mjs';
import { invokeNativeRuntimeOp, resolveCoreBackend } from './native-core.mjs';
import { buildDelegationShellEnv, resolveWindowsGitBash } from './win-shell.mjs';
import {
  finishJob,
  makeJobId,
  normalizeWorkspaceDeltaPath,
  repoRoot,
  sameTargetExecution,
  updateJob,
  updateState,
  updateTrajectoryState,
  workspaceStateDir,
} from './job-store.mjs';
import {
  buildJobArtifactPaths,
  releaseWorkerCwd,
  resolveJobAttribution,
  runPostFinishHooks,
  runWorkerLifecycle,
  spawnDetachedWorkerProcess,
} from './worker-shared.mjs';

function buildInitialJobRecord(p) {
  return {
    id: p.id,
    target: p.driverId,
    ...p.baseMeta,
    status: 'running',
    pid: p.pid,
    worker_identity: p.workerIdentity,
    started_at: new Date().toISOString(),
    conversation_id: p.conversationId,
    ...(p.continuedFrom ? { continued_from: p.continuedFrom } : {}),
    ...(p.restartedFrom ? { restarted_from: p.restartedFrom } : {}),
    ...(p.handedOffFrom ? { handed_off_from: p.handedOffFrom } : {}),
    ...(p.forkedFrom ? { forked_from: p.forkedFrom } : {}),
    ...p.paths,
  };
}

function noteChannelOutcome(spec, status, reason, cooldownConfig) {
  try {
    recordChannelOutcome({
      target: spec?.target,
      model: spec?.model ?? null,
      status,
      reason,
      cooldownConfig,
      now: Date.now(),
    });
  } catch {}
}

function resolveRequiredTargetBinary(driver) {
  const binary = resolveTargetBinary(driver.id);
  if (!binary) {
    const hint = driver.installHint || '';
    die(`target CLI "${driver.id}" is not installed or not found on PATH.\n${hint}`);
  }
  return binary;
}

/** CLI `--stall-timeout` > `defaults.<target>.stallTimeout` > `timeouts.stall` > null (builtin). */
export function resolveStallTimeout({ cliValue, config, target }) {
  if (cliValue !== undefined && cliValue !== null) return cliValue;
  const perTarget = config?.defaults?.[target]?.stallTimeout;
  if (perTarget !== undefined && perTarget !== null) return perTarget;
  const global = config?.timeouts?.stall;
  if (global !== undefined && global !== null) return global;
  return null;
}

function buildLaunchBaseMeta(
  opts,
  { driver, effectivePermissions, resolvedCfg, attr, id, stallTimeout }
) {
  const { readonly, raw, timeout, cwd, verifyCmd, worktreeMeta } = opts;
  const routingDepth = Math.min(
    Number.MAX_SAFE_INTEGER,
    resolveEffectiveRoutingDepth(0, process.env) + 1
  );
  return {
    readonly: Boolean(readonly),
    permissions: effectivePermissions,
    raw: Boolean(raw),
    model: resolvedCfg.model,
    effort: resolvedCfg.effort,
    model_inherit: resolvedCfg.model === null,
    effort_inherit: !driver.capabilities?.effortEncodedInModel && resolvedCfg.effort === null,
    timeout,
    stall_timeout: stallTimeout || null,
    routing_depth: routingDepth,
    cwd,
    ...(verifyCmd ? { verify_cmd: String(verifyCmd).trim() } : {}),
    ...(worktreeMeta
      ? {
          worktree_path: worktreeMeta.path,
          worktree_branch: worktreeMeta.branch,
          worktree_name: worktreeMeta.name,
          ...(worktreeMeta.base_commit ? { worktree_base_commit: worktreeMeta.base_commit } : {}),
        }
      : {}),
    ...attr,
    thread_id: attr.thread_id || id,
  };
}

function buildCallerAttribution(opts, prior, flowMeta) {
  // 纠偏可能由另一宿主发起，不能从派发者环境补入无关的父会话或 Flow。
  if (opts.steer) {
    return {
      caller_host: prior.caller_host,
      caller_session_id: prior.caller_session_id,
      caller_session_title: prior.caller_session_title,
      root_caller: prior.root_caller,
      parent_job_id: prior.parent_job_id,
      thread_id: prior.thread_id || prior.id,
    };
  }
  return resolveJobAttribution(
    opts.callerHost ?? null,
    opts.callerSessionId ?? null,
    flowMeta,
    opts.attributionPrior || prior,
    opts.callerSessionTitle ?? null
  );
}

export function launchDetachedJob(opts) {
  const {
    target,
    prompt,
    permissions = null,
    explicitConfigPath: configPath = process.env.BRAID_CONFIG,
    model,
    effort,
    prior = null,
    conversationId = null,
    continuedFrom = null,
    restartedFrom = null,
    handedOffFrom = null,
    forkedFrom = null,
    env = null,
    flowMeta = null,
    jobId = null,
    cwd = process.cwd(),
  } = opts;
  const driver = getDriver(target);
  const root = repoRoot(cwd);
  const explicitConfigPath = configPath ? path.resolve(configPath) : null;
  const { config } = loadEffectiveConfig({ workspaceRoot: root, explicitConfigPath });
  assertAgentEnabled(config, driver.id);
  const binary = resolveRequiredTargetBinary(driver);
  const effectivePermissions = permissions || resolveEffectivePermissions(config, driver.id);
  const resolvedCfg = resolveJobModelAndEffort({ driver, model, effort, config, prior });
  const resolvedStallTimeout = resolveStallTimeout({
    cliValue: opts.stallTimeout,
    config,
    target: driver.id,
  });
  const id = jobId || makeJobId(driver.id);
  const paths = buildJobArtifactPaths(path.join(workspaceStateDir(root), 'jobs'), id);
  const attr = buildCallerAttribution(opts, prior, flowMeta);
  const baseMeta = buildLaunchBaseMeta(opts, {
    driver,
    effectivePermissions,
    resolvedCfg,
    attr,
    id,
    stallTimeout: resolvedStallTimeout,
  });
  if (driver.id === 'dsh') {
    const pinnedIsolation =
      typeof opts.dshSessionIsolated === 'boolean'
        ? opts.dshSessionIsolated
        : typeof prior?.dsh_session_isolated === 'boolean'
          ? prior.dsh_session_isolated
          : undefined;
    baseMeta.dsh_session_isolated = resolveDshSessionIsolation({
      workspace: root,
      conversationId,
      isolateSessions: pinnedIsolation,
    });
  }
  const { followupSource, steer } = opts;
  if (steer) {
    if (
      !isSameDirPath(root, steer.ctx.root) ||
      effectivePermissions !== followupSource.permissions ||
      baseMeta.readonly !== followupSource.readonly ||
      conversationId !== steer.ctx.job.conversation_id ||
      (driver.id === 'dsh' &&
        typeof followupSource.dsh_session_isolated === 'boolean' &&
        baseMeta.dsh_session_isolated !== followupSource.dsh_session_isolated) ||
      (effectivePermissions === 'unrestricted' &&
        resolveEffectivePermissions(config, driver.id) === 'restricted')
    )
      throw new Error('Steer launch context changed');
    baseMeta.steer_operation_id = steer.ctx.request.operationId;
    baseMeta.steer_execution_id = steer.ctx.origin.execution_id;
  }
  const spec = {
    id,
    target: driver.id,
    binary,
    prompt,
    ...baseMeta,
    conversation_id: conversationId,
    continued_from: continuedFrom,
    restarted_from: restartedFrom,
    ...(handedOffFrom ? { handed_off_from: handedOffFrom } : {}),
    ...(forkedFrom ? { forked_from: forkedFrom } : {}),
    ...(env ? { env } : {}),
    root,
    explicit_config_path: explicitConfigPath || null,
    created_at: new Date().toISOString(),
  };
  const dir = path.dirname(path.dirname(paths.spec_file));
  if (followupSource) reserveFollowup(dir, followupSource, id, steer);
  let spawned = false;
  let specCreated = false;
  try {
    fs.writeFileSync(paths.spec_file, JSON.stringify(spec, null, 2) + '\n', { flag: 'wx' });
    specCreated = true;

    const child = spawnDetachedWorkerProcess(id, cwd, paths.log_file);
    if (!child.pid) throw new Error('Worker did not start');
    spawned = true;
    const record = buildInitialJobRecord({
      id,
      driverId: driver.id,
      baseMeta,
      pid: child.pid,
      workerIdentity: child.workerIdentity,
      conversationId,
      continuedFrom,
      restartedFrom,
      handedOffFrom,
      forkedFrom,
      paths,
    });

    const commit = (state) => {
      if (followupSource) settleFollowup(state, id, steer);
      state.jobs.push(record);
    };
    if (steer) updateTrajectoryState(dir, commit);
    else updateState(commit, root);
    return record;
  } catch (error) {
    if (specCreated && !spawned) {
      try {
        fs.unlinkSync(paths.spec_file);
      } catch {}
    }
    if (followupSource && !steer) updateTrajectoryState(dir, (state) => settleFollowup(state, id));
    throw error;
  }
}

function appendWorkspaceDeltaReport(baseDeliverable, spec, delta, initialWarnings) {
  let deliverable = baseDeliverable;
  let hasWarnings = initialWarnings;
  if (spec.readonly && delta.length > 0) {
    hasWarnings = true;
    deliverable +=
      `\n\n---\n${FOOTER_WARNING_HEADER} Job ran with --readonly, ` +
      'but working-tree changes were detected during execution:\n' +
      delta.map((d) => `- ${d}`).join('\n');
  } else if (!spec.readonly && !spec.raw && delta.length > 0) {
    deliverable +=
      `\n\n---\n${FOOTER_DELTA_HEADER}\n` +
      delta
        .slice(0, 50)
        .map((d) => `- ${d}`)
        .join('\n') +
      (delta.length > 50 ? `\n- ... (${delta.length - 50} more)` : '');
  }
  return { deliverable, hasWarnings };
}

export function mergeDeltaEntries(porcelainDelta, manifestFiles) {
  const seen = new Set();
  const out = [];
  for (const line of porcelainDelta || []) {
    const key = String(line || '').trim();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(line);
  }
  const coveredPaths = new Set(out.map((line) => normalizeWorkspaceDeltaPath(line)));
  for (const file of manifestFiles || []) {
    if (!file || coveredPaths.has(file)) continue;
    coveredPaths.add(file);
    out.push(`M  ${quoteGitPath(file)}`);
  }
  return out;
}

function logWorkerCompletion(driver, spec, runResult, started) {
  const elapsed = ((Date.now() - started) / 1000).toFixed(1);
  const effortTag = spec.effort ? ` effort=${spec.effort}` : '';
  const permTag = spec.permissions || 'unrestricted';
  const sessionTag = runResult.payload?.conversation_id || 'none';
  process.stderr.write(
    `[braid] target=${driver.id} model=${spec.model || 'default'}${effortTag} ` +
      `permissions=${permTag} duration=${elapsed}s session=${sessionTag}\n`
  );
}

function buildCompletionPatch({
  hasWarnings,
  runResult,
  branch,
  gitBaseline,
  endHead,
  verification,
  delta,
}) {
  return {
    status: 'done',
    warnings: hasWarnings,
    native: runResult.native,
    ...(branch ? { branch } : {}),
    ...(gitBaseline?.head ? { base_head: gitBaseline.head } : {}),
    ...(endHead ? { end_head: endHead } : {}),
    ...(verification ? { verification } : {}),
    ...(delta.length ? { workspace_delta: delta.slice(0, 50) } : {}),
    ...(runResult.payload?.usage ? { usage: runResult.payload.usage } : {}),
  };
}

async function finalizeCompletedWorkerJob({
  expectedWorker,
  spec,
  driver,
  started,
  branch,
  gitBaseline,
  runResult,
  root,
  cooldownConfig,
}) {
  const current = captureGitBaseline(spec.cwd);
  const porcelainDelta = computePorcelainDelta(gitBaseline.statusMap, current.statusMap);
  const delta = mergeDeltaEntries(porcelainDelta, collectGitFiles(spec.cwd, gitBaseline, current));
  const verified = spec.verify_cmd
    ? runWorkspaceVerification({ command: spec.verify_cmd, cwd: spec.cwd })
    : null;
  const { deliverable: baseDeliverable, hasWarnings: baseWarnings } = appendWorkspaceDeltaReport(
    (runResult.payload?.response || '').trimEnd(),
    spec,
    delta,
    Boolean(runResult.observationWarnings?.length)
  );
  const plan = invokeNativeRuntimeOp('worker_finalize_plan', {
    verification: verified,
    warnings: baseWarnings,
  });
  const verification = plan?.verification ?? verified;
  const deliverable = verification
    ? `${baseDeliverable}${formatVerificationFooter(verification)}`
    : baseDeliverable;
  const hasWarnings = plan?.warnings ?? (baseWarnings || Boolean(verification && !verification.ok));
  logWorkerCompletion(driver, spec, runResult, started);

  // Verification can commit or change branches after the target's delta was captured.
  const endHead = verification ? (verification.git_head ?? gitHeadSha(spec.cwd)) : current.head;
  const patch = buildCompletionPatch({
    hasWarnings,
    runResult,
    branch,
    gitBaseline,
    endHead,
    verification,
    delta,
  });
  if (spec.worktree_path && current.statusMap) patch.worktree_dirty = current.statusMap.size > 0;
  // Workspace delta and --verify are done and every remaining path is absolute: release the
  // cwd directory handle before the terminal write so `braid wait` teardown is not EBUSY.
  releaseWorkerCwd();
  const job = finishJob(expectedWorker.id, deliverable + '\n', patch, root, { expectedWorker });
  if (!job) return;
  noteChannelOutcome(
    spec,
    job.status === 'done' ? 'done' : job.status,
    job.reason || null,
    cooldownConfig
  );
  if (job.status === 'done' && !job.warnings && job.progress_file) {
    try {
      fs.unlinkSync(job.progress_file);
    } catch {}
  }
  await runPostFinishHooks(job, {
    root,
    explicitConfigPath: spec.explicit_config_path || null,
    resultText: deliverable,
  });
}

// 探测在锁外完成。普通任务没有独立的 execution_seq，锁内还要比较本轮启动记录。
export function updateWorkerExecution(worker, fields, root) {
  if (worker.target && fields.target_pid && resolveCoreBackend() !== 'js') {
    try {
      const result = invokeNativeRuntimeOp('worker_record_target', {
        dir: path.resolve(workspaceStateDir(root)),
        expected: worker,
        fields,
      });
      if (result) {
        if (result.accepted) Object.assign(worker, result.job);
        return result.accepted;
      }
    } catch (err) {
      // Older trajectories may lack the fields required by the strict store decoder.
      if (err.category !== 'corrupt_state' || err.effect !== 'not_applied') throw err;
    }
  }
  const accepted = updateTrajectoryState(
    workspaceStateDir(root),
    (state) => {
      const current = state.jobs.find((job) => job.id === worker.id);
      if (!sameTargetExecution(current, worker) || current.status !== 'running') return null;
      // A Windows gate already has a verified identity at the first, pre-launch write.
      if (
        fields.target_identity &&
        (current.cancel_requested_at ||
          fields.target_identity.pid !== fields.target_pid ||
          !fields.target_identity.born)
      )
        return null;
      if (Object.hasOwn(fields, 'hard_deadline_at')) {
        if (
          current.target_pid != null ||
          current.execution_started_at ||
          current.target_identity ||
          current.tree_cleanup
        )
          return null;
      } else {
        if (
          current.target_pid !== fields.target_pid ||
          current.execution_started_at !== fields.execution_started_at ||
          current.tree_cleanup?.confirmed !== false ||
          current.tree_cleanup?.reason !== 'cleanup_pending'
        )
          return null;
        if (Object.hasOwn(fields, 'target_identity')) {
          if (!fields.target_identity || current.target_identity || fields.tree_cleanup)
            return null;
        } else if (typeof fields.tree_cleanup?.confirmed !== 'boolean') return null;
      }
      Object.assign(current, fields);
      return true;
    },
    { skipNull: true }
  );
  if (accepted) Object.assign(worker, fields);
  return Boolean(accepted);
}

function rememberWorkerSession(worker, driverId, convId, root) {
  const jobId = worker.id;
  updateState((state) => {
    const j = state.jobs.find((x) => x.id === jobId);
    if (!sameTargetExecution(j, worker) || j.status !== 'running') return;
    j.conversation_id = convId;
    state.sessions[jobId] = {
      target: driverId,
      conversation_id: convId,
      updated_at: new Date().toISOString(),
    };
  }, root);
}

function buildWorkerTargetEnv(spec) {
  const baseEnv = buildDelegationShellEnv(process.env);
  const flowEnv = spec.flow_id
    ? { BRAID_FLOW_ID: spec.flow_id, BRAID_PARENT_JOB_ID: spec.id }
    : null;
  const routingEnv = {
    BRAID_ROUTING_DEPTH: String(
      Math.min(Number.MAX_SAFE_INTEGER, resolveEffectiveRoutingDepth(0, process.env) + 1)
    ),
  };
  if (!flowEnv && !spec.env) return { ...baseEnv, ...routingEnv };
  return { ...baseEnv, ...flowEnv, ...spec.env, ...routingEnv };
}

export async function cmdWorker(jobId) {
  const started = Date.now();
  await runWorkerLifecycle(jobId, {
    async onError({ error, spec }) {
      const reason = error?.reason || error?.message || 'target_error';
      if (error?.message) {
        const plan = invokeNativeRuntimeOp('worker_finalize_plan', { error: error.message });
        if (plan) error.message = plan.error;
      }
      if (reason === 'canceled') return;
      let cooldownConfig = null;
      try {
        const cfg = loadEffectiveConfig({
          workspaceRoot: spec?.root,
          explicitConfigPath: spec?.explicit_config_path || null,
        }).config;
        cooldownConfig = resolveEffectiveRouting(cfg.routing)?.cooldown;
      } catch {}
      noteChannelOutcome(
        spec,
        isTimeoutReason(reason) ? 'timeout' : 'error',
        reason,
        cooldownConfig
      );
    },
    async run({ job, spec, root, signal, observeOwner }) {
      const driver = getDriver(spec.target);
      const gitBaseline = captureGitBaseline(spec.cwd);
      const currentBranch = gitBranch(spec.cwd);
      if (gitBaseline?.head) {
        updateJob(
          jobId,
          (current) => {
            if (current.status === 'running' && sameTargetExecution(current, job))
              return { base_head: gitBaseline.head, branch: currentBranch };
          },
          root
        );
      }
      const effectiveConfig = loadEffectiveConfig({
        workspaceRoot: spec.root,
        explicitConfigPath: spec.explicit_config_path || null,
      }).config;
      const { header: envelopeHeader, separator } = buildPromptEnvelope({
        cwd: spec.cwd,
        branch: currentBranch,
        readonly: spec.readonly,
        preExistingPorcelain: gitPorcelain(spec.cwd, gitBaseline.statusMap),
        isContinuation: Boolean(spec.conversation_id),
        raw: spec.raw,
        responseLanguage: resolveEnvelopeResponseLanguage(effectiveConfig),
        // Windows 版 DSH 自行选择命令工具，默认提示可能让模型再套一层 Bash。
        windowsGitBash:
          process.platform === 'win32' && driver.id === 'dsh' ? null : resolveWindowsGitBash(),
      });
      if (envelopeHeader && job.spec_file) {
        try {
          atomicJSON(job.spec_file, { ...spec, envelope: envelopeHeader });
        } catch {}
      }
      const wrappedPrompt = envelopeHeader
        ? `${envelopeHeader}${separator}${spec.prompt}`
        : spec.prompt;
      const inv = driver.buildInvocation({
        kind: 'send',
        prompt: wrappedPrompt,
        model: spec.model,
        effort: spec.effort,
        timeout: spec.timeout,
        workspace: spec.root,
        readonly: spec.readonly,
        permissions: spec.permissions || 'unrestricted',
        conversationId: spec.conversation_id,
        ...(typeof spec.dsh_session_isolated === 'boolean'
          ? { isolateSessions: spec.dsh_session_isolated }
          : {}),
      });
      const cwd = inv.cwd || spec.cwd;
      const env = buildWorkerTargetEnv(spec);
      const spawnCmd = buildSpawnCommand(spec.binary, inv.args, process.platform, env, cwd);
      const rememberSession = (convId) => rememberWorkerSession(job, driver.id, convId, root);

      const execution = invokeNativeRuntimeOp('budget_resolve', {
        kind: 'execution',
        raw: spec.timeout ?? null,
      });
      const runResult = await runStreaming({
        driver,
        binary: spawnCmd.cmd,
        args: spawnCmd.args,
        windowsVerbatimArguments: Boolean(spawnCmd.windowsVerbatimArguments),
        stdinText: inv.stdinText,
        cwd,
        env,
        job,
        budget:
          execution?.kind === 'infinite'
            ? null
            : (execution?.ms ?? resolveSendBudgetMs(spec.timeout)),
        stallTimeout: job.stall_timeout,
        effort: spec.effort || job.effort,
        signal,
        observeOwner,
        update(fields) {
          const accepted = updateWorkerExecution(job, fields, root);
          if (!accepted && !fields.target_identity) {
            throw new Error(
              'Worker execution changed while registering the target or its cleanup.'
            );
          }
          return accepted;
        },
        conversation: rememberSession,
      });
      if (runResult.payload?.conversation_id) rememberSession(runResult.payload.conversation_id);
      if (signal.aborted) {
        throw Object.assign(new Error('Execution canceled.'), {
          reason: 'canceled',
          native: runResult.native,
        });
      }
      await finalizeCompletedWorkerJob({
        expectedWorker: job,
        spec,
        driver,
        started,
        branch: currentBranch,
        gitBaseline,
        runResult,
        root,
        cooldownConfig: resolveEffectiveRouting(effectiveConfig.routing)?.cooldown,
      });
    },
  });
}
