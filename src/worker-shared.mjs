import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fork, spawn } from 'node:child_process';
import { DEFAULT_CANCEL_GRACE_MS, JOB_EXIT_CODES, setWorkerMode } from './cli-args.mjs';
import { loadEffectiveConfig } from './config.mjs';
import { queueDshReportReinject } from './dsh-report-reinject.mjs';
import { hostSupportsReinject } from './host-registry.mjs';
import { resolveBraidBinPath } from './installer-templates.mjs';
import { isNativeWorkerEnabled, resolveNativeBraidBin } from './native-bin.mjs';
import { dispatchJobCallbacks } from './job-callbacks.mjs';
import { gitHeadSha } from './flow/git-delta.mjs';
import { nativeFlow } from './flow/native.mjs';
import {
  diagnosticPacket,
  classifyFailureCertainty,
  isTimeoutReason,
  readObservation,
} from './job-diagnostics.mjs';
import { finishJob, loadState, pidAlive, repoRoot, sameWorker, updateJob } from './job-store.mjs';
import {
  createWorkerProbe,
  isProcessIdentityAlive,
  isProcessIdentityAliveAsync,
  workerIdentityAsync,
} from './process-tree.mjs';

export { DEFAULT_CANCEL_GRACE_MS };

// Local owner liveness is checked on every cancel tick. Identity is only a reuse guard, so keep
// its asynchronous probe on a slower, explicit cadence instead of starting a new PowerShell
// process every second while the owner remains alive.
const DEFAULT_OWNER_IDENTITY_RECHECK_MS = 5_000;

export function buildJobArtifactPaths(jobsDir, id) {
  return {
    spec_file: path.join(jobsDir, `${id}.spec.json`),
    events_file: path.join(jobsDir, `${id}.events.jsonl`),
    progress_file: path.join(jobsDir, `${id}.progress.json`),
    result_file: path.join(jobsDir, `${id}.result.md`),
    log_file: path.join(jobsDir, `${id}.log`),
  };
}

export function spawnDetachedWorkerProcess(id, cwd, logFile, subcmd = '_worker') {
  const logFd = fs.openSync(logFile, 'a');
  try {
    const nativeBin =
      isNativeWorkerEnabled() && (subcmd === '_worker' || subcmd === '_flow_worker')
        ? resolveNativeBraidBin()
        : null;
    const [cmd, args] = nativeBin
      ? [nativeBin, [subcmd, id]]
      : [process.execPath, [resolveBraidBinPath(), subcmd, id]];
    const child = spawn(cmd, args, {
      cwd,
      env: process.env,
      detached: true,
      windowsHide: true,
      stdio: ['ignore', logFd, logFd],
    });
    // Identity is published by the worker after launch. Never synchronously start a Windows
    // PowerShell probe in the dispatching process.
    child.workerIdentity = null;
    child.unref();
    return child;
  } finally {
    fs.closeSync(logFd);
  }
}

function setIfTruthy(obj, key, value) {
  if (value) obj[key] = value;
}

function firstTruthy(...vals) {
  for (const v of vals) if (v) return v;
  return null;
}

function deriveRootCaller(prior, current) {
  const src =
    prior?.root_caller && typeof prior.root_caller === 'object' ? prior.root_caller : null;
  const host = firstTruthy(src?.host, prior?.caller_host, current.caller_host);
  const sid = firstTruthy(src?.session_id, prior?.caller_session_id, current.caller_session_id);
  const title = firstTruthy(
    src?.title_snapshot,
    prior?.caller_session_title,
    current.caller_session_title
  );
  if (!host && !sid) return null;
  return { host, session_id: sid, ...(title ? { title_snapshot: title } : {}) };
}

const FLOW_ATTR_MAP = [
  ['flow_stage', 'flowStage'],
  ['flow_role', 'flowRole'],
  ['workflow_task', 'workflowTask'],
  ['owner_pid', 'ownerPid'],
  ['owner_identity', 'ownerIdentity'],
];

export function resolveJobAttribution(
  callerHost,
  callerSessionId,
  flowMeta = null,
  prior = null,
  callerTitle = null
) {
  const explicitSessionId = firstTruthy(callerSessionId, process.env.BRAID_CALLER_SESSION_ID);
  const inferredAgyHost =
    !explicitSessionId && process.env.ANTIGRAVITY_CONVERSATION_ID ? 'agy' : null;
  const attr = {
    caller_host: firstTruthy(callerHost, process.env.BRAID_CALLER_HOST, inferredAgyHost),
    caller_session_id: firstTruthy(explicitSessionId, process.env.ANTIGRAVITY_CONVERSATION_ID),
  };
  // A shell/terminal dispatch has no host-injected session id; record it as `cli` so the
  // session tree groups it accurately instead of dumping it into the legacy bucket.
  if (!attr.caller_host && !attr.caller_session_id) attr.caller_host = 'cli';
  setIfTruthy(
    attr,
    'caller_session_title',
    firstTruthy(callerTitle, process.env.BRAID_CALLER_SESSION_TITLE)
  );
  const rootCaller = deriveRootCaller(prior, attr);
  if (rootCaller) attr.root_caller = rootCaller;
  setIfTruthy(attr, 'thread_id', firstTruthy(prior?.thread_id, prior?.id));
  setIfTruthy(attr, 'flow_id', firstTruthy(flowMeta?.flowId, process.env.BRAID_FLOW_ID));
  setIfTruthy(
    attr,
    'parent_job_id',
    firstTruthy(flowMeta?.parentJobId, process.env.BRAID_PARENT_JOB_ID)
  );
  if (flowMeta) {
    for (const [dst, src] of FLOW_ATTR_MAP) setIfTruthy(attr, dst, flowMeta[src]);
  }
  return attr;
}

function classifyFailedStatus(job, reason) {
  if (job.status === 'canceled' || reason === 'canceled') return 'canceled';
  // A staged workflow waiting on the operator is not a failure: keep exit 5 / status attention.
  if (reason === 'attention') return 'attention';
  if (isTimeoutReason(reason) && job.conversation_id) return 'attention';
  return 'error';
}

// Windows keeps a directory handle for the process cwd, so a terminal state written while
// sitting inside `job.cwd` makes the caller's teardown (`braid wait` + rmdir) fail with EBUSY.
export function releaseWorkerCwd() {
  if (process.platform !== 'win32') return;
  try {
    process.chdir(os.tmpdir());
  } catch {}
}

export function recordWorkerFailure(
  jobId,
  error,
  root,
  endHead = null,
  expectedSeq = null,
  expectedWorker = null
) {
  const existing = loadState(root).jobs?.find((j) => j.id === jobId);
  if (!existing) throw error;
  const keepExplicitError = error?.reason === 'incomplete_teardown';
  const reason =
    !keepExplicitError && existing.cancel_requested_at
      ? 'canceled'
      : error.reason || 'target_error';
  const status = keepExplicitError ? 'error' : classifyFailedStatus(existing, reason);
  releaseWorkerCwd();
  const job = finishJob(
    jobId,
    (completed) => {
      const report = {
        ...diagnosticPacket(completed),
        result_exists: true,
        reason: completed.reason,
        last_snapshot: readObservation(completed),
      };
      const heading = completed.status === 'attention' ? 'Job needs attention' : 'Job failed';
      const detail = completed.reason === 'canceled' ? 'Execution canceled.' : error.message;
      return `${heading}:\n${detail}\n\n${JSON.stringify(report, null, 2)}\n`;
    },
    (current) => {
      const canceled = !keepExplicitError && current.cancel_requested_at;
      const effectiveReason = canceled ? 'canceled' : reason;
      return {
        ...(canceled ? { status: 'canceled', reason: 'canceled' } : { status, reason }),
        ...(endHead ? { end_head: endHead } : {}),
        // Classify against the record being patched, not a possibly stale pre-read copy.
        failure_certainty: classifyFailureCertainty(current, effectiveReason),
        ...(!canceled &&
        /(?:\brate[ _-]?limit|too many requests|\b429\b|no (?:eligible |available )?candidates?\b)/iu.test(
          error.message || ''
        )
          ? { routing_failure: true }
          : {}),
        ...(error.native ? { native: error.native } : {}),
      };
    },
    root,
    { expectedSeq, expectedWorker }
  );
  if (!job) return null;
  process.exitCode = JOB_EXIT_CODES[job.status] ?? 1;
  return job;
}

/**
 * Everything that must happen after a job reaches its terminal state: queue the idempotent DSH
 * report reinjection, then deliver the configured lightweight callbacks. Never throws.
 */
export async function runPostFinishHooks(
  job,
  { root = null, explicitConfigPath = null, resultText = '' } = {}
) {
  if (!job?.id) return { report: null, callbacks: [] };
  let config = null;
  try {
    config = loadEffectiveConfig({ workspaceRoot: root || undefined, explicitConfigPath }).config;
  } catch {}
  let report = null;
  try {
    report = queueDshReportReinject(job, { config, root, resultText });
  } catch {}
  let callbacks = [];
  try {
    callbacks = await dispatchJobCallbacks(job, { config, root, resultText });
  } catch {}
  return { report, callbacks };
}

// 仅为已启用的投递通道监听本轮 IPC 断开，覆盖进程被强制结束的情况。
function watchWorkerDelivery(job, spec, root) {
  try {
    const explicitConfigPath = spec.explicit_config_path || '';
    const { config } = loadEffectiveConfig({ workspaceRoot: root, explicitConfigPath });
    const reinject = config.dshReportReinject && hostSupportsReinject(job.caller_host);
    if (!reinject && !config.callbacks.webhookUrl && !config.callbacks.command) return;
    const watcher = fork(
      new URL('./worker-delivery-watch.mjs', import.meta.url),
      [
        job.id,
        root,
        String(process.pid),
        String(job.workflow?.execution_seq ?? 1),
        explicitConfigPath,
        JSON.stringify({
          started_at: job.started_at,
          spec_file: job.spec_file,
          worker_started_at: job.worker_started_at,
          worker_identity: job.worker_identity,
        }),
      ],
      { cwd: os.tmpdir(), windowsHide: true, detached: true, stdio: 'ignore', execArgv: [] }
    );
    watcher.on('error', () => {});
    watcher.unref();
    watcher.channel?.unref();
    return async () => {
      if (!watcher.connected) return;
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, 150);
        const done = () => {
          clearTimeout(timer);
          resolve();
        };
        try {
          watcher.send('finished', done);
        } catch {
          done();
        }
      });
      if (watcher.connected) watcher.disconnect();
    };
  } catch {}
}

export async function waitForJobRecord(jobId, root, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  const readRecord = () => (loadState(root).jobs || []).find((j) => j.id === jobId) || null;
  let job = readRecord();
  while ((!job || job.workflow?.resume_claim_token) && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 20));
    job = readRecord();
  }
  if (!job) throw new Error(`Worker could not find job "${jobId}" in state.`);
  return job;
}

export async function publishWorkerStartup(jobId, root, prior) {
  // A worker reading its own launch record confirms the dispatcher's birth stamp by its PID.
  let nativeIdentity = null;
  if (!prior?.worker_identity) {
    try {
      const probed = nativeFlow('owner_identity', { pid: process.pid });
      if (probed?.pid === process.pid && probed?.born) nativeIdentity = probed;
    } catch {}
  }
  const identity =
    prior?.worker_identity || nativeIdentity || (await workerIdentityAsync(process.pid));
  let startup;
  updateJob(
    jobId,
    (current) => {
      if (
        current.status !== 'running' ||
        current.pid !== process.pid ||
        !sameWorker(current, prior)
      )
        return;
      startup = { worker_identity: identity, worker_started_at: new Date().toISOString() };
      return startup;
    },
    root
  );
  if (!startup) return false;
  Object.assign(prior, startup);
  process.stderr.write(`[braid] worker started ${jobId} pid=${process.pid}\n`);
  return true;
}

export function wireWorkerCancelSignal(specFile, onAbort = null, opts = {}) {
  const ownerPid = opts.ownerPid || null;
  const ownerIdentity = opts.ownerIdentity || null;
  const pollMs = opts.pollMs || 100;
  const isPidAlive = opts.isPidAlive || pidAlive;
  const now = opts.now || Date.now;
  const identityRecheckMs = Number.isFinite(opts.identityRecheckMs)
    ? Math.max(0, opts.identityRecheckMs)
    : Math.max(DEFAULT_OWNER_IDENTITY_RECHECK_MS, pollMs * 10);
  const syncIdentity = opts.getProcessIdentity || null;
  const asyncIdentity =
    opts.getProcessIdentityAsync || (!syncIdentity ? workerIdentityAsync : null);
  const controller = new AbortController();
  let ownerProbe = null;
  let lastIdentityCheckAt = null;
  let probeController = null;
  let disposed = false;
  let generation = 0;
  const triggerAbort = () => {
    if (disposed || controller.signal.aborted) return;
    controller.abort();
    probeController?.abort();
    if (onAbort) onAbort();
  };
  const checkCancel = () => {
    if (controller.signal.aborted) return;
    if (fs.existsSync(`${specFile}.cancel`)) {
      triggerAbort();
      return;
    }
    if (!Number.isInteger(ownerPid) || ownerPid <= 1) return;
    // A dead PID is a local, zero-subprocess decision and remains synchronous for callers that
    // use checkCancel() as an immediate guard.
    if (!isPidAlive(ownerPid)) {
      triggerAbort();
      return;
    }
    if (!ownerIdentity?.born) return;
    const nowMs = now();
    if (lastIdentityCheckAt !== null && nowMs - lastIdentityCheckAt < identityRecheckMs)
      return ownerProbe;
    if (ownerProbe) return ownerProbe;
    lastIdentityCheckAt = nowMs;
    if (asyncIdentity) {
      const probeGeneration = generation;
      probeController = new AbortController();
      ownerProbe = isProcessIdentityAliveAsync(ownerPid, ownerIdentity, {
        isPidAlive,
        getProcessIdentity: asyncIdentity,
        checkIdentity: true,
        signal: probeController.signal,
      })
        .then((alive) => {
          if (probeGeneration === generation && !alive) triggerAbort();
        })
        .finally(() => {
          if (probeGeneration === generation) {
            ownerProbe = null;
            probeController = null;
          }
        });
      return ownerProbe;
    }
    if (
      !isProcessIdentityAlive(ownerPid, ownerIdentity, {
        isPidAlive,
        getProcessIdentity: syncIdentity,
        checkIdentity: true,
      })
    )
      triggerAbort();
  };
  const observeOwner = (rows) => {
    if (
      disposed ||
      controller.signal.aborted ||
      !Number.isInteger(ownerPid) ||
      !ownerIdentity?.born
    )
      return;
    const matches = (Array.isArray(rows) ? rows : []).filter((row) => row?.pid === ownerPid);
    if (matches.length !== 1) return;
    // Reuse the normal identity rules without probing again. Unknown rows leave the timer intact.
    const probe = createWorkerProbe({ getProcessIdentity: () => matches[0], kill: () => {} });
    const { state } = probe({ pid: ownerPid, worker_identity: ownerIdentity });
    if (state === 'reused') triggerAbort();
    if (state === 'matched') lastIdentityCheckAt = now();
  };
  process.on('SIGTERM', triggerAbort);
  process.on('SIGINT', triggerAbort);
  const cancelTimer = setInterval(() => {
    void checkCancel();
  }, pollMs);
  return {
    controller,
    checkCancel,
    observeOwner,
    dispose() {
      disposed = true;
      generation += 1;
      probeController?.abort();
      clearInterval(cancelTimer);
      process.removeListener('SIGTERM', triggerAbort);
      process.removeListener('SIGINT', triggerAbort);
    },
  };
}

export async function runWorkerLifecycle(
  jobId,
  { onAbort = null, run, onError = null, onFinally = null }
) {
  setWorkerMode(true);
  const root = repoRoot();
  const job = await waitForJobRecord(jobId, root);
  if (job.pid !== process.pid || job.status !== 'running') return;
  const spec = JSON.parse(fs.readFileSync(job.spec_file, 'utf8'));
  const explicit = spec.explicit_config_path || process.env.BRAID_CONFIG;
  if (explicit) spec.explicit_config_path = path.resolve(explicit);
  let finishWatch;
  const cancelGuard = wireWorkerCancelSignal(
    job.spec_file,
    onAbort ? () => onAbort({ job, spec, root }) : null,
    { ownerPid: spec.owner_pid || null, ownerIdentity: spec.owner_identity || null }
  );
  try {
    // Honor an early cancel before the blocking startup probe (Windows CIM query), otherwise
    // the 10s cancel grace window can expire before the worker ever notices it was canceled.
    await cancelGuard.checkCancel();
    if (cancelGuard.controller.signal.aborted) {
      throw Object.assign(new Error('Execution canceled.'), { reason: 'canceled' });
    }
    if (!(await publishWorkerStartup(jobId, root, job))) return;
    finishWatch = watchWorkerDelivery(job, spec, root);
    await run({
      job,
      spec,
      root,
      signal: cancelGuard.controller.signal,
      observeOwner: cancelGuard.observeOwner,
    });
  } catch (error) {
    if (onError) await onError({ error, job, spec, root });
    const endHead = spec?.cwd ? gitHeadSha(spec.cwd) : null;
    const expectedSeq = job.target === 'flow' ? (job.workflow?.execution_seq ?? 1) : null;
    const failedJob = recordWorkerFailure(jobId, error, root, endHead, expectedSeq, job);
    if (!failedJob) return;
    await runPostFinishHooks(failedJob, {
      root,
      explicitConfigPath: spec?.explicit_config_path || null,
      resultText: error?.message || '',
    });
  } finally {
    try {
      await finishWatch?.();
      if (onFinally) await onFinally({ job, spec, root });
    } finally {
      cancelGuard.dispose();
      releaseWorkerCwd();
    }
  }
}
