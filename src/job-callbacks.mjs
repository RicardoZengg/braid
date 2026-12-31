import os from 'node:os';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { JOB_EXIT_CODES } from './cli-args.mjs';
import { braidHomeDir } from './config.mjs';
import { isHttpUrl } from './config-patch.mjs';
import { stripDeliverableFooter } from './envelope.mjs';
import { redactSensitiveText } from './guardrails.mjs';
import { loadState, updateJob, updateState } from './job-store.mjs';
import { invokeNativeDispatchOp } from './native-core.mjs';
import {
  buildDelegationShellEnv,
  resolveShellOption,
  resolveWindowsGitBash,
} from './win-shell.mjs';

const DEFAULT_CALLBACK_EVENTS = ['done', 'error', 'attention', 'waiting_approval'];
const DEFAULT_TIMEOUT_MS = 5000;
const MIN_TIMEOUT_MS = 500;
const MAX_TIMEOUT_MS = 30_000;
const MAX_SUMMARY_CHARS = 500;
const MAX_STDERR_BYTES = 512;

/** Terminal event name for a finished job; a staged approval wait is never a plain `attention`. */
export function resolveCallbackEventName(job) {
  if (
    job?.status === 'attention' &&
    (job.reason === 'waiting_approval' || job.workflow?.phase === 'waiting_approval')
  ) {
    return 'waiting_approval';
  }
  return String(job?.status || 'error');
}

function elapsedSeconds(job) {
  const startMs = Date.parse(job?.started_at || '');
  if (!Number.isFinite(startMs)) return null;
  const finishedMs = Date.parse(job?.finished_at || '');
  const endMs = Number.isFinite(finishedMs) ? finishedMs : Date.now();
  return Math.round(Math.max(0, endMs - startMs) / 100) / 10;
}

function buildCallbackSummary(resultText) {
  const redacted = redactSensitiveText(stripDeliverableFooter(resultText, { keepWarning: true }));
  if (!redacted) return '';
  const chars = Array.from(redacted);
  return chars.length > MAX_SUMMARY_CHARS ? chars.slice(0, MAX_SUMMARY_CHARS).join('') : redacted;
}

const pickNullable = (value) => value || null;

function callbackIdentity(job) {
  return {
    event: resolveCallbackEventName(job),
    job_id: pickNullable(job?.id),
    execution_seq: job?.workflow?.execution_seq ?? 1,
    parent_job_id: pickNullable(job?.parent_job_id),
    flow_id: pickNullable(job?.flow_id),
    flow_stage: pickNullable(job?.flow_stage),
    waiting_stage: pickNullable(job?.workflow?.waiting_stage),
  };
}

function verificationResult(verification) {
  if (!verification) return null;
  const { ok, exit_code, timed_out, duration_ms, verified_at } = verification;
  return { ok, exit_code, timed_out, duration_ms, verified_at };
}

/** Concise, secret-free JSON body a webhook or local script receives for one finished job. */
export function buildCallbackPayload(job, { resultText = '' } = {}) {
  const delta = Array.isArray(job?.workspace_delta) ? job.workspace_delta : [];
  return {
    ...callbackIdentity(job),
    target: pickNullable(job?.target),
    model: pickNullable(job?.model),
    effort: pickNullable(job?.effort),
    status: pickNullable(job?.status),
    exit_code: JOB_EXIT_CODES[job?.status] ?? null,
    warnings: Boolean(job?.warnings),
    verification: verificationResult(job?.verification),
    reason: pickNullable(job?.reason),
    failure_certainty: pickNullable(job?.failure_certainty),
    started_at: pickNullable(job?.started_at),
    finished_at: pickNullable(job?.finished_at),
    elapsed_seconds: elapsedSeconds(job),
    workspace: pickNullable(job?.cwd),
    workspace_delta_count: delta.length,
    result_file: pickNullable(job?.result_file),
    summary: buildCallbackSummary(resultText),
  };
}

function clampTimeoutMs(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return DEFAULT_TIMEOUT_MS;
  return Math.min(MAX_TIMEOUT_MS, Math.max(MIN_TIMEOUT_MS, Math.round(n)));
}

function resolveCallbackTargets(cfg) {
  const events =
    Array.isArray(cfg?.events) && cfg.events.length ? cfg.events : DEFAULT_CALLBACK_EVENTS;
  const rawUrl = typeof cfg?.webhookUrl === 'string' ? cfg.webhookUrl.trim() : '';
  const command = typeof cfg?.command === 'string' ? cfg.command.trim() : '';
  return { events, webhookUrl: rawUrl && isHttpUrl(rawUrl) ? rawUrl : null, command };
}

export function callbackTargetFingerprint(kind, target, { webhookIdempotent = false } = {}) {
  const suffix = kind === 'webhook' ? `\0${webhookIdempotent ? '1' : '0'}` : '';
  return createHash('sha256')
    .update(`${String(kind || '')}\0${String(target || '')}${suffix}`, 'utf8')
    .digest('hex');
}

export function callbackRetryReason(job, config, kind, { expectedAttemptId = null } = {}) {
  const selected = String(kind || '').trim();
  if (selected !== 'webhook' && selected !== 'command') return 'invalid_kind';
  const receipt = (job?.callback_receipts || []).find((item) => item?.kind === selected);
  if (!receipt) return 'missing_receipt';
  const { events, webhookUrl, command } = resolveCallbackTargets(config?.callbacks);
  const target = selected === 'webhook' ? webhookUrl : command;
  const fingerprint =
    target &&
    callbackTargetFingerprint(selected, target, {
      webhookIdempotent: config?.callbacks?.webhookIdempotent === true,
    });
  const native = invokeNativeDispatchOp('callback_dispatch', {
    job,
    kind: selected,
    attemptId: expectedAttemptId,
    policy: { events, fingerprints: { [selected]: fingerprint } },
  });
  if (native) return native.reason;
  if (receipt.status === 'unknown' || receipt.outcome_unknown) return 'outcome_unknown';
  if (receipt.status === 'pending') return 'in_flight';
  if (receipt.status !== 'failed') return 'not_failed';
  if (!sameExecution(job, receipt)) return 'execution_changed';
  if (expectedAttemptId && receipt.attempt_id !== expectedAttemptId) return 'execution_changed';
  if (!events.includes(resolveCallbackEventName(job))) return 'config_changed';
  if (!target) return 'config_changed';
  if (!receipt.target_fingerprint || receipt.target_fingerprint !== fingerprint)
    return 'config_changed';
  return null;
}

export function retryableCallbackKinds(job, config) {
  const { events } = resolveCallbackTargets(config?.callbacks);
  if (!events.includes(resolveCallbackEventName(job))) return [];
  return (job.callback_receipts || [])
    .filter((r) => !callbackRetryReason(job, config, r?.kind))
    .map((r) => r.kind);
}

async function deliverWebhook({ url, payload, event, timeoutMs, fetchImpl, idempotencyKey }) {
  const at = new Date().toISOString();
  // AbortSignal.timeout() unrefs its timer, so Node 22 can exit while this fetch is still pending.
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(new Error('Webhook callback timed out')),
    timeoutMs
  );
  try {
    const res = await fetchImpl(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'user-agent': 'braid-callback',
        ...(idempotencyKey ? { 'idempotency-key': idempotencyKey } : {}),
      },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
    if (res?.ok) {
      return { kind: 'webhook', status: 'delivered', status_code: res.status, event, at };
    }
    const statusCode = Number.isInteger(res?.status) ? res.status : null;
    return {
      kind: 'webhook',
      status: 'failed',
      status_code: statusCode,
      error: `HTTP ${statusCode}`,
      event,
      at,
    };
  } catch (err) {
    return {
      kind: 'webhook',
      status: 'failed',
      error: boundedStderr(err?.message || 'fetch_failed'),
      outcome_unknown: true,
      event,
      at,
    };
  } finally {
    clearTimeout(timer);
  }
}

async function sendWebhook(options, idempotent, root) {
  if (!idempotent) return deliverWebhook(options);
  const { job_id, execution_seq, event } = options.payload;
  const request = {
    ...options,
    idempotencyKey: [job_id, execution_seq, event, 'webhook'].join(':'),
  };
  const first = await deliverWebhook(request);
  if (![408, 429, 500, 502, 503, 504].includes(first.status_code)) return first;
  await delay(250);
  if (root) {
    const current = loadState(root).jobs.find((job) => job.id === job_id);
    if (!sameExecution(current, options.payload)) return first;
    const receipt = current.callback_receipts?.find((item) => item.kind === 'webhook');
    if (receipt?.status !== 'pending') return first;
  }
  return { ...(await deliverWebhook(request)), attempts: 2 };
}

function boundedStderr(raw) {
  const text = redactSensitiveText(String(raw || '').trim());
  if (!text) return '';
  const buf = Buffer.from(text, 'utf8');
  const clipped = buf.length > MAX_STDERR_BYTES ? buf.subarray(0, MAX_STDERR_BYTES) : buf;
  return clipped.toString('utf8').trim();
}

const commandFailure = ({ at, event, error, exitCode = null }) => ({
  kind: 'command',
  status: 'failed',
  exit_code: exitCode,
  error: redactSensitiveText(String(error || 'command_failed')),
  event,
  at,
});

function writeCallbackStdin(child, payload) {
  try {
    child.stdin?.on('error', () => {});
    child.stdin?.write(`${JSON.stringify(payload)}\n`);
    child.stdin?.end();
  } catch {}
}

function deliverCommand({ command, payload, job, event, timeoutMs, spawnImpl }) {
  const at = new Date().toISOString();
  return new Promise((resolve) => {
    let child;
    try {
      child = spawnImpl(command, {
        shell: resolveShellOption(),
        cwd: os.tmpdir(),
        windowsHide: true,
        stdio: ['pipe', 'ignore', 'pipe'],
        // The callback env copies process.env, so reuse the cached probe instead of a re-scan.
        env: buildDelegationShellEnv(
          {
            ...process.env,
            BRAID_CALLBACK_EVENT: payload.event,
            BRAID_JOB_ID: job.id,
            BRAID_JOB_STATUS: job.status,
            BRAID_JOB_TARGET: job.target,
          },
          { bashPath: resolveWindowsGitBash() }
        ),
      });
    } catch (err) {
      resolve(commandFailure({ at, event, error: err?.message || 'spawn_failed' }));
      return;
    }
    let settled = false;
    let timedOut = false;
    let timer = null;
    let stderr = '';
    const finish = (receipt) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(receipt);
    };
    timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill('SIGKILL');
      } catch {}
      finish({ ...commandFailure({ at, event, error: 'timeout' }), outcome_unknown: true });
    }, timeoutMs);
    timer.unref?.();
    child.stderr?.on('data', (chunk) => {
      if (stderr.length < MAX_STDERR_BYTES) stderr += String(chunk);
    });
    child.on('error', (err) =>
      finish(commandFailure({ at, event, error: err?.message || 'spawn_failed' }))
    );
    child.on('close', (code, signal) => {
      if (timedOut) return;
      if (code === 0) {
        finish({ kind: 'command', status: 'delivered', exit_code: 0, event, at });
        return;
      }
      const detail = boundedStderr(stderr);
      const error = detail || (signal ? `signal ${signal}` : `exit ${code}`);
      const failed = commandFailure({
        at,
        event,
        error,
        exitCode: Number.isInteger(code) ? code : null,
      });
      // 子进程已启动运行，无论是信号中断还是非零退出都无法排除部分外部副作用。
      failed.outcome_unknown = true;
      finish(failed);
    });
    writeCallbackStdin(child, payload);
  });
}

function logCallbackFailures(receipts) {
  for (const receipt of receipts) {
    if (receipt.status === 'delivered') continue;
    process.stderr.write(`[braid] ${receipt.kind} callback failed: ${receipt.error}\n`);
  }
}

function sameExecution(job, identity) {
  if (!job || !identity) return false;
  if (job.id !== (identity.job_id ?? job.id)) return false;
  if ((job.workflow?.execution_seq ?? 1) !== (identity.execution_seq ?? 1)) return false;
  return resolveCallbackEventName(job) === (identity.event ?? resolveCallbackEventName(job));
}

// 在产生外部副作用之前占用渠道。并行补投只能有一个获准发送。
function claimCallbacks(
  root,
  job,
  kinds,
  retryKind,
  summary,
  authorize,
  targetFingerprints,
  expectedAttemptId = null
) {
  const identity = callbackIdentity(job);
  const pending = kinds.map((kind) => ({
    ...identity,
    kind,
    status: 'pending',
    at: new Date().toISOString(),
    attempts: 1,
    attempt_id: randomUUID(),
    target_fingerprint: targetFingerprints[kind] || null,
  }));
  if (!root) return retryKind ? [] : pending;
  return updateState((state) => {
    const current = state.jobs.find((item) => item.id === job.id);
    if (!current) return retryKind ? [] : pending;
    if (!sameExecution(current, identity) || (authorize && !authorize(current))) return [];
    const existing = current.callback_receipts || [];
    if (!retryKind) {
      if (existing.length) return [];
      current.callback_receipts = pending;
      current.callback_summary = summary;
      return pending;
    }
    const index = existing.findIndex(
      (item) => item.kind === retryKind && sameExecution(current, item)
    );
    const prior = existing[index];
    if (
      prior?.status !== 'failed' ||
      prior.outcome_unknown ||
      !sameExecution(current, prior) ||
      (expectedAttemptId && prior.attempt_id !== expectedAttemptId) ||
      !targetFingerprints[retryKind] ||
      prior.target_fingerprint !== targetFingerprints[retryKind]
    )
      return [];
    pending[0].attempts += prior.attempts || 1;
    existing[index] = pending[0];
    return pending;
  }, root);
}

function saveReceipt(root, receipt, expected = 'pending') {
  if (!root) return;
  try {
    updateJob(
      receipt.job_id,
      (current) => {
        if (!sameExecution(current, receipt)) return;
        const pending = current.callback_receipts?.find((item) => item.kind === receipt.kind);
        if (
          pending?.status === expected &&
          pending.attempt_id &&
          pending.attempt_id === receipt.attempt_id
        )
          Object.assign(pending, receipt);
      },
      root
    );
  } catch {}
}

// Resume the native claim with a transport outcome, not another dispatch. Only the
// idempotent webhook policy can request a second send, with the same key.
async function deliverClaim(start, { job, root, attemptId, callbacks, fetchImpl, spawnImpl }) {
  let step = start;
  let result;
  while (step.send) {
    const { payload, timeoutMs, idempotencyKey } = step.send;
    const options = { payload, event: payload.event, timeoutMs };
    result =
      callbacks.command && start.kind === 'command'
        ? await deliverCommand({ ...options, command: callbacks.command, job, spawnImpl })
        : await deliverWebhook({
            ...options,
            url: callbacks.webhookUrl,
            fetchImpl,
            idempotencyKey,
          });
    try {
      step = invokeNativeDispatchOp('callback_dispatch', { attemptId, reply: result });
      if (!step) return [];
    } catch {
      // The worker may already have resumed or been recovered. Never resend a lost ACK.
      return [];
    }
  }
  const { receipt } = step;
  if (result.error && result.error !== receipt.error) {
    receipt.error = result.error;
    saveReceipt(root, receipt, receipt.status);
  }
  logCallbackFailures([receipt]);
  return [receipt];
}

/**
 * Deliver the finished job to every configured lightweight terminal (webhook / local script).
 * Best-effort by contract: a broken callback never fails the job that triggered it.
 */
export async function dispatchJobCallbacks(
  job,
  {
    config = null,
    root = null,
    resultText = '',
    retryKind = null,
    expectedAttemptId = null,
    authorize = null,
    fetchImpl = globalThis.fetch,
    spawnImpl = spawn,
  } = {}
) {
  if (!job?.id) return [];
  const cfg = config?.callbacks || {};
  const { events, webhookUrl, command } = resolveCallbackTargets(cfg);
  const event = resolveCallbackEventName(job);
  if (!events.includes(event)) return [];
  const channels = [];
  if (webhookUrl) channels.push('webhook');
  if (command) channels.push('command');
  const kinds = channels.filter((kind) => !retryKind || kind === retryKind);
  if (!kinds.length) return [];
  const timeoutMs = clampTimeoutMs(cfg.timeoutMs);
  const payload = buildCallbackPayload(job, { resultText });
  if (retryKind && callbackRetryReason(job, config, retryKind, { expectedAttemptId })) return [];
  // Multi-channel claims and custom authorization must remain atomic under the host lock.
  // Legacy staged snapshots may lack the phase required by the core's state decoder.
  const staged = job.workflow;
  const legacy = staged && (!staged.phase || staged.stages?.some((stage) => !stage.phase));
  if (root && !authorize && !legacy && kinds.length === 1) {
    const kind = kinds[0];
    const attemptId = randomUUID();
    const retryOf = retryKind && job.callback_receipts.find((r) => r.kind === kind)?.attempt_id;
    const callbacks = {
      events,
      command,
      webhookUrl,
      timeoutMs,
      webhookIdempotent: cfg.webhookIdempotent === true,
    };
    let start;
    try {
      start = invokeNativeDispatchOp('callback_dispatch', {
        home: braidHomeDir(),
        root,
        now: new Date().toISOString(),
        facts: { callbacks },
        job,
        kind,
        attemptId,
        retryOf: retryOf ?? null,
        body: payload.summary,
      });
    } catch (error) {
      // A pruned job can still deliver its first, untracked callback. Retries need evidence.
      if (error.category !== 'not_found' || retryKind || error.effect !== 'not_applied') return [];
    }
    if (start)
      return deliverClaim(
        { ...start, kind },
        {
          job,
          root,
          attemptId,
          callbacks,
          fetchImpl,
          spawnImpl,
        }
      );
  }
  const targetFingerprints = {
    ...(webhookUrl && {
      webhook: callbackTargetFingerprint('webhook', webhookUrl, {
        webhookIdempotent: cfg.webhookIdempotent === true,
      }),
    }),
    ...(command && { command: callbackTargetFingerprint('command', command) }),
  };
  const pending = claimCallbacks(
    root,
    job,
    kinds,
    retryKind,
    payload.summary,
    authorize,
    targetFingerprints,
    expectedAttemptId
  );
  const receipts = await Promise.all(
    pending.map(async (channel) => {
      const result =
        channel.kind === 'webhook'
          ? await sendWebhook(
              { url: webhookUrl, payload, event, timeoutMs, fetchImpl },
              cfg.webhookIdempotent === true,
              root
            )
          : await deliverCommand({ command, payload, job, event, timeoutMs, spawnImpl });
      const receipt = {
        ...channel,
        ...result,
        attempts: channel.attempts + (result.attempts || 1) - 1,
      };
      if (root && receipt.outcome_unknown) receipt.status = 'unknown';
      saveReceipt(root, receipt);
      return receipt;
    })
  );
  logCallbackFailures(receipts);
  return receipts;
}
