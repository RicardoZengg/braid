import { spawn } from 'node:child_process';
import { isAbsolute } from 'node:path';
import { getDriver } from '../drivers/index.mjs';
import { invokeNativeDispatchOp } from '../native-core.mjs';
import {
  assertAgentEnabled,
  buildSpawnCommand,
  isExecutableFile,
  loadEffectiveConfig,
  resolveEffectivePermissions,
  resolveTargetBinary,
} from '../targets.mjs';
import {
  DEFAULT_ASK_TIMEOUT,
  DEFAULT_CANCEL_GRACE_MS,
  MAX_BACKGROUND_MS,
  die,
  durationToMs,
  parseFiniteTimeout,
  parseOptionalStallTimeout,
  parseWaitTimeoutOverride,
  pickExplicitPermission,
  readTaskPrompt,
  resolveCompositeWaitBudgetMs,
  validatePermissionsFlags,
} from '../cli-args.mjs';
import { repoRoot } from '../job-store.mjs';
import {
  dispatchContinue,
  dispatchRestart,
  dispatchSend,
  formatSendJsonPayload,
} from '../dispatch-service.mjs';
import { createExecutionTree } from '../process-tree.mjs';
import { consumeCachedUpdateNotice, triggerBackgroundUpdateCheck } from '../update-check.mjs';
import { waitForSingleJob } from './lifecycle.mjs';
import { resolveEffectiveRoutingDepth } from '../routing-state.mjs';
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

function resolveStallTimeoutFlag(opts) {
  try {
    return parseOptionalStallTimeout(opts.stallTimeout);
  } catch (err) {
    die(formatCliSendError(err.message));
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

function formatCliSendError(msg) {
  return String(msg || '')
    .replace(/^invalid timeout /u, 'invalid --timeout ')
    .replace(/^timeout /u, '--timeout ');
}

function emitLaunchedJob(record, { opts, root, timeout, waitOverride, detail, jsonPayload }) {
  if (opts.wait) {
    return waitForLaunchedJob(record, { root, timeout, waitOverride, detail });
  }
  if (opts.json && jsonPayload) {
    process.stdout.write(JSON.stringify(jsonPayload) + '\n');
    return;
  }
  process.stdout.write(
    `Job ${record.id} started (${detail}).\nCollect with: braid wait ${record.id}\n`
  );
}

function runDispatchOrDie(fn, fallbackMsg) {
  try {
    return fn();
  } catch (err) {
    if (err?.alreadyPrinted) throw err;
    die(formatCliSendError(err?.message || fallbackMsg));
  }
}

export async function cmdSend(opts) {
  if (!opts.to) die('`send` requires `--to <agy|codex|claude|dsh|grok>`');
  validatePermissionsFlags(opts);
  const waitOverride = resolveWaitOverride(opts);
  const stallTimeout = resolveStallTimeoutFlag(opts);
  const prompt = readTaskPrompt(opts);
  const dispatched = runDispatchOrDie(
    () =>
      dispatchSend({
        to: opts.to,
        prompt,
        cwd: process.cwd(),
        readonly: opts.readonly,
        restricted: Boolean(opts.restricted),
        unrestricted: Boolean(opts.unrestricted),
        explicitConfigPath: opts.config || null,
        raw: Boolean(opts.raw),
        model: opts.model,
        effort: opts.effort,
        timeout: opts.timeout,
        stallTimeout,
        worktree: opts.worktree,
        mirrorEnv: Boolean(opts.mirrorEnv),
        verifyCmd: opts.verify || null,
        callerHost: opts.callerHost || null,
        callerSessionId: opts.callerSession || null,
        callerSessionTitle: opts.callerTitle || null,
        onNotice: (msg) => process.stderr.write(`${msg}\n`),
      }),
    'send failed'
  );
  const { record, root, timeout, summary } = dispatched;
  const { config } = loadEffectiveConfig({ workspaceRoot: root, explicitConfigPath: opts.config });
  maybeEmitUpdateNotice(config);
  return emitLaunchedJob(record, {
    opts,
    root,
    timeout,
    waitOverride,
    detail: summary,
    jsonPayload: formatSendJsonPayload(record),
  });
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

async function stopForegroundTree(child, startedAt, spawnedAt, killSignal) {
  try {
    const tree = createExecutionTree({ child, startedAt, spawnedAt });
    const deadlineAt = Date.now() + DEFAULT_CANCEL_GRACE_MS;
    const result = await tree.stop(undefined, deadlineAt, { fallbackSignal: killSignal });
    if (!result.confirmed)
      process.stderr.write(`braid warning: process-tree cleanup unconfirmed (${result.reason}).\n`);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.unref();
  }
}

function runForegroundChild(
  spawnCmd,
  { cwd, stdinText, driverId, timeout, timeoutMs, env = null }
) {
  // Synchronous native capture cannot forward POSIX SIGTERM. Node wrappers may leave
  // detached pipe holders alive, unlike a Windows Job which terminates all descendants.
  const budget = timeoutMs + ASK_TIMEOUT_GRACE_MS;
  const capture =
    process.platform === 'win32' &&
    process.arch === 'x64' &&
    isAbsolute(spawnCmd.cmd) &&
    spawnCmd.cmd !== process.execPath &&
    !spawnCmd.windowsVerbatimArguments &&
    budget <= MAX_BACKGROUND_MS &&
    isExecutableFile(spawnCmd.cmd);
  const native = invokeNativeDispatchOp('ask_timeout_and_run', {
    timeout: capture ? `${budget}ms` : timeout,
    ...(capture && {
      program: spawnCmd.cmd,
      args: spawnCmd.args,
      cwd,
      readonly: true,
      stdinText: stdinText ?? null,
      env: Object.fromEntries(Object.entries(env ?? {}).filter(([k, v]) => process.env[k] !== v)),
    }),
  });
  if (capture && native) {
    if (native.launchError) die(`failed to launch ${driverId}: ${native.launchError}`);
    if (native.stop) {
      if (!native.cleanup?.confirmed)
        process.stderr.write(
          `braid warning: process-tree cleanup unconfirmed (${native.cleanup?.reason}).\n`
        );
      if (native.stop === 'timeout') die(`ask timed out after ${timeout}`);
      if (native.stop === 'output_limit')
        die(`ask output exceeded maxBuffer (${ASK_MAX_BUFFER_BYTES} bytes)`);
      if (native.stop === 'input_closed')
        die(`failed to write prompt to ${driverId}: stdin did not finish writing before exit`);
      die('ask stdout error: stream error');
    }
    return native;
  }
  return new Promise((resolve) => {
    const hasStdin = stdinText !== null && stdinText !== undefined;
    let child;
    const startedAt = Date.now();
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

    const spawnedAt = Date.now();
    const stdoutChunks = [];
    const stderrChunks = [];
    let totalBytes = 0;
    let settled = false;
    let exitCode = null;
    let stdinError = null;
    let stdinFinished = !hasStdin;
    let cancelExecTimer = () => {};
    let drainTimer = null;

    const clearTimers = () => {
      cancelExecTimer();
      clearTimeout(drainTimer);
    };

    const fail = async (message, code = 1, { killSignal = 'SIGKILL' } = {}) => {
      if (settled) return;
      settled = true;
      clearTimers();
      const alive = Boolean(
        killSignal && child.pid && child.exitCode === null && child.signalCode === null
      );
      try {
        if (alive) await stopForegroundTree(child, startedAt, spawnedAt, killSignal);
      } catch {
        process.stderr.write('braid warning: process-tree cleanup failed.\n');
      } finally {
        process.removeListener('SIGTERM', onSigterm);
        destroyChildPipes(child);
        resolve({ failure: { message, code } });
      }
    };

    const complete = (code) => {
      if (settled) return;
      settled = true;
      clearTimers();
      process.removeListener('SIGTERM', onSigterm);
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
    const deadline = (native?.timeoutMs ?? timeoutMs) + ASK_TIMEOUT_GRACE_MS;
    cancelExecTimer = scheduleDeadline(deadline, () => {
      fail(`ask timed out after ${timeout}`);
    });
  });
}

async function executeForegroundAsk(driver, binary, inv, workspace, timeout, timeoutMs) {
  const cwd = inv.cwd || workspace;
  const env = {
    ...buildDelegationShellEnv(process.env),
    BRAID_ROUTING_DEPTH: String(
      Math.min(Number.MAX_SAFE_INTEGER, resolveEffectiveRoutingDepth(0, process.env) + 1)
    ),
  };
  const spawnCmd = buildSpawnCommand(binary, inv.args, process.platform, env, cwd);
  const res = await runForegroundChild(spawnCmd, {
    cwd,
    stdinText: inv.stdinText,
    driverId: driver.id,
    timeout,
    timeoutMs,
    env,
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

export async function cmdContinue(opts) {
  validatePermissionsFlags(opts);
  const waitOverride = resolveWaitOverride(opts);
  const stallTimeout = resolveStallTimeoutFlag(opts);
  const { record, prev, root, jobRoot, timeout, detail } = runDispatchOrDie(
    () =>
      dispatchContinue({
        id: opts.id || opts._[0] || null,
        last: Boolean(opts.last),
        to: opts.to || null,
        readPrompt: () => readTaskPrompt(opts),
        cwd: process.cwd(),
        readonly: opts.readonly,
        permissions: pickExplicitPermission(opts, null),
        explicitConfigPath: opts.config || null,
        raw: opts.raw,
        model: opts.model,
        effort: opts.effort,
        timeout: opts.timeout,
        stallTimeout,
        callerHost: opts.callerHost || null,
        callerSessionId: opts.callerSession || null,
        callerSessionTitle: opts.callerTitle || null,
      }),
    'continue failed'
  );
  const { config } = loadEffectiveConfig({
    workspaceRoot: jobRoot,
    explicitConfigPath: opts.config,
  });
  maybeEmitUpdateNotice(config);
  return emitLaunchedJob(record, {
    opts,
    root,
    timeout,
    waitOverride,
    detail,
    jsonPayload: {
      job_id: record.id,
      continued_from: prev.id,
      conversation_id: record.conversation_id,
      target: record.target,
      status: record.status,
      readonly: record.readonly,
      permissions: record.permissions,
      model: record.model,
      effort: record.effort,
    },
  });
}

export async function cmdRestart(opts) {
  validatePermissionsFlags(opts);
  const waitOverride = resolveWaitOverride(opts);
  const stallTimeout = resolveStallTimeoutFlag(opts);
  const { record, prev, root, timeout, detail } = runDispatchOrDie(
    () =>
      dispatchRestart({
        id: opts._[0] || opts.id || null,
        cwd: process.cwd(),
        permissions: pickExplicitPermission(opts, null),
        explicitConfigPath: opts.config || null,
        model: opts.model,
        effort: opts.effort,
        timeout: opts.timeout,
        stallTimeout,
      }),
    'restart failed'
  );
  if (opts.json) {
    return emitLaunchedJob(record, {
      opts,
      root,
      timeout,
      waitOverride,
      detail,
      jsonPayload: {
        job_id: record.id,
        restarted_from: prev.id,
        target: record.target,
        status: record.status,
        readonly: record.readonly,
        permissions: record.permissions,
        model: record.model,
        effort: record.effort,
      },
    });
  }
  if (opts.wait) {
    return waitForLaunchedJob(record, { root, timeout, waitOverride, detail });
  }
  process.stdout.write(
    `Restarted ${prev.id} as new job ${record.id} (${record.target}).\n` +
      `Collect with: braid wait ${record.id}\n`
  );
}
