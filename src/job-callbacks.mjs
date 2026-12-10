import os from 'node:os';
import { spawn } from 'node:child_process';
import { isHttpUrl } from './config-patch.mjs';
import { redactSensitiveText } from './guardrails.mjs';
import { updateJob } from './job-store.mjs';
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
  if (job?.reason === 'waiting_approval' || job?.workflow?.phase === 'waiting_approval') {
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
  const redacted = redactSensitiveText(String(resultText || '')).trim();
  if (!redacted) return '';
  const chars = Array.from(redacted);
  return chars.length > MAX_SUMMARY_CHARS ? chars.slice(0, MAX_SUMMARY_CHARS).join('') : redacted;
}

const pickNullable = (value) => value || null;

/** Concise, secret-free JSON body a webhook or local script receives for one finished job. */
export function buildCallbackPayload(job, { resultText = '' } = {}) {
  const delta = Array.isArray(job?.workspace_delta) ? job.workspace_delta : [];
  return {
    event: resolveCallbackEventName(job),
    job_id: pickNullable(job?.id),
    target: pickNullable(job?.target),
    model: pickNullable(job?.model),
    effort: pickNullable(job?.effort),
    status: pickNullable(job?.status),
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

async function deliverWebhook({ url, payload, event, timeoutMs, fetchImpl }) {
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
      headers: { 'content-type': 'application/json', 'user-agent': 'braid-callback' },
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
      error: redactSensitiveText(err?.message || 'fetch_failed'),
      event,
      at,
    };
  } finally {
    clearTimeout(timer);
  }
}

function boundedStderr(raw) {
  const text = String(raw || '').trim();
  if (!text) return '';
  const buf = Buffer.from(text, 'utf8');
  const clipped = buf.length > MAX_STDERR_BYTES ? buf.subarray(0, MAX_STDERR_BYTES) : buf;
  return redactSensitiveText(clipped.toString('utf8')).trim();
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
      finish(commandFailure({ at, event, error: 'timeout' }));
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
      finish(commandFailure({ at, event, error, exitCode: Number.isInteger(code) ? code : null }));
    });
    writeCallbackStdin(child, payload);
  });
}

function logCallbackFailures(receipts) {
  for (const receipt of receipts) {
    if (receipt.status !== 'failed') continue;
    process.stderr.write(`[braid] ${receipt.kind} callback failed: ${receipt.error}\n`);
  }
}

function persistCallbackReceipts(job, receipts, root) {
  if (!root || receipts.length === 0) return;
  try {
    updateJob(job.id, { callback_receipts: receipts }, root);
  } catch {}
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
    fetchImpl = globalThis.fetch,
    spawnImpl = spawn,
  } = {}
) {
  if (!job?.id) return [];
  const cfg = config?.callbacks || {};
  const { events, webhookUrl, command } = resolveCallbackTargets(cfg);
  const event = resolveCallbackEventName(job);
  if (!events.includes(event)) return [];
  if (!webhookUrl && !command) return [];
  const timeoutMs = clampTimeoutMs(cfg.timeoutMs);
  const payload = buildCallbackPayload(job, { resultText });
  const receipts = [];
  if (webhookUrl) {
    receipts.push(await deliverWebhook({ url: webhookUrl, payload, event, timeoutMs, fetchImpl }));
  }
  if (command) {
    receipts.push(await deliverCommand({ command, payload, job, event, timeoutMs, spawnImpl }));
  }
  logCallbackFailures(receipts);
  persistCallbackReceipts(job, receipts, root);
  return receipts;
}
