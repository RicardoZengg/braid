import {
  DEFAULT_CANCEL_GRACE_MS,
  DEFAULT_WAIT_TIMEOUT,
  die,
  durationToMs,
  isUnlimitedTimeout,
  JOB_EXIT_CODES,
  parseOptionalStallTimeout,
} from '../cli-args.mjs';
import { fileExistsRetry, readTextRetry } from '../state-lock.mjs';
import {
  findJob,
  liveJobStatus,
  loadState,
  lookupJob,
  pidAlive,
  refreshJobs,
  repoRoot,
  resolveJob,
} from '../job-store.mjs';
import {
  cancelFlowDescendants,
  cancelJobTree,
  cancelTrajectoryJobTree,
  collectTransitiveDescendants,
  hasRunningDescendants,
  listRunningDescendants,
  requestSafeJobCancellation,
  settleFlowDescendants,
  terminateVerifiedWorker,
} from './cancel-tree.mjs';

export {
  cancelFlowDescendants,
  cancelJobTree,
  cancelTrajectoryJobTree,
  collectTransitiveDescendants,
  hasRunningDescendants,
  requestSafeJobCancellation,
  settleFlowDescendants,
  terminateVerifiedWorker,
};

const SIGNAL_CANCEL_GRACE_MS = DEFAULT_CANCEL_GRACE_MS + 5_000;

function attachSignalCancel(jobId, getRoot) {
  const state = { triggered: false, signaledWorker: false, deadline: null };
  const controller = new AbortController();
  const onSignal = () => {
    if (state.triggered) {
      process.exit(JOB_EXIT_CODES.canceled);
    }
    state.triggered = true;
    controller.abort();
    try {
      const res = cancelJobTree(jobId, getRoot());
      if (res.ok && res.changed && res.job?.worker_started_at) {
        state.signaledWorker = true;
      }
    } catch {}
    state.deadline = Date.now() + SIGNAL_CANCEL_GRACE_MS;
  };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);
  return {
    state,
    signal: controller.signal,
    detach() {
      process.removeListener('SIGINT', onSignal);
      process.removeListener('SIGTERM', onSignal);
    },
  };
}

// A signal-triggered cancel only escalates to the worker once, and only while it is still running.
function terminateSignaledWorker(sig, job, status) {
  if (!sig?.state.triggered || sig.state.signaledWorker || status !== 'running') return;
  if (!job.worker_started_at) return;
  terminateVerifiedWorker(job);
  sig.state.signaledWorker = true;
}

const APPROVAL_SETTLE_GRACE_MS = 5000;

/**
 * A staged flow flips `workflow.phase` to `waiting_approval` while its worker is still writing the
 * pause report. Poll briefly for that report so `wait` returns the attention deliverable (exit 5)
 * instead of a mid-turn snapshot (exit 2) — and never blocks for the full timeout.
 */
async function awaitApprovalSettlement(refresh, graceMs = APPROVAL_SETTLE_GRACE_MS) {
  const deadline = Date.now() + graceMs;
  while (Date.now() < deadline) {
    if (refresh() !== 'running') return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

function readProgressSnapshot(job) {
  if (!job?.progress_file) return null;
  try {
    return JSON.parse(readTextRetry(job.progress_file));
  } catch {
    return null;
  }
}

async function awaitJobSettlement({
  targetId,
  findTarget,
  sig,
  deadline,
  pollMs,
  job,
  status,
  ownsWorker = false,
  stallMs,
}) {
  const { jobWatchPaths, watchWait } = await import('../watch-wait.mjs');
  const { findWaitEarlyExit } = await import('../pending-decision.mjs');
  const pausedForApproval = () => job?.workflow?.phase === 'waiting_approval';
  let earlyExit = null;
  let lastAdvisoryAnchor = null;
  // At most one calm advisory per silence anchor: an early exit here would close the Windows Job
  // Object and kill the still-working target, so we just keep waiting.
  const maybeLogAdvisory = (snapshot, signal) => {
    if (!signal) return;
    if (signal.kind !== 'slow_thinking' && signal.kind !== 'waiting_tool') return;
    if (signal.severity === 'hard') return;
    const anchorTs =
      snapshot?.last_progress_at || job?.execution_started_at || job?.started_at || '';
    const anchorKey = `${anchorTs}:${signal.kind}`;
    if (anchorKey === lastAdvisoryAnchor) return;
    lastAdvisoryAnchor = anchorKey;
    process.stderr.write(
      `[braid] ${signal.kind}: no effective progress for ${signal.silence_seconds}s ` +
        '(continuing wait to keep Windows worker alive)\n'
    );
  };
  while (status === 'running') {
    const limit = sig?.state.deadline ?? deadline;
    if (limit - Date.now() <= 0) break;
    await watchWait({
      paths: jobWatchPaths(job),
      deadline: limit,
      signal: sig?.signal,
      fallbackMs: pollMs,
      check: () => {
        job = findTarget(targetId);
        if (!job) die('job record disappeared from state.json');
        status = liveJobStatus(job);
        // A staged approval settles by itself into `attention`, whose deliverable already names
        // the approval command: early-exiting here would replace it with a thinner snapshot.
        if (status !== 'running' || pausedForApproval()) return true;
        // Progress files live under `jobs/`, which the trajectory watcher never sees, so this
        // rides the poll heartbeat instead of a filesystem event.
        const snapshot = readProgressSnapshot(job);
        earlyExit = findWaitEarlyExit(job, snapshot, { ownsWorker, stallMs });
        if (!earlyExit && ownsWorker) maybeLogAdvisory(snapshot, snapshot?.stall_signal);
        return Boolean(earlyExit);
      },
    });
    terminateSignaledWorker(sig, job, status);
    if (earlyExit) break;
    if (status !== 'running' || !pausedForApproval()) continue;
    await awaitApprovalSettlement(() => {
      job = findTarget(targetId);
      status = liveJobStatus(job);
      return status;
    });
    break;
  }
  return { job, status, earlyExit };
}

function waitEarlyExitHint(earlyExit) {
  if (earlyExit.decision?.resume) {
    return (
      `Early exit: decide the pending ${earlyExit.decision.kind}, ` +
      `then resume with \`${earlyExit.decision.resume}\`.`
    );
  }
  return (
    `Early exit: inspect with \`braid observe <job_id>\`, ` +
    'then `braid continue --id <job_id> --prompt "..."` or `braid cancel <job_id>`.'
  );
}

async function writeWaitEarlyExit(job, earlyExit) {
  const [{ readObservation }, { boundSnapshot }] = await Promise.all([
    import('../job-diagnostics.mjs'),
    import('../observation.mjs'),
  ]);
  const body = boundSnapshot({
    ...readObservation(job),
    early_exit: true,
    early_exit_reason: earlyExit.reason,
    ...(earlyExit.decision ? { pending_decision: earlyExit.decision } : {}),
    ...(earlyExit.stall_signal ? { stall_signal: earlyExit.stall_signal } : {}),
    hint: waitEarlyExitHint(earlyExit),
  });
  process.stdout.write(JSON.stringify(body) + '\n');
  process.exitCode = earlyExit.exitCode;
}

export async function waitForSingleJob(
  initialId,
  { root = repoRoot(), budget, cancelOnSignal = false, stallMs } = {}
) {
  let jobRoot = root;
  const findTarget = (lookupId) => {
    const found = lookupJob(lookupId, jobRoot);
    if (found) jobRoot = found.root;
    return found?.job || null;
  };
  const initial = findTarget(initialId);
  if (!initial) {
    die(
      initialId
        ? `no job "${initialId}" in this repository`
        : 'no braid jobs recorded in this repository'
    );
  }
  const targetId = initial.id;
  const ownsWorker = Boolean(cancelOnSignal && process.platform === 'win32');

  const sig = cancelOnSignal ? attachSignalCancel(targetId, () => jobRoot) : null;
  try {
    const effectiveBudget =
      budget === Infinity || (Number.isFinite(budget) && budget >= 0)
        ? budget
        : durationToMs(DEFAULT_WAIT_TIMEOUT);
    const { job, earlyExit } = await awaitJobSettlement({
      targetId,
      findTarget,
      sig,
      deadline: Date.now() + effectiveBudget,
      pollMs: 200,
      job: initial,
      status: liveJobStatus(initial),
      ownsWorker,
      stallMs,
    });
    if (earlyExit && liveJobStatus(job) === 'running') {
      await writeWaitEarlyExit(job, earlyExit);
      return;
    }
    const { renderJobResponse } = await import('../job-diagnostics.mjs');
    return renderJobResponse(job, { root: jobRoot });
  } finally {
    sig?.detach();
  }
}

export async function cmdWait(opts) {
  const { collectUniqueWaitIds, waitForBatchJobs } = await import('../batch-wait.mjs');
  const ids = collectUniqueWaitIds(opts);
  const timeout = opts.timeout || DEFAULT_WAIT_TIMEOUT;
  // `wait` is a bounded collection window: `none` belongs to `send --timeout`, not here.
  if (isUnlimitedTimeout(timeout)) {
    die(`invalid --timeout "${timeout}" (expected a finite duration, e.g. 100s or 20m)`);
  }
  const budget = durationToMs(timeout);
  if (!Number.isFinite(budget) || budget < 0)
    die(`invalid --timeout "${timeout}" (examples: 100s, 20m)`);
  let stallMs;
  if (opts.stallTimeout !== undefined) {
    let value;
    try {
      value = parseOptionalStallTimeout(opts.stallTimeout);
    } catch (err) {
      die(`invalid --stall-timeout "${opts.stallTimeout}" (${err.message})`);
    }
    stallMs = value === null ? undefined : value === 'none' ? 0 : durationToMs(value);
  }

  const jobRoot = repoRoot();
  const failFast = Boolean(opts.failFast);
  if (ids.length > 1) {
    return waitForBatchJobs(ids, { root: jobRoot, budget, failFast, stallMs });
  }
  // A single job already hands back on its first terminal state; failFast only widens batch waits.
  return waitForSingleJob(ids[0] || null, { root: jobRoot, budget, stallMs });
}

export async function cmdObserve(opts) {
  const id = opts._[0] || opts.id || null;
  const { job, root } = resolveJob(id);
  const { renderJobResponse } = await import('../job-diagnostics.mjs');
  renderJobResponse(job, { observeOnly: true, root });
}

export async function cmdCallback(opts) {
  const [action, id, kind] = opts._;
  if (action !== 'retry' || opts._.length !== 3 || !['webhook', 'command'].includes(kind)) {
    die('Usage: braid callback retry <job-id> <webhook|command> [--config <path>]');
  }
  const { job, root } = resolveJob(id);
  const previous = job.callback_receipts?.find((item) => item.kind === kind);
  if (!previous) die('No delivery record for the selected channel.');
  if (previous.status === 'unknown' || previous.outcome_unknown) {
    die('Delivery outcome unknown. Verify with the receiver before taking further action.');
  }
  const [{ loadEffectiveConfig }, { dispatchJobCallbacks }] = await Promise.all([
    import('../config.mjs'),
    import('../job-callbacks.mjs'),
  ]);
  const { config } = loadEffectiveConfig({ workspaceRoot: root, explicitConfigPath: opts.config });
  const [receipt] = await dispatchJobCallbacks(job, {
    config,
    root,
    retryKind: kind,
    resultText: job.callback_summary,
  });
  if (!receipt) die('Only a failed channel configured for the current execution can be retried.');
  process.stdout.write(JSON.stringify(receipt) + '\n');
  if (receipt.status !== 'delivered') process.exitCode = 1;
}

export async function cmdResult(opts) {
  const root = repoRoot();
  const id = opts._[0] || opts.id || null;
  let jobRoot = root;
  let job = null;
  if (id) {
    const found = lookupJob(id, root);
    if (found) {
      job = { ...found.job, status: liveJobStatus(found.job) };
      jobRoot = found.root;
    }
  } else {
    const state = loadState(root);
    refreshJobs(state);
    job = [...(state.jobs || [])].reverse().find((j) => j.status !== 'running') || null;
  }
  if (!job)
    die(id ? `no job "${id}" in this repository` : 'no finished braid jobs in this repository');
  if (job.status === 'running') {
    die(
      `job ${job.id} is still running — collect with \`braid wait ${job.id}\` ` +
        `or peek with \`braid observe ${job.id}\``
    );
  }
  if (opts.markdown) {
    const { buildRedactedMarkdownExport } = await import('../export-markdown.mjs');
    const exported = buildRedactedMarkdownExport(jobRoot, job.id);
    if (!exported.ok) die(exported.error || `failed to export markdown for ${job.id}`);
    if (opts.json) process.stdout.write(JSON.stringify(exported, null, 2) + '\n');
    else process.stdout.write(exported.markdown);
    process.exitCode = job.status === 'attention' ? 5 : 0;
    return;
  }
  if (!fileExistsRetry(job.result_file)) {
    die(`job ${job.id} (${job.status}) has no stored result. Log: ${job.log_file}`);
  }
  const { renderJobResponse } = await import('../job-diagnostics.mjs');
  renderJobResponse(job, { root: jobRoot, redact: Boolean(opts.redact) });
  process.exitCode = job.status === 'attention' ? 5 : 0;
}

export function cmdStatus(opts) {
  const root = repoRoot();
  const id = opts._[0] || opts.id || null;

  if (id) {
    const found = lookupJob(id, root);
    if (!found) die(`no job "${id}" in this repository`);
    const job = { ...found.job, status: liveJobStatus(found.job) };
    process.stdout.write(JSON.stringify(job, null, 2) + '\n');
    process.exitCode = JOB_EXIT_CODES[job.status] ?? 1;
    return;
  }

  const state = loadState(root);
  refreshJobs(state);
  const jobs = state.jobs || [];

  if (!jobs.length) {
    process.stdout.write('No braid jobs recorded in this repository.\n');
    return;
  }
  process.stdout.write('id | target | access | status | started | finished\n');
  for (const j of jobs.slice(-20)) {
    const access = j.readonly ? 'readonly' : 'writable';
    const finished = j.finished_at || '-';
    process.stdout.write(
      `${j.id} | ${j.target} | ${access} | ${j.status} | ${j.started_at} | ${finished}\n`
    );
  }
}

async function waitForCancelTreeSettlement(id, targetRoot, rootChanged) {
  const deadline = Date.now() + 10000;
  let lastDescError = null;
  while (Date.now() < deadline) {
    const descRes = cancelFlowDescendants(id, targetRoot);
    if (descRes.failed.length > 0) {
      lastDescError = descRes.failed.map((e) => `${e.id}: ${e.error}`).join('; ');
    }
    const current = findJob(id, targetRoot);
    const status = liveJobStatus(current);
    const rootSettled = rootChanged
      ? status === 'canceled' && !pidAlive(current.pid)
      : status !== 'running';
    if (rootSettled && !hasRunningDescendants(id, targetRoot)) return { ok: true };
    if (rootChanged && status !== 'running' && status !== 'canceled') {
      die(
        `Cancellation requested, but job transitioned to ${status}; ` +
          `inspect \`braid observe ${id}\`.`
      );
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  const { running } = listRunningDescendants(id, targetRoot);
  const remaining = running.map(({ job }) => job.id);
  if (lastDescError) die(`Failed to cancel descendant job(s): ${lastDescError}`);
  if (remaining.length > 0) {
    die(
      `Cancellation requested, but descendant job(s) still running: ${remaining.join(', ')}; ` +
        `inspect \`braid observe ${id}\`.`
    );
  }
  die(
    'Cancellation requested, but worker has not published a terminal report yet; ' +
      `inspect \`braid observe ${id}\`.`
  );
}

export async function cmdCancel(opts) {
  const id = opts._[0] || opts.id;
  if (!id) die('`cancel` requires a job id (see `braid status`)');
  const found = lookupJob(id, repoRoot());
  if (!found) die(`no job "${id}" in this repository`);
  const targetRoot = found.root;
  const res = cancelJobTree(id, targetRoot);
  if (!res.ok) die(res.error);

  const hasDesc = res.descendants.length > 0 || hasRunningDescendants(id, targetRoot);
  if (!res.changed && !hasDesc) {
    process.stdout.write(`Job ${id} is not running (status: ${res.status}).\n`);
    return;
  }
  await waitForCancelTreeSettlement(id, targetRoot, res.changed);
  const note = res.changed
    ? `Canceled job ${id} (pid ${res.job.pid}).`
    : `Canceled running descendants of job ${id} (job status: ${res.status}).`;
  process.stdout.write(`${note}\n`);
}
