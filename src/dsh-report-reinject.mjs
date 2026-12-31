import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { braidHomeDir, workspaceTrajectoryDir } from './config.mjs';
import { stripDeliverableFooter } from './envelope.mjs';
import { redactSensitiveText } from './guardrails.mjs';
import { resolveCallbackEventName } from './job-callbacks.mjs';
import { loadTrajectoryJobs, repoRoot, updateJob, updateTrajectoryState } from './job-store.mjs';
import { invokeNativeDispatchOp } from './native-core.mjs';
import { excerpt } from './observation.mjs';
import { trajectoriesRootDir } from './trajectory-manage.mjs';

const REPORT_PREFIX = '[braid-report]';
const MAX_REPORT_CHARS = 499;
const MAX_EXCERPT_CHARS = 320;
const MAX_EXCERPT_LINES = 6;
const MAX_PROCESSED_KEYS = 500;
const MAX_REASON_BYTES = 200;

const processedKeys = new Set();

/** Test hook: forget the in-process ledger of attempted injections. */
export function clearDshReportReinjectCache() {
  processedKeys.clear();
}

function truncateChars(text, limit) {
  const chars = Array.from(String(text ?? ''));
  return chars.length > limit ? chars.slice(0, limit).join('') : chars.join('');
}

function jobDurationSeconds(job) {
  const startMs = Date.parse(job?.started_at || '');
  if (!Number.isFinite(startMs)) return 0;
  const finishedMs = Date.parse(job?.finished_at || '');
  const endMs = Number.isFinite(finishedMs) ? finishedMs : Date.now();
  return Math.max(0, Math.round((endMs - startMs) / 1000));
}

function buildReportHeader(job) {
  const files = Array.isArray(job?.workspace_delta) ? job.workspace_delta.length : 0;
  const verification = job?.verification;
  return (
    `${REPORT_PREFIX} job=${job?.id ?? ''} target=${job?.target ?? ''} ` +
    `model=${job?.model || 'default'} status=${job?.status ?? ''} ` +
    `duration=${jobDurationSeconds(job)}s files=${files}` +
    (verification
      ? ` verification=${verification.ok ? 'passed' : 'failed'}` +
        ` verify_exit=${verification.exit_code ?? 'unknown'}`
      : '') +
    (job?.warnings ? ' warnings=true' : '')
  );
}

function buildReportExcerpt(resultText) {
  const clean = redactSensitiveText(
    stripDeliverableFooter(String(resultText || ''), { keepWarning: true })
  );
  const lines = clean
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(0, MAX_EXCERPT_LINES);
  return truncateChars(lines.join('\n'), MAX_EXCERPT_CHARS);
}

/** One compact `[braid-report]` block a DSH conversation can absorb, always under 500 chars. */
export function buildDshCompletionReport(job, { resultText = '' } = {}) {
  const excerptText = buildReportExcerpt(resultText);
  const header = buildReportHeader(job);
  return truncateChars(excerptText ? `${header}\n${excerptText}` : header, MAX_REPORT_CHARS);
}

/** Deterministic idempotency key `(job_id, revision, target_session)` for one report delivery. */
export function computeReinjectKey(job) {
  const targetSession = job?.caller_session_id?.trim() || '';
  const seq = job?.workflow?.execution_seq || 1;
  const revision =
    job?.reason === 'waiting_approval'
      ? `waiting_approval:${job?.workflow?.waiting_stage || '1'}`
      : String(job?.finished_at || job?.status || '1');
  return `${job?.id}::${seq > 1 ? seq + ':' : ''}${revision}::${targetSession}`;
}

// 只写唤醒信号。回注正文和幂等键始终从原轨迹读取，重连时可直接对账。
const reportSignal = () => path.join(braidHomeDir(), '.dsh-report');

/** Queue the idempotent report reinjection for one finished DSH-delegated job. */
export function queueDshReportReinject(job, { config = null, root = null, resultText = '' } = {}) {
  if (config?.dshReportReinject !== true) return null;
  if (job?.caller_host !== 'dsh') return null;
  const targetSession =
    typeof job.caller_session_id === 'string' ? job.caller_session_id.trim() : '';
  if (!targetSession) return null;
  const key = computeReinjectKey(job);
  const existing = job.report_reinject;
  // A settled receipt is never overwritten: the same (job, revision, session) delivers once.
  if (existing?.key === key && existing.status !== 'pending') return existing;
  const now = new Date().toISOString();
  const legacy = job.workflow && !job.workflow.phase;
  try {
    const queued =
      !legacy &&
      invokeNativeDispatchOp('dsh_report_queue', {
        home: braidHomeDir(),
        root: root || repoRoot(),
        now,
        facts: { dshReportReinject: config.dshReportReinject },
        job,
        body: buildReportExcerpt(resultText),
      });
    if (queued) return queued.key === key ? queued : null;
  } catch {
    return null;
  }
  const receipt = {
    key,
    job_id: job.id,
    target_session: targetSession,
    event: resolveCallbackEventName(job),
    status: 'pending',
    report: buildDshCompletionReport(job, { resultText }),
    updated_at: now,
  };
  try {
    const saved = updateJob(
      job.id,
      (current) => {
        if (current.caller_host !== 'dsh' || computeReinjectKey(current) !== key) return null;
        if (current.report_reinject?.key === key) return null;
        return { report_reinject: receipt };
      },
      root
    )?.report_reinject;
    if (saved?.key !== key) return null;
    if (saved.status === 'pending') {
      try {
        fs.writeFileSync(reportSignal(), String(Date.now()));
      } catch {
        // 回执已落盘，重连或普通查询仍可补投。
      }
    }
    return saved;
  } catch {
    return null;
  }
}

function hasSession(sessions, sessionId) {
  if (typeof sessions?.has === 'function' && sessions.has(sessionId)) return true;
  return typeof sessions?.get === 'function' && Boolean(sessions.get(sessionId));
}

function resolveInjector({ injectReport, sessions, session }) {
  if (typeof injectReport === 'function') return (args) => injectReport(args);
  for (const method of ['injectMessage', 'appendMessage', 'inject', 'append']) {
    if (typeof session?.[method] === 'function') return (args) => session[method](args);
  }
  if (typeof sessions?.injectMessage === 'function') {
    return (args) => sessions.injectMessage(args);
  }
  return null;
}

async function deliverReinject({ dir, job, receipt, key, sessions, injectReport }) {
  const targetSession = receipt.target_session;
  const session = typeof sessions?.get === 'function' ? sessions.get(targetSession) : null;
  const missing = (sessions?.has || sessions?.get) && !hasSession(sessions, targetSession);
  const injector = !missing && resolveInjector({ injectReport, sessions, session });
  if (!injector) {
    const reason = missing ? 'session_unavailable' : 'host_api_unavailable';
    if (receipt.reason === reason) return receipt;
    return persistReinjectReceipt(dir, job.id, key, 'pending', { reason });
  }
  // 在调用宿主之前持久化占用。中断时无法判断是否已经投递，避免重连后重复写入。
  const attemptId = randomUUID();
  const root = job.cwd && repoRoot(job.cwd);
  let native;
  try {
    // A sweep may also find legacy receipts or trajectories whose workspace has gone away.
    const legacy = job.workflow && !job.workflow.phase;
    if (
      !legacy &&
      receipt.key &&
      root &&
      path.resolve(dir) === path.resolve(workspaceTrajectoryDir(root))
    ) {
      native = invokeNativeDispatchOp('dsh_report_reinject', {
        home: braidHomeDir(),
        root,
        now: new Date().toISOString(),
        facts: {},
        job,
        sessionId: targetSession,
        attemptId,
      });
    }
  } catch {
    return null;
  }
  let message = native?.send;
  if (!native) {
    const claim = persistReinjectReceipt(dir, job.id, key, 'pending', {
      status: 'unknown',
      reason: 'delivery_unconfirmed',
    });
    if (!claim) return null;
    message = { sessionId: targetSession, text: claim.report, key, jobId: job.id };
  }
  rememberKey(key);
  let failure;
  try {
    const result = await injector({ ...message, session });
    if (result === false || result?.ok === false) throw new Error('inject_rejected');
  } catch (err) {
    failure = excerpt(redactSensitiveText(err?.message || 'inject_failed'), MAX_REASON_BYTES);
  }
  if (native) {
    try {
      const ack = invokeNativeDispatchOp('dsh_report_reinject', { attemptId, reply: !failure });
      if (!failure) return ack?.receipt ?? null;
    } catch {
      return null;
    }
  }
  if (failure) return persistReinjectReceipt(dir, job.id, key, 'unknown', { reason: failure.text });
  return persistReinjectReceipt(dir, job.id, key, 'unknown', {
    status: 'delivered',
    reason: null,
    delivered_at: new Date().toISOString(),
  });
}

// 在状态锁内核对会话、执行轮次和前置状态，防止旧回执覆盖新一轮。
function persistReinjectReceipt(trajectoryDir, jobId, key, expected, patch) {
  try {
    return updateTrajectoryState(trajectoryDir, (state) => {
      const job = state.jobs.find((item) => item.id === jobId);
      const current = job?.report_reinject;
      if (!current || current.status !== expected || job.caller_host !== 'dsh') return null;
      if (
        current.target_session !== job.caller_session_id?.trim() ||
        computeReinjectKey(job) !== key
      )
        return null;
      if (current.key && current.key !== key) return null;
      job.report_reinject = { ...current, ...patch, updated_at: new Date().toISOString() };
      return job.report_reinject;
    });
  } catch {
    return null;
  }
}

function rememberKey(key) {
  if (processedKeys.size >= MAX_PROCESSED_KEYS) processedKeys.clear();
  processedKeys.add(key);
}

function isPendingDshJob(job) {
  if (job?.caller_host !== 'dsh') return false;
  const receipt = job.report_reinject;
  return (
    receipt?.status === 'pending' &&
    receipt.target_session === job.caller_session_id?.trim() &&
    (!receipt.key || receipt.key === computeReinjectKey(job))
  );
}

/** 重连时只处理原会话、当前轮次、仍未调用宿主的回注。 */
export async function reconcileDshReportReinject({
  connCtx = null,
  workspace = null,
  trajectoryDir = null,
  injectReport = null,
  signal = null,
} = {}) {
  const dir = trajectoryDir || (workspace ? workspaceTrajectoryDir(workspace) : null);
  if (!dir) return { delivered: [], dropped: [] };
  const pending = loadTrajectoryJobs(dir).filter(isPendingDshJob);
  if (pending.length === 0) return { delivered: [], dropped: [] };
  const sessions = connCtx?.get?.('sessions');
  const result = { delivered: [], dropped: [] };
  for (const job of pending) {
    if (signal?.aborted) break;
    const receipt = job.report_reinject;
    const key = receipt.key || computeReinjectKey(job);
    if (processedKeys.has(key)) continue;
    const saved = await deliverReinject({ dir, job, receipt, key, sessions, injectReport });
    if (saved) (result[saved.status] ??= []).push(saved);
  }
  return result;
}

const REINJECT_RETRY_BASE_MS = 2000;
const REINJECT_RETRY_MAX_MS = 60_000;
const REINJECT_MAX_RETRIES = 6;

/** 连接级别监听一个轻量信号，避免长期占用 Windows 上各轨迹目录的句柄。 */
export function watchDshReportReinject(
  connCtx,
  {
    baseRetryMs = REINJECT_RETRY_BASE_MS,
    maxRetryMs = REINJECT_RETRY_MAX_MS,
    maxRetries = REINJECT_MAX_RETRIES,
  } = {}
) {
  const controller = new AbortController();
  const { signal } = controller;
  const marker = reportSignal();
  const root = trajectoriesRootDir();
  const waiting = new Set();
  const attempts = new Map();
  let retry = null;
  let retryAt = Infinity;

  function scheduleRetry(delayMs) {
    if (signal.aborted) return;
    const nextAt = Date.now() + delayMs;
    if (retry && retryAt <= nextAt) return;
    clearTimeout(retry);
    retryAt = nextAt;
    retry = setTimeout(() => {
      retry = null;
      retryAt = Infinity;
      const dirs = [...waiting];
      waiting.clear();
      for (const dir of dirs) void reconcile(dir);
    }, delayMs).unref();
  }

  async function reconcile(trajectoryDir) {
    if (signal.aborted) return;
    try {
      const result = await reconcileDshReportReinject({ connCtx, trajectoryDir, signal });
      if (result.delivered?.length) attempts.delete(trajectoryDir);
      if (!result.pending?.length || signal.aborted) {
        attempts.delete(trajectoryDir);
        return;
      }
    } catch {
      if (signal.aborted) return;
    }
    const count = (attempts.get(trajectoryDir) || 0) + 1;
    if (count > maxRetries) return;
    attempts.set(trajectoryDir, count);
    waiting.add(trajectoryDir);
    scheduleRetry(Math.min(maxRetryMs, baseRetryMs * 2 ** (count - 1)));
  }

  function sweep() {
    clearTimeout(retry);
    retry = null;
    retryAt = Infinity;
    waiting.clear();
    attempts.clear();
    try {
      for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
        if (entry.isDirectory() && !entry.name.startsWith('.'))
          void reconcile(path.join(root, entry.name));
      }
    } catch {}
  }

  fs.watchFile(marker, { persistent: false, interval: 250 }, sweep);
  sweep();
  return () => {
    controller.abort();
    fs.unwatchFile(marker, sweep);
    clearTimeout(retry);
  };
}
