import fs from 'node:fs';
import {
  boundSnapshot,
  progressHealth,
  queryInspectedJob,
  redactActivity,
  redactActivities,
} from './observation.mjs';
import { computeContextWatermark } from './context-window.mjs';
import { getDriver } from './drivers/index.mjs';
import {
  durationToMs,
  isUnlimitedTimeout,
  JOB_EXIT_CODES,
  MAX_BACKGROUND_MS,
  MAX_BACKGROUND_TIMEOUT,
} from './cli-args.mjs';
import {
  findJob,
  inspectJob,
  currentExecution,
  hasCurrentResult,
  jobMonitor,
  readFinalStatusMeta,
  sameWorker,
  repoRoot,
  resolveJob,
} from './job-store.mjs';
import { redactSensitiveText } from './guardrails.mjs';
import { derivePendingDecision, parseDecisionBlock } from './pending-decision.mjs';
import { readTextRetry } from './state-lock.mjs';

export const CRASH_SANDBOX_HINT =
  'The worker pid is not visible from this process. If the job was started from an ' +
  'unsandboxed/MCP context, rerun wait/status/result from the same context before ' +
  'treating it as crashed.';

export function isTimeoutReason(reason) {
  return reason === 'response_timeout' || reason === 'hard_timeout';
}

/**
 * How sure we are that a failed job left the workspace untouched.
 * `definite` = provably no edits (never spawned, or a read-only job); `unknown` = it may have.
 */
export function classifyFailureCertainty(job, reason) {
  if (reason === 'launch_error') return 'definite';
  if (job?.readonly) return 'definite';
  const targetStarted = Boolean(job?.target_pid) || Boolean(job?.execution_started_at);
  const touchedFiles = Array.isArray(job?.workspace_delta) && job.workspace_delta.length > 0;
  if (!targetStarted && !touchedFiles) return 'definite';
  return 'unknown';
}

export function readTail(file, limit = 8192) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const size = fs.fstatSync(fd).size;
    const buffer = Buffer.alloc(Math.min(size, limit));
    fs.readSync(fd, buffer, 0, buffer.length, Math.max(0, size - buffer.length));
    return buffer.toString('utf8');
  } catch {
    return '';
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

const NATIVE_TIMEOUT_NOTE =
  'The target reported its own timeout, not a Braid wall-clock deadline; inspect the driver ' +
  'output, the log and the network before adding time.';

function timeoutSuffix(suggested) {
  return suggested ? ` --timeout ${suggested}` : '';
}

/** Only a finite Braid wall clock can be doubled; `none` and native timeouts have no ceiling. */
function computeSuggestedTimeout(job) {
  if (job.reason === 'response_timeout' || isUnlimitedTimeout(job.timeout)) {
    return { suggested: null, atCeiling: false };
  }
  const parsed = durationToMs(job.timeout);
  const previous = Number.isFinite(parsed) ? parsed : job.target === 'flow' ? MAX_BACKGROUND_MS : 0;
  if (previous <= 0) return { suggested: null, atCeiling: false };
  const next = Math.min(previous * 2, MAX_BACKGROUND_MS);
  const suggested = next % 60000 === 0 ? `${next / 60000}m` : `${Math.round(next / 1000)}s`;
  return { suggested, atCeiling: next <= previous };
}

function formatFlowRerunTarget(job) {
  const raw = String(job.flow_specifier || job.model || '<flow-name>');
  return /\s/u.test(raw) ? JSON.stringify(raw) : raw;
}

export function buildFlowRecoveryHint(job) {
  const flowTarget = formatFlowRerunTarget(job);
  if (isTimeoutReason(job.reason)) {
    const { suggested, atCeiling } = computeSuggestedTimeout(job);
    return {
      inspect: `git status --short; git diff; braid flow trace ${job.id}`,
      requires_user_confirmation: true,
      suggested_timeout: suggested,
      at_timeout_ceiling: atCeiling,
      continue: null,
      restart: null,
      rerun: `braid flow ${flowTarget}${timeoutSuffix(suggested)} --prompt "..."`,
      note: !suggested
        ? `Flow stopped on a native timeout; inspect \`braid flow trace ${job.id}\` and the log ` +
          'before rerunning.'
        : atCeiling
          ? `Flow hit the ${MAX_BACKGROUND_TIMEOUT} ceiling; inspect \`braid flow trace ` +
            `${job.id}\` and split the flow instead of extending it.`
          : `Flow timed out; inspect workspace changes and \`braid flow trace ${job.id}\` ` +
            `before rerunning with a larger timeout (suggested: ${suggested}).`,
    };
  }
  if (job.reason === 'blocked') {
    const missing = job.workflow?.gate_blocked?.reason === 'missing';
    return {
      inspect: `braid result ${job.id}; braid flow trace ${job.id}`,
      continue: missing ? `braid flow resume ${job.id}` : null,
      restart: null,
      rerun: `braid flow ${flowTarget} --prompt "..."`,
      note: missing
        ? 'Resume the flow after the missing verification evidence is recorded.'
        : 'Inspect the blocker report and resolve the blocker before rerunning the flow.',
    };
  }
  return {
    inspect: `git status --short; git diff; braid flow trace ${job.id}`,
    continue: null,
    restart: null,
    rerun: `braid flow ${flowTarget} --prompt "..."`,
  };
}

function timeoutRecoveryNote({ hasConv, suggested, atCeiling }) {
  if (!suggested) return NATIVE_TIMEOUT_NOTE;
  const base = hasConv
    ? `Ask the user whether to continue with a larger timeout (suggested: ${suggested}) ` +
      'or inspect the workspace first.'
    : 'No conversation ID is available yet. ' +
      'Inspect workspace changes and ask the user before restarting.';
  if (!atCeiling) return base;
  return (
    `${base} Already at the ${MAX_BACKGROUND_TIMEOUT} ceiling: split the task, ` +
    'or pass `--timeout none` to drop the wall clock.'
  );
}

export function timeoutRecovery(job) {
  if (job.target === 'flow') return buildFlowRecoveryHint(job);
  const { suggested, atCeiling } = computeSuggestedTimeout(job);
  const hasConv = Boolean(job.conversation_id);
  const suffix = timeoutSuffix(suggested);
  return {
    inspect: 'git status --short; git diff; git diff --cached',
    requires_user_confirmation: true,
    suggested_timeout: suggested,
    at_timeout_ceiling: atCeiling,
    continue: hasConv
      ? `braid continue --id ${job.id}${suffix} ` +
        '--prompt "Continue after inspecting partial workspace changes"'
      : null,
    restart: `braid restart ${job.id}${suffix}`,
    note: timeoutRecoveryNote({ hasConv, suggested, atCeiling }),
  };
}

function computeLogState(logBytes) {
  if (logBytes === null) return 'missing';
  return logBytes === 0 ? 'empty' : 'present';
}

function buildRecoveryHint(job) {
  if (job.target === 'flow') return buildFlowRecoveryHint(job);
  if (isTimeoutReason(job.reason)) return timeoutRecovery(job);
  return {
    inspect: 'git status --short; git diff',
    continue: job.conversation_id
      ? `braid continue --id ${job.id} ` +
        '--prompt "Continue after inspecting partial workspace changes"'
      : null,
    restart: `braid restart ${job.id}`,
  };
}

function logSize(job) {
  try {
    return fs.statSync(job.log_file).size;
  } catch {
    return null;
  }
}

export function diagnosticPacket(job, view = inspectJob(job)) {
  const logBytes = logSize(job);
  const inspected = queryInspectedJob('query.status', job, view);
  const { status } = inspected ?? view;
  return {
    ...jobMonitor(inspected ?? { ...job, ...view }),
    job_id: job.id,
    target: job.target,
    readonly: Boolean(job.readonly),
    cwd: job.cwd || process.cwd(),
    status,
    started_at: job.started_at,
    worker_started_at: job.worker_started_at || null,
    finished_at: job.finished_at || null,
    pid: job.pid,
    target_pid: job.target_pid || null,
    log_bytes: logBytes,
    log_state: computeLogState(logBytes),
    result_exists: hasCurrentResult(job),
    log_file: job.log_file,
    events_file: job.events_file || null,
    conversation_id: job.conversation_id || null,
    model: job.model || null,
    effort: job.effort || null,
    ...(status !== 'done' && status !== 'running'
      ? { failure_certainty: classifyFailureCertainty(job, job.reason) }
      : {}),
    ...(job.native ? { native: job.native } : {}),
    recovery: buildRecoveryHint(job),
  };
}

export function readObservation(job, view = inspectJob(job)) {
  let snapshot = {
    live_state: 'initializing',
    recent_activities: [],
    latest_text: null,
    last_event_at: null,
    warnings: ['No activity record is available for this job yet.'],
  };
  try {
    snapshot = currentExecution(job, JSON.parse(readTextRetry(job.progress_file))) || snapshot;
    if (snapshot.active_tool)
      snapshot.active_tool.summary = redactActivity(snapshot.active_tool.summary);
    snapshot.recent_activities = redactActivities(snapshot.recent_activities);
  } catch {}
  const observed_at = new Date().toISOString();
  const result = queryInspectedJob('query.observe', job, view, {
    observed_at,
    progress: snapshot,
    env: {
      BRAID_STALL_WARN_MS: process.env.BRAID_STALL_WARN_MS ?? null,
      BRAID_TOOL_STALL_WARN_MS: process.env.BRAID_TOOL_STALL_WARN_MS ?? null,
    },
  });
  if (result) return result;
  const pendingDecision = derivePendingDecision(job, snapshot);
  return boundSnapshot({
    ...snapshot,
    job_id: job.id,
    target: job.target,
    readonly: Boolean(job.readonly),
    status: view.status,
    ...jobMonitor({ ...job, ...view }),
    started_at: job.started_at,
    observed_at,
    elapsed_seconds: Math.max(0, Math.round((Date.now() - Date.parse(job.started_at)) / 1000)),
    ...progressHealth(job, snapshot),
    // Transport liveness (`last_event_at`) vs. effective progress (`last_progress_at`), plus the
    // bounded advisory loop notice. All three stay inside the `<= 8 KiB` contract.
    last_progress_at: snapshot.last_progress_at || null,
    stuck_notice: snapshot.stuck_notice || null,
    ...(pendingDecision ? { pending_decision: pendingDecision } : {}),
    touched_files_count: Array.isArray(snapshot.touched_files) ? snapshot.touched_files.length : 0,
    context_window: computeContextWatermark({
      target: job.target,
      model: job.model,
      usage: snapshot.usage,
    }),
    details: {
      raw_output: job.events_file || null,
      diagnostics: job.log_file,
      result: job.result_file,
    },
  });
}

function defaultFailureReason(status) {
  if (status === 'crashed') return 'worker_crashed';
  if (status === 'canceled') return 'canceled';
  return 'job_error';
}

function nonDoneSummary(status, reason, gate) {
  if (status === 'attention' && reason === 'waiting_approval')
    return 'Workflow is waiting for approval.';
  if (status === 'attention' && reason === 'blocked') {
    if (gate?.reason === 'missing') return 'Required verification evidence is missing.';
    if (gate?.reason === 'failed') return 'Required verification failed.';
    return 'Flow halted on a blocker; inspect the blocker report before rerunning.';
  }
  if (status === 'attention') {
    return 'Timeout with a resumable conversation; ask the user whether to continue.';
  }
  return `Job ${status}; inspect the retained report and diagnostics.`;
}

function attachNonDoneObservationFields(snapshot, job, final, status) {
  const reason = job.reason || final.reason || defaultFailureReason(status);
  const packet = diagnosticPacket({ ...job, ...final, reason });
  Object.assign(snapshot, {
    reason,
    summary: nonDoneSummary(status, reason, job.workflow?.gate_blocked),
    conversation_id: job.conversation_id || null,
    model: job.model || null,
    effort: job.effort || null,
    failure_certainty: classifyFailureCertainty({ ...job, ...final }, reason),
    log_state: packet.log_state,
    log_bytes: packet.log_bytes,
    details: {
      diagnostics: job.log_file,
      raw_output: job.events_file || null,
      snapshot: job.progress_file || null,
    },
    recovery: packet.recovery,
  });
  if (status === 'crashed') snapshot.liveness_note = CRASH_SANDBOX_HINT;
}

export function readTerminalObservation(job, status) {
  const meta = readFinalStatusMeta(job);
  const final = meta || {};
  const finishedAt = job.finished_at || final.finished_at || null;
  const native = final.native || job.native;
  const endMs = Date.parse(finishedAt) || Date.now();
  // A child that ended its turn on a decision never got one: surface it without changing the
  // job's real status (the orchestrator decides and continues).
  const available = hasCurrentResult(job);
  const tail = available ? readTail(job.result_file, 8192) : '';
  const observed_at = new Date().toISOString();
  const result = queryInspectedJob(
    'query.observe',
    job,
    { status },
    {
      observed_at,
      result_exists: available,
      result_tail: tail,
      ...(meta && { final: meta }),
      ...(status !== 'done' && { log_bytes: logSize(job) }),
    }
  );
  if (result) return result;
  const pendingDecision = derivePendingDecision(job, {
    pending_decision: available ? parseDecisionBlock(tail, { strict: true }) : null,
  });
  const snapshot = {
    ...jobMonitor(job),
    job_id: job.id,
    target: job.target,
    readonly: Boolean(job.readonly),
    status,
    started_at: job.started_at,
    finished_at: finishedAt,
    observed_at,
    elapsed_seconds: Math.max(0, Math.round((endMs - Date.parse(job.started_at)) / 1000)),
    result_file: job.result_file,
    result_available: available,
    ...(native ? { native } : {}),
    ...(pendingDecision ? { pending_decision: pendingDecision } : {}),
    collection: {
      command: `braid result ${job.id}`,
      instruction:
        'Collect the existing wait session if one is pending; ' +
        'otherwise use `result` for the full output.',
    },
  };
  if (status !== 'done') {
    attachNonDoneObservationFields(snapshot, job, final, status);
  }
  return boundSnapshot(snapshot);
}

function formatStoredJobDeliverable(job, status, body) {
  const accessLabel = job.readonly ? 'readonly' : 'writable';
  let resumeCmd = null;
  try {
    resumeCmd = getDriver(job.target).humanResumeCommand?.(job.conversation_id) || null;
  } catch {}
  return (
    `# Job ${job.id} (target=${job.target}, ${accessLabel}, status=${status}` +
    (job.conversation_id ? `, session=${job.conversation_id}` : '') +
    `)\n` +
    (resumeCmd ? `<!-- interactive_resume: ${resumeCmd} -->\n` : '') +
    `\n` +
    body
  );
}

function formatMissingResultDiagnostics(job, status) {
  return (
    `Job ${job.id} (${job.target}) finished with status ${status} and no stored result. ` +
    `Log: ${job.log_file}\n` +
    JSON.stringify(diagnosticPacket(job), null, 2) +
    '\n' +
    (status === 'crashed' ? `\n${CRASH_SANDBOX_HINT}\n` : '')
  );
}

/** Pure renderer shared by the CLI `result` command and the in-process MCP fast path. */
export function formatSettledJobResponse(initialJob, status, { redact = false } = {}) {
  let job = initialJob;
  if (job.status === 'running') {
    try {
      job = { ...job, ...readFinalStatusMeta(job), status };
    } catch {}
  }
  let body = null;
  if (hasCurrentResult(job)) {
    try {
      body = readTextRetry(job.result_file);
      if (redact && typeof body === 'string') body = redactSensitiveText(body);
    } catch (error) {
      if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') throw error;
    }
  }
  const trailingNewline = body === null ? true : body.endsWith('\n');
  const stdout =
    body === null
      ? formatMissingResultDiagnostics(job, status)
      : formatStoredJobDeliverable(job, status, body);
  let stderr = '';
  if (status === 'done' && job.warnings) {
    const tail = redact ? redactSensitiveText(readTail(job.log_file)) : readTail(job.log_file);
    stderr = `Job diagnostics (tail, up to 8192 bytes). Full log: ${job.log_file}\n${tail}\n`;
  }
  return { stdout, stderr, trailingNewline };
}

export function writeSettledJobResponse(initialJob, status, { redact = false } = {}) {
  const formatted = formatSettledJobResponse(initialJob, status, { redact });
  process.stdout.write(formatted.stdout);
  if (formatted.stderr) process.stderr.write(formatted.stderr);
  return formatted.trailingNewline;
}

export function readJobResponse(initial, root, workerCheck, probe) {
  let job = initial;
  let view = inspectJob(job, workerCheck ? () => workerCheck : probe);
  if (view.status === 'running') {
    const snapshot = readObservation(job, view);
    const latest = findJob(job.id, root);
    if (
      sameWorker(latest, job) &&
      latest.status === 'running' &&
      latest.cancel_requested_at === job.cancel_requested_at &&
      !readFinalStatusMeta(latest)
    )
      return { job, snapshot };
    const check = sameWorker(latest, job) && view.worker_check;
    job = latest;
    view = inspectJob(job, check ? () => check : probe);
    if (view.status === 'running') return { job, snapshot: readObservation(job, view) };
  }
  return { job: { ...job, ...view } };
}

export function renderJobResponse(
  initial,
  { observeOnly = false, root = repoRoot(), redact = false, workerCheck } = {}
) {
  const resolved = resolveJob(initial.id, root);
  const { job, snapshot } = readJobResponse(
    resolved.job,
    resolved.root,
    sameWorker(resolved.job, initial) && workerCheck
  );
  const status = job.status;
  if (snapshot) {
    process.stdout.write(JSON.stringify(snapshot) + '\n');
    process.exitCode = 2;
    return;
  }
  if (observeOnly) {
    process.stdout.write(JSON.stringify(readTerminalObservation(job, status)) + '\n');
    process.exitCode = JOB_EXIT_CODES[status] ?? 1;
    return;
  }
  writeSettledJobResponse(job, status, { redact });
  process.exitCode = JOB_EXIT_CODES[status] ?? 1;
}
