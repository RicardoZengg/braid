import { die, JOB_EXIT_CODES } from './cli-args.mjs';
import { invokeNativeRuntimeOp } from './native-core.mjs';
import { writeSettledJobResponse } from './job-diagnostics.mjs';
import {
  currentExecution,
  inspectJob,
  jobMonitor,
  readFinalStatusMeta,
  loadState,
  lookupJob,
  sameWorker,
  settledInState,
} from './job-store.mjs';
import { bytes, excerpt } from './observation.mjs';
import { boundPendingDecision, findWaitEarlyExit } from './pending-decision.mjs';
import { readTextRetry } from './state-lock.mjs';
import {
  createWaitProbe,
  DEFAULT_WAIT_IDENTITY_RECHECK_MS,
  jobWatchPaths,
  readWaitSnapshot,
  watchWait,
} from './watch-wait.mjs';

const BATCH_SUMMARY_MAX_BYTES = 8192;

const BATCH_EXIT_SEVERITY = {
  0: 0, // done
  5: 1, // attention
  4: 2, // canceled
  3: 3, // error / crashed
  1: 4, // unknown error
};

export function collectUniqueWaitIds(opts) {
  const raw = [];
  if (opts.id) raw.push(opts.id);
  if (Array.isArray(opts._)) raw.push(...opts._);
  const native = invokeNativeRuntimeOp('wait_ids_and_exit', {
    ids: raw.map((token) => String(token || '')),
  });
  if (native) return native.ids;
  const seen = new Set();
  const ids = [];
  for (const token of raw) {
    const id = String(token || '').trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
  }
  return ids;
}

export function computeBatchExitCode(statuses) {
  const native = invokeNativeRuntimeOp('wait_ids_and_exit', {
    statuses: Array.from(statuses, String),
  });
  if (native) return native.exitCode;
  let worstCode = 0;
  let worstSeverity = -1;
  for (const status of statuses) {
    const code = JOB_EXIT_CODES[status] ?? 1;
    const severity = BATCH_EXIT_SEVERITY[code] ?? 4;
    if (severity > worstSeverity) {
      worstSeverity = severity;
      worstCode = code;
    }
  }
  return worstCode;
}

function readJsonSafe(filePath) {
  if (!filePath) return null;
  try {
    return JSON.parse(readTextRetry(filePath));
  } catch {
    return null;
  }
}

function computeElapsedSeconds(startedAt, endMs) {
  const startMs = Date.parse(startedAt || '');
  return Number.isFinite(startMs) ? Math.max(0, Math.round((endMs - startMs) / 1000)) : 0;
}

function summarizeBatchJob(job, status) {
  const base = {
    ...jobMonitor(job),
    job_id: job.id,
    target: job.target,
    readonly: Boolean(job.readonly),
    status,
    started_at: job.started_at || null,
  };
  if (status === 'running') {
    const progress = currentExecution(job, readJsonSafe(job.progress_file));
    return {
      ...base,
      elapsed_seconds: computeElapsedSeconds(job.started_at, Date.now()),
      phase: progress?.phase || null,
      last_event_at: progress?.last_event_at || null,
      last_progress_at: progress?.last_progress_at || null,
    };
  }
  const final = readFinalStatusMeta(job);
  const finishedAt = job.finished_at || final?.finished_at || null;
  const endMs = Date.parse(finishedAt || '') || Date.now();
  return {
    ...base,
    finished_at: finishedAt,
    elapsed_seconds: computeElapsedSeconds(job.started_at, endMs),
  };
}

function trimIdListForBudget(out, key) {
  while (bytes(out) + 1 > BATCH_SUMMARY_MAX_BYTES && out[key].length > 0) {
    out[key].pop();
    out.truncated = true;
  }
}

export function boundBatchRunningSummary(summary) {
  const out = structuredClone(summary);
  if (bytes(out) + 1 <= BATCH_SUMMARY_MAX_BYTES) return out;

  out.truncated = true;
  // Decisions are the most verbose section; a bounded list is kept only while it fits outright.
  delete out.pending_decisions;
  if (Array.isArray(out.jobs)) {
    out.jobs = out.jobs.map((j) => ({
      job_id: excerpt(j.job_id || '', 128).text,
      target: excerpt(j.target || '', 32).text,
      status: j.status,
    }));
  }
  if (bytes(out) + 1 <= BATCH_SUMMARY_MAX_BYTES) return out;

  delete out.hint;
  if (Array.isArray(out.jobs)) {
    let omitted = 0;
    while (bytes(out) + 1 > BATCH_SUMMARY_MAX_BYTES && out.jobs.length > 0) {
      out.jobs.pop();
      omitted += 1;
      out.jobs_omitted = omitted;
    }
  }
  if (bytes(out) + 1 <= BATCH_SUMMARY_MAX_BYTES) return out;

  out.completed_count = out.completed_ids.length;
  out.pending_count = out.pending_ids.length;
  trimIdListForBudget(out, 'completed_ids');
  trimIdListForBudget(out, 'pending_ids');
  if (bytes(out) + 1 <= BATCH_SUMMARY_MAX_BYTES) return out;

  return {
    status: out.status,
    completed_ids: [],
    pending_ids: [],
    completed_count: out.completed_count,
    pending_count: out.pending_count,
    truncated: true,
  };
}

export function buildBatchRunningSummary(entries) {
  const completedIds = [];
  const pendingIds = [];
  const jobs = [];
  for (const { job, status } of entries) {
    if (status === 'running') pendingIds.push(job.id);
    else completedIds.push(job.id);
    jobs.push(summarizeBatchJob(job, status));
  }
  return boundBatchRunningSummary({
    status: 'running',
    observed_at: new Date().toISOString(),
    completed_ids: completedIds,
    pending_ids: pendingIds,
    jobs,
    hint:
      `Still waiting on ${pendingIds.length}/${entries.length} job(s). ` +
      'Re-run `braid wait` with the same IDs (or `braid observe <id>` for details).',
  });
}

/**
 * A batch is blocked as soon as one member needs a human (`attention` / staged approval), and
 * `--fail-fast` widens that to any hard failure. Otherwise the caller waits for allSettled.
 */
export function findEarlyExitTrigger(entries, failFast = false, stallMs) {
  if (!entries.some((e) => e.status === 'running')) return null;
  const waiting = entries.filter((e) => e.job?.workflow?.phase === 'waiting_approval');
  const attention = entries.filter((e) => e.status === 'attention');
  if (waiting.length || attention.length) {
    const triggerIds = [...new Set([...waiting, ...attention].map((e) => e.job.id))];
    return {
      reason: waiting.length ? 'waiting_approval' : 'attention',
      exitCode: 5,
      triggerIds,
    };
  }
  if (failFast === true) {
    const failed = entries.filter((e) => e.status === 'error' || e.status === 'crashed');
    if (!failed.length) return null;
    return { reason: 'fail_fast', exitCode: 3, triggerIds: failed.map((e) => e.job.id) };
  }
  // A still-running member can raise a parent decision, a loop notice or a sustained stall; the
  // caller attaches the progress `snapshot`, so nothing here touches the filesystem.
  const blocked = entries
    .filter((e) => e.status === 'running' && e.snapshot)
    .map((e) => ({ entry: e, hit: findWaitEarlyExit(e.job, e.snapshot, { stallMs }) }))
    .filter((x) => x.hit);
  if (!blocked.length) return null;
  return {
    reason: blocked[0].hit.reason,
    exitCode: 5,
    triggerIds: blocked.map((x) => x.entry.job.id),
    decisions: blocked
      .filter((x) => x.hit.decision)
      .slice(0, 3)
      .map((x) => ({
        job_id: x.entry.job.id,
        ...boundPendingDecision(x.hit.decision, { summaryBytes: 300, optionBytes: 160 }),
      })),
  };
}

export function buildBatchEarlyExitSummary(entries, earlyExit) {
  const completedIds = [];
  const pendingIds = [];
  const jobs = [];
  for (const { job, status } of entries) {
    if (status === 'running') pendingIds.push(job.id);
    else completedIds.push(job.id);
    jobs.push(summarizeBatchJob(job, status));
  }
  return boundBatchRunningSummary({
    status: earlyExit.reason === 'fail_fast' ? 'error' : 'attention',
    observed_at: new Date().toISOString(),
    early_exit: true,
    early_exit_reason: earlyExit.reason,
    trigger_job_ids: earlyExit.triggerIds,
    ...(earlyExit.decisions?.length ? { pending_decisions: earlyExit.decisions } : {}),
    completed_ids: completedIds,
    pending_ids: pendingIds,
    jobs,
    hint: buildEarlyExitHint(earlyExit, pendingIds),
  });
}

/** Re-running with the trigger IDs would exit again immediately: only the pending IDs can wait. */
function buildEarlyExitHint(earlyExit, pendingIds) {
  const trigger = earlyExit.triggerIds.join(', ');
  const running =
    `Early exit on ${earlyExit.reason} (${trigger}); ` +
    `${pendingIds.length} job(s) still running.`;
  const waitOnly = pendingIds.length
    ? `\`braid wait ${pendingIds.join(' ')}\` to wait only on remaining running jobs.`
    : '';
  if (earlyExit.reason === 'fail_fast') {
    return waitOnly ? `${running} Inspect failed job(s), or run ${waitOnly}` : running;
  }
  return waitOnly
    ? `${running} Handle the trigger job(s) first, or run ${waitOnly}`
    : `${running} Handle the trigger job(s) first.`;
}

function readBatchEntries(ids, rootsById, defaultRoot, probe, missingMessage, previous, options) {
  const roots = new Set(rootsById.values());
  const root = roots.size ? roots.values().next().value : defaultRoot;
  const snapshot = roots.size <= 1 && readWaitSnapshot(root, { ids, ...options });
  const stateByRoot = new Map();
  if (snapshot && snapshot.jobs.length === ids.length) {
    stateByRoot.set(root, snapshot.jobs);
    for (const id of ids) rootsById.set(id, root);
  }
  const jobsForRoot = (targetRoot) => {
    if (!stateByRoot.has(targetRoot)) stateByRoot.set(targetRoot, loadState(targetRoot).jobs || []);
    return stateByRoot.get(targetRoot);
  };
  return ids.map((id, index) => {
    const knownRoot = rootsById.get(id);
    let job = knownRoot ? jobsForRoot(knownRoot).find((j) => j.id === id) || null : null;
    if (!job && !knownRoot) {
      const found = lookupJob(id, defaultRoot);
      if (found) {
        rootsById.set(id, found.root);
        job = found.job;
      }
    }
    if (!job) die(missingMessage(id));
    // 输出前重读状态，只沿用本次唤醒中同一执行的身份核验。
    const prior = previous?.[index];
    const cached = prior?.workerCheck && sameWorker(job, prior.job);
    const view = inspectJob(job, cached ? () => prior.workerCheck : probe);
    if (settledInState(job, view)) Object.assign(job, view);
    return { id, job, status: job.status, workerCheck: view.worker_check };
  });
}

function writeSettledBatchDeliverables(entries) {
  let prevEndedWithNewline = true;
  for (let i = 0; i < entries.length; i++) {
    if (i > 0) {
      process.stdout.write(prevEndedWithNewline ? '\n---\n\n' : '\n\n---\n\n');
    }
    const { job, status } = entries[i];
    prevEndedWithNewline = writeSettledJobResponse(job, status);
  }
  process.exitCode = computeBatchExitCode(entries.map((e) => e.status));
}

export async function waitForBatchJobs(
  ids,
  {
    root,
    budget,
    pollMs = 200,
    failFast = false,
    stallMs,
    identityRecheckMs = DEFAULT_WAIT_IDENTITY_RECHECK_MS,
  }
) {
  const rootsById = new Map();
  const workerProbe = createWaitProbe({ identityRecheckMs });
  const options = { failFast, stallMs: stallMs ?? null };
  const readInitial = () =>
    readBatchEntries(
      ids,
      rootsById,
      root,
      workerProbe,
      (id) => `no job "${id}" in this repository`,
      null,
      options
    );
  const readActive = (previous) =>
    readBatchEntries(
      ids,
      rootsById,
      root,
      workerProbe,
      (id) => `job record "${id}" disappeared from state.json`,
      previous,
      options
    );

  let entries = readInitial();
  const paths = entries.flatMap((entry) => jobWatchPaths(entry.job));
  const deadline = Date.now() + budget;
  // Only a running job can raise a decision/notice, and its progress file is what carries it.
  const probe = (list) =>
    list.map((entry) =>
      entry.status === 'running'
        ? { ...entry, snapshot: currentExecution(entry.job, readJsonSafe(entry.job.progress_file)) }
        : entry
    );
  if (entries.some((e) => e.status === 'running') && Date.now() < deadline) {
    await watchWait({
      paths,
      watchFile: 'state.json',
      deadline,
      fallbackMs: pollMs,
      repeat: true,
      check: () => {
        entries = readActive();
        return (
          !entries.some((e) => e.status === 'running') ||
          Boolean(findEarlyExitTrigger(probe(entries), failFast, stallMs))
        );
      },
    });
  }

  entries = readActive(entries);
  if (entries.some((e) => e.status === 'running')) {
    const earlyExit = findEarlyExitTrigger(probe(entries), failFast, stallMs);
    if (earlyExit) {
      process.stdout.write(JSON.stringify(buildBatchEarlyExitSummary(entries, earlyExit)) + '\n');
      process.exitCode = earlyExit.exitCode;
      return;
    }
    process.stdout.write(JSON.stringify(buildBatchRunningSummary(entries)) + '\n');
    process.exitCode = 2;
    return;
  }
  writeSettledBatchDeliverables(entries);
}
