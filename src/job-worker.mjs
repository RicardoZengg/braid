import fs from 'node:fs';
import path from 'node:path';
import {
  buildPromptEnvelope,
  computePorcelainDelta,
  FOOTER_DELTA_HEADER,
  FOOTER_WARNING_HEADER,
  gitBranch,
  gitPorcelain,
  resolveEnvelopeResponseLanguage,
} from './envelope.mjs';
import { getDriver } from './drivers/index.mjs';
import { captureGitBaseline, collectGitManifest, gitHeadSha } from './flow/git-delta.mjs';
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
import { buildDelegationShellEnv, resolveWindowsGitBash } from './win-shell.mjs';
import {
  finishJob,
  makeJobId,
  normalizeWorkspaceDeltaPath,
  repoRoot,
  updateJob,
  updateState,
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
    worker_identity: null,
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
  fs.writeFileSync(paths.spec_file, JSON.stringify(spec, null, 2) + '\n');

  const child = spawnDetachedWorkerProcess(id, cwd, paths.log_file);
  const record = buildInitialJobRecord({
    id,
    driverId: driver.id,
    baseMeta,
    pid: child.pid,
    conversationId,
    continuedFrom,
    restartedFrom,
    handedOffFrom,
    forkedFrom,
    paths,
  });

  updateState((state) => {
    state.jobs.push(record);
  }, root);

  return record;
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
    out.push(`M  ${file}`);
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
  jobId,
  spec,
  driver,
  started,
  branch,
  beforePorcelain,
  gitBaseline,
  runResult,
  root,
  cooldownConfig,
}) {
  const porcelainDelta = computePorcelainDelta(beforePorcelain, gitPorcelain(spec.cwd));
  const manifest = gitBaseline ? collectGitManifest(spec.cwd, gitBaseline) : null;
  const delta = mergeDeltaEntries(porcelainDelta, manifest?.files);
  const verification = spec.verify_cmd
    ? runWorkspaceVerification({ command: spec.verify_cmd, cwd: spec.cwd })
    : null;
  const { deliverable: baseDeliverable, hasWarnings: baseWarnings } = appendWorkspaceDeltaReport(
    (runResult.payload?.response || '').trimEnd(),
    spec,
    delta,
    Boolean(runResult.observationWarnings?.length)
  );
  const deliverable = verification
    ? `${baseDeliverable}${formatVerificationFooter(verification)}`
    : baseDeliverable;
  const hasWarnings = baseWarnings || Boolean(verification && !verification.ok);
  logWorkerCompletion(driver, spec, runResult, started);

  const endHead = gitHeadSha(spec.cwd);
  const patch = buildCompletionPatch({
    hasWarnings,
    runResult,
    branch,
    gitBaseline,
    endHead,
    verification,
    delta,
  });
  // Workspace delta and --verify are done and every remaining path is absolute: release the
  // cwd directory handle before the terminal write so `braid wait` teardown is not EBUSY.
  releaseWorkerCwd();
  const job = finishJob(jobId, deliverable + '\n', patch, root);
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

function rememberWorkerSession(jobId, driverId, convId, root) {
  updateState((state) => {
    const j = state.jobs.find((x) => x.id === jobId);
    if (j) j.conversation_id = convId;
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
    async run({ job, spec, root, signal }) {
      const driver = getDriver(spec.target);
      const beforePorcelain = gitPorcelain(spec.cwd);
      const gitBaseline = captureGitBaseline(spec.cwd);
      const currentBranch = gitBranch(spec.cwd);
      if (gitBaseline?.head) {
        updateJob(jobId, { base_head: gitBaseline.head }, root);
      }
      const effectiveConfig = loadEffectiveConfig({
        workspaceRoot: spec.root,
        explicitConfigPath: spec.explicit_config_path || null,
      }).config;
      const { header: envelopeHeader, separator } = buildPromptEnvelope({
        cwd: spec.cwd,
        branch: currentBranch,
        readonly: spec.readonly,
        preExistingPorcelain: beforePorcelain,
        isContinuation: Boolean(spec.conversation_id),
        raw: spec.raw,
        responseLanguage: resolveEnvelopeResponseLanguage(effectiveConfig),
        windowsGitBash: resolveWindowsGitBash(),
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
      });
      const spawnCmd = buildSpawnCommand(spec.binary, inv.args);
      const rememberSession = (convId) => rememberWorkerSession(jobId, driver.id, convId, root);

      const runResult = await runStreaming({
        driver,
        binary: spawnCmd.cmd,
        args: spawnCmd.args,
        windowsVerbatimArguments: Boolean(spawnCmd.windowsVerbatimArguments),
        stdinText: inv.stdinText,
        cwd: inv.cwd || spec.cwd,
        env: buildWorkerTargetEnv(spec),
        job,
        budget: resolveSendBudgetMs(spec.timeout),
        stallTimeout: job.stall_timeout,
        effort: spec.effort || job.effort,
        signal,
        update: (fields) => updateJob(jobId, fields, root),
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
        jobId,
        spec,
        driver,
        started,
        branch: currentBranch,
        beforePorcelain,
        gitBaseline,
        runResult,
        root,
        cooldownConfig: resolveEffectiveRouting(effectiveConfig.routing)?.cooldown,
      });
    },
  });
}
