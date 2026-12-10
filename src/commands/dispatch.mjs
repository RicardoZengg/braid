import fs from 'node:fs';
import { spawn } from 'node:child_process';
import { getDriver } from '../drivers/index.mjs';
import {
  assertAgentEnabled,
  buildSpawnCommand,
  loadEffectiveConfig,
  resolveEffectivePermissions,
  resolveTargetBinary,
} from '../targets.mjs';
import {
  DEFAULT_ASK_TIMEOUT,
  die,
  durationToMs,
  parseFiniteTimeout,
  parseWaitTimeoutOverride,
  pickExplicitPermission,
  readTaskPrompt,
  resolveCompositeWaitBudgetMs,
  validatePermissionsFlags,
  validateSendTimeout,
} from '../cli-args.mjs';
import {
  jobLaunchContinuity,
  liveJobStatus,
  loadState,
  repoRoot,
  resolveJob,
} from '../job-store.mjs';
import { launchDetachedJob } from '../job-worker.mjs';
import {
  createManagedWorktree,
  cleanupManagedWorktree,
  resolveWorktreeAnchoredCwd,
} from '../worktree.mjs';
import { processTable, stopExecution } from '../process-tree.mjs';
import { consumeCachedUpdateNotice, triggerBackgroundUpdateCheck } from '../update-check.mjs';
import { waitForSingleJob } from './lifecycle.mjs';
import { buildDelegationShellEnv } from '../win-shell.mjs';

const WAIT_TEARDOWN_GRACE_MS = 30_000;
const ASK_MAX_BUFFER_BYTES = 32 * 1024 * 1024;
const ASK_PIPE_DRAIN_MS = 500;
const ASK_TIMEOUT_GRACE_MS = 15_000;
const MAX_TIMEOUT_MS = 2_147_483_647;

function validateWaitFlags(opts) {
  if (opts.wait && opts.json) {
    die('cannot combine `--wait` and `--json`');
  }
}

function resolveWaitOverride(opts) {
  validateWaitFlags(opts);
  if (opts.waitTimeout === undefined) return null;
  try {
    return parseWaitTimeoutOverride(opts.waitTimeout);
  } catch (err) {
    die(err.message);
  }
}

async function waitForLaunchedJob(record, { root, timeout, detail, waitOverride = null }) {
  process.stderr.write(`[braid] job ${record.id} started (${detail})\n`);
  // Keep the command alive past the worker's hard timeout so hard_timeout -> attention (exit 5)
  // finishes recording before the command exits (prevents Windows Job Object premature reaping).
  // An unlimited worker has no deadline: wait until it settles instead of truncating at 20m.
  const budget = resolveCompositeWaitBudgetMs(timeout, waitOverride, WAIT_TEARDOWN_GRACE_MS);
  return waitForSingleJob(record.id, { root, budget, cancelOnSignal: true });
}

function validateFiniteTimeout(raw, fallback, label) {
  try {
    return parseFiniteTimeout(raw, fallback, { label });
  } catch (err) {
    die(err.message);
  }
}

function maybeEmitUpdateNotice(config) {
  triggerBackgroundUpdateCheck({ config });
  const notice = consumeCachedUpdateNotice({ config });
  if (notice) process.stderr.write(`${notice}\n`);
}

/** `--worktree` from a monorepo package must run in the same package inside the worktree. */
function anchorWorktreeCwd(invokeCwd, root, opts) {
  const worktreeMeta = createManagedWorktree(root, {
    name: typeof opts.worktree === 'string' ? opts.worktree : null,
    mirrorEnv: Boolean(opts.mirrorEnv),
  });
  const anchor = resolveWorktreeAnchoredCwd(invokeCwd, root, worktreeMeta.path);
  if (anchor.missing_in_head) {
    process.stderr.write(
      `[braid] worktree "${worktreeMeta.name}" does not contain "${anchor.rel_subdir}" ` +
        'at HEAD; using worktree root.\n'
    );
  }
  return { worktreeMeta, cwd: anchor.cwd };
}

export async function cmdSend(opts) {
  if (!opts.to) die('`send` requires `--to <agy|codex|claude|dsh|grok>`');
  validatePermissionsFlags(opts);
  const waitOverride = resolveWaitOverride(opts);
  const prompt = readTaskPrompt(opts);
  const root = repoRoot(process.cwd());
  const { config } = loadEffectiveConfig({ workspaceRoot: root, explicitConfigPath: opts.config });
  const timeout = validateSendTimeout(opts.timeout || config.timeouts?.send);
  const permissions = resolveEffectivePermissions(config, String(opts.to).toLowerCase(), {
    restricted: Boolean(opts.restricted),
    unrestricted: Boolean(opts.unrestricted),
  });
  maybeEmitUpdateNotice(config);
  const invokeCwd = process.cwd();
  let targetCwd = invokeCwd;
  let worktreeMeta = null;
  if (opts.worktree) {
    const anchored = anchorWorktreeCwd(invokeCwd, root, opts);
    worktreeMeta = anchored.worktreeMeta;
    targetCwd = anchored.cwd;
  }
  let record;
  try {
    record = launchDetachedJob({
      target: opts.to,
      prompt,
      readonly: opts.readonly ?? Boolean(config.defaultReadonly),
      permissions,
      explicitConfigPath: opts.config,
      raw: Boolean(opts.raw),
      model: opts.model,
      effort: opts.effort,
      timeout,
      worktreeMeta,
      verifyCmd: opts.verify || null,
      cwd: targetCwd,
      callerHost: opts.callerHost || null,
      callerSessionId: opts.callerSession || null,
      callerSessionTitle: opts.callerTitle || null,
    });
  } catch (err) {
    // Validation/binary failures must not leak the worktree we just created.
    if (worktreeMeta) {
      try {
        cleanupManagedWorktree(root, worktreeMeta.path, { force: true });
      } catch {}
    }
    throw err;
  }

  const access = record.readonly ? 'readonly' : 'writable';
  const summary =
    `target=${record.target}, access=${access}, permissions=${record.permissions}, ` +
    `model=${record.model || 'default'}` +
    (record.effort ? `, effort=${record.effort}` : '');

  if (opts.wait) {
    return waitForLaunchedJob(record, { root, timeout, waitOverride, detail: summary });
  }

  if (opts.json) {
    process.stdout.write(
      JSON.stringify({
        job_id: record.id,
        target: record.target,
        status: record.status,
        readonly: record.readonly,
        permissions: record.permissions,
        model: record.model,
        effort: record.effort,
        timeout: record.timeout,
        ...(record.worktree_path
          ? { worktree_path: record.worktree_path, worktree_branch: record.worktree_branch }
          : {}),
        started_at: record.started_at,
      }) + '\n'
    );
    return;
  }

  process.stdout.write(
    `Job ${record.id} started (${summary}).\nCollect with: braid wait ${record.id}\n`
  );
}

function destroyChildPipes(child) {
  child.stdin?.destroy();
  child.stdout?.destroy();
  child.stderr?.destroy();
}

function scheduleDeadline(delayMs, onExpire) {
  const deadlineMs = Date.now() + Math.max(0, delayMs);
  let timer = null;
  let canceled = false;
  const arm = () => {
    if (canceled) return;
    const remaining = deadlineMs - Date.now();
    if (remaining <= 0) {
      onExpire();
      return;
    }
    timer = setTimeout(arm, Math.min(remaining, MAX_TIMEOUT_MS));
  };
  timer = setTimeout(arm, Math.min(Math.max(0, delayMs), MAX_TIMEOUT_MS));
  return () => {
    canceled = true;
    clearTimeout(timer);
  };
}

async function stopForegroundTree(child, killSignal, initialRows = null) {
  let rows = initialRows;
  const root = rows?.find((row) => row.pid === child.pid) || null;
  if (root) {
    await stopExecution(root, [], () => {
      const first = rows;
      rows = null;
      return first || processTable();
    });
  }
  if (child.exitCode === null && child.signalCode === null) {
    try {
      child.kill(killSignal);
    } catch {}
    child.unref();
  }
}

function runForegroundChild(
  spawnCmd,
  { cwd, stdinText, driverId, timeout, timeoutMs, env = null }
) {
  return new Promise((resolve) => {
    const hasStdin = stdinText !== null && stdinText !== undefined;
    let child;
    try {
      child = spawn(spawnCmd.cmd, spawnCmd.args, {
        cwd,
        stdio: [hasStdin ? 'pipe' : 'ignore', 'pipe', 'pipe'],
        windowsHide: true,
        windowsVerbatimArguments: Boolean(spawnCmd.windowsVerbatimArguments),
        ...(env ? { env } : {}),
      });
    } catch (err) {
      resolve({ failure: { message: `failed to launch ${driverId}: ${err.message}`, code: 1 } });
      return;
    }

    const stdoutChunks = [];
    const stderrChunks = [];
    let totalBytes = 0;
    let settled = false;
    let exitCode = null;
    let stdinError = null;
    let stdinFinished = !hasStdin;
    let cancelExecTimer = () => {};
    let drainTimer = null;

    const cleanup = () => {
      cancelExecTimer();
      clearTimeout(drainTimer);
      process.removeListener('SIGTERM', onSigterm);
    };

    const fail = async (message, code = 1, { killSignal = 'SIGKILL' } = {}) => {
      if (settled) return;
      settled = true;
      cleanup();
      const alive = Boolean(
        killSignal && child.pid && child.exitCode === null && child.signalCode === null
      );
      const initialRows = alive ? processTable() : null;
      destroyChildPipes(child);
      if (alive) await stopForegroundTree(child, killSignal, initialRows);
      resolve({ failure: { message, code } });
    };

    const complete = (code) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
        exitCode: code ?? 1,
        stdinError,
        stdinFinished: stdinFinished || Boolean(child.stdin?.writableFinished),
      });
    };

    const onSigterm = () => fail('ask interrupted by SIGTERM', 143, { killSignal: 'SIGTERM' });

    const onChunk = (chunks, chunk) => {
      if (settled) return;
      totalBytes += chunk.length;
      if (totalBytes > ASK_MAX_BUFFER_BYTES) {
        fail(`ask output exceeded maxBuffer (${ASK_MAX_BUFFER_BYTES} bytes)`);
        return;
      }
      chunks.push(chunk);
    };

    child.once('error', (err) => {
      fail(`failed to launch ${driverId}: ${err.message}`, 1, { killSignal: null });
    });

    child.once('exit', (code) => {
      if (settled) return;
      exitCode = code;
      cancelExecTimer();
      drainTimer = setTimeout(() => {
        if (settled) return;
        complete(exitCode);
        destroyChildPipes(child);
      }, ASK_PIPE_DRAIN_MS);
    });

    child.once('close', (code) => {
      complete(code ?? exitCode);
    });

    child.stdout.on('data', (chunk) => onChunk(stdoutChunks, chunk));
    child.stderr.on('data', (chunk) => onChunk(stderrChunks, chunk));
    child.stdout.on('error', (err) => fail(`ask stdout error: ${err.message}`));
    child.stderr.on('error', (err) => fail(`ask stderr error: ${err.message}`));

    if (hasStdin && child.stdin) {
      child.stdin.once('finish', () => {
        stdinFinished = true;
      });
      child.stdin.on('error', (err) => {
        stdinError ||= err;
      });
      child.stdin.end(stdinText, 'utf8');
    }

    process.on('SIGTERM', onSigterm);
    cancelExecTimer = scheduleDeadline(timeoutMs + ASK_TIMEOUT_GRACE_MS, () => {
      fail(`ask timed out after ${timeout}`);
    });
  });
}

async function executeForegroundAsk(driver, binary, inv, workspace, timeout, timeoutMs) {
  const spawnCmd = buildSpawnCommand(binary, inv.args);
  const res = await runForegroundChild(spawnCmd, {
    cwd: inv.cwd || workspace,
    stdinText: inv.stdinText,
    driverId: driver.id,
    timeout,
    timeoutMs,
    env: buildDelegationShellEnv(process.env),
  });
  if (res.failure) die(res.failure.message, res.failure.code);
  let parsed;
  try {
    parsed = driver.parseForegroundOutput({
      stdout: res.stdout,
      stderr: res.stderr,
      exitCode: res.exitCode,
    });
  } catch (err) {
    die(err.message);
  }
  if (res.stdinError || !res.stdinFinished) {
    const detail = res.stdinError
      ? res.stdinError.message
      : 'stdin did not finish writing before exit';
    die(`failed to write prompt to ${driver.id}: ${detail}`);
  }
  return parsed;
}

export async function cmdAsk(opts) {
  if (!opts.to) die('`ask` requires `--to <agy|codex|claude|dsh|grok>`');
  validatePermissionsFlags(opts);
  const driver = getDriver(opts.to);
  const workspace = repoRoot(process.cwd());
  const { config } = loadEffectiveConfig({
    workspaceRoot: workspace,
    explicitConfigPath: opts.config,
  });
  assertAgentEnabled(config, driver.id);
  const binary = resolveTargetBinary(driver.id);
  if (!binary) {
    const hint = driver.installHint || '';
    die(`target CLI "${driver.id}" is not installed or not found on PATH.\n${hint}`);
  }
  const prompt = readTaskPrompt(opts);
  const timeout = validateFiniteTimeout(
    opts.timeout || config.timeouts?.ask || DEFAULT_ASK_TIMEOUT,
    DEFAULT_ASK_TIMEOUT,
    '--timeout'
  );
  const timeoutMs = durationToMs(timeout);

  const permissions = resolveEffectivePermissions(config, driver.id, {
    restricted: Boolean(opts.restricted),
    unrestricted: Boolean(opts.unrestricted),
  });
  const resolvedCfg = driver.resolveConfig({
    kind: 'ask',
    model: opts.model,
    effort: opts.effort,
    config,
  });
  const inv = driver.buildInvocation({
    kind: 'ask',
    prompt,
    model: resolvedCfg.model,
    effort: resolvedCfg.effort,
    timeout,
    workspace,
    readonly: true,
    permissions,
  });

  const t0 = Date.now();
  const parsed = await executeForegroundAsk(driver, binary, inv, workspace, timeout, timeoutMs);
  const elapsed = ((Date.now() - t0) / 1000).toFixed(1);
  maybeEmitUpdateNotice(config);
  process.stderr.write(
    `[braid] ask target=${driver.id} model=${resolvedCfg.model || 'default'}` +
      (resolvedCfg.effort ? ` effort=${resolvedCfg.effort}` : '') +
      ` permissions=${permissions} duration=${elapsed}s\n`
  );
  process.stdout.write((parsed.response || '').trimEnd() + '\n');
}

function resolveContinuationSourceJob(opts, root) {
  if (!opts.last) {
    const prevId = opts.id || opts._[0];
    if (!prevId) die('`continue` requires `--id <job-id>` or `--last`');
    return resolveJob(prevId, root);
  }
  const targetFilter = opts.to ? String(opts.to).toLowerCase() : null;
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
    die(
      opts.to
        ? `no previous resumable "${opts.to}" job found in this workspace`
        : 'no previous resumable braid job found in this workspace'
    );
  }
  return { job: prev, root };
}

function resolveExistingJobCwd(job, fallbackRoot, explicitCwd = null) {
  const targetCwd = explicitCwd || job.cwd || fallbackRoot || process.cwd();
  if (!fs.existsSync(targetCwd)) {
    die(`recorded working directory "${targetCwd}" for job ${job.id} no longer exists`);
  }
  return targetCwd;
}

export async function cmdContinue(opts) {
  validatePermissionsFlags(opts);
  const waitOverride = resolveWaitOverride(opts);
  const root = repoRoot();
  const { job: prev, root: jobRoot } = resolveContinuationSourceJob(opts, root);
  if (liveJobStatus(prev) === 'running') {
    die(`job ${prev.id} is still running — wait for it or cancel it before continuing`);
  }
  if (!prev.conversation_id) {
    die(
      `job ${prev.id} has no recorded session/conversation ID to continue ` +
        `(use \`restart ${prev.id}\` instead)`
    );
  }
  const targetCwd = resolveExistingJobCwd(prev, jobRoot);
  const prompt = readTaskPrompt(opts);
  const timeout = validateSendTimeout(opts.timeout || prev.timeout);
  const { config } = loadEffectiveConfig({
    workspaceRoot: jobRoot,
    explicitConfigPath: opts.config,
  });
  maybeEmitUpdateNotice(config);
  const readonly = opts.readonly !== undefined ? Boolean(opts.readonly) : Boolean(prev.readonly);
  const record = launchDetachedJob({
    target: prev.target,
    prompt,
    readonly,
    permissions: pickExplicitPermission(opts, prev.permissions || null),
    explicitConfigPath: opts.config,
    raw: opts.raw !== undefined ? Boolean(opts.raw) : Boolean(prev.raw),
    model: opts.model,
    effort: opts.effort,
    prior: prev,
    timeout,
    conversationId: prev.conversation_id,
    continuedFrom: prev.id,
    cwd: targetCwd,
    ...jobLaunchContinuity(prev, { readonly }),
    callerHost: opts.callerHost || null,
    callerSessionId: opts.callerSession || null,
    callerSessionTitle: opts.callerTitle || null,
  });

  const detail = `continuing ${prev.id} on ${record.target}, session=${record.conversation_id}`;
  if (opts.wait) {
    return waitForLaunchedJob(record, { root: repoRoot(targetCwd), timeout, waitOverride, detail });
  }

  if (opts.json) {
    process.stdout.write(
      JSON.stringify({
        job_id: record.id,
        continued_from: prev.id,
        conversation_id: record.conversation_id,
        target: record.target,
        status: record.status,
        readonly: record.readonly,
        permissions: record.permissions,
        model: record.model,
        effort: record.effort,
      }) + '\n'
    );
    return;
  }

  process.stdout.write(
    `Job ${record.id} started (${detail}).\nCollect with: braid wait ${record.id}\n`
  );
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

export async function cmdRestart(opts) {
  validatePermissionsFlags(opts);
  const waitOverride = resolveWaitOverride(opts);
  const prevId = opts._[0] || opts.id;
  if (!prevId) die('`restart` requires `<job-id>`');
  const root = repoRoot();
  const { job: prev, root: jobRoot } = resolveJob(prevId, root);
  if (prev.target === 'flow') {
    const rawTarget = String(prev.flow_specifier || prev.model || '<flow-name>');
    const flowTarget = /\s/u.test(rawTarget) ? JSON.stringify(rawTarget) : rawTarget;
    die(
      `cannot \`restart\` flow job ${prev.id}; ` +
        `rerun with \`braid flow ${flowTarget} --prompt "..."\``
    );
  }
  if (liveJobStatus(prev) === 'running') {
    die(`job ${prev.id} is still running — cancel it before restarting`);
  }
  if (!prev.spec_file || !fs.existsSync(prev.spec_file)) {
    die(`job ${prev.id} has no stored spec_file to restart`);
  }
  const spec = JSON.parse(fs.readFileSync(prev.spec_file, 'utf8'));
  const targetCwd = resolveExistingJobCwd(prev, jobRoot, spec.cwd);
  const timeout = validateSendTimeout(opts.timeout || spec.timeout);
  const readonly = Boolean(spec.readonly);
  const record = launchDetachedJob({
    target: spec.target,
    prompt: spec.prompt,
    readonly,
    permissions: pickExplicitPermission(opts, spec.permissions || null),
    explicitConfigPath: opts.config,
    raw: spec.raw,
    model: opts.model,
    effort: opts.effort,
    prior: buildRestartPrior(prev, spec),
    timeout,
    restartedFrom: prev.id,
    cwd: targetCwd,
    ...jobLaunchContinuity(spec, { readonly }),
  });
  if (opts.wait) {
    return waitForLaunchedJob(record, {
      root: repoRoot(targetCwd),
      timeout,
      waitOverride,
      detail: `restarted ${prev.id} on ${record.target}`,
    });
  }
  process.stdout.write(
    `Restarted ${prev.id} as new job ${record.id} (${record.target}).\n` +
      `Collect with: braid wait ${record.id}\n`
  );
}
