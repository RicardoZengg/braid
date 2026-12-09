import { workspaceTrajectoryDir } from './config.mjs';
import { stripDeliverableFooter } from './envelope.mjs';
import { redactSensitiveText } from './guardrails.mjs';
import { resolveCallbackEventName } from './job-callbacks.mjs';
import { loadTrajectoryJobs, updateJob, updateTrajectoryState } from './job-store.mjs';
import { excerpt } from './observation.mjs';

const REPORT_PREFIX = '[braid-report]';
const MAX_REPORT_CHARS = 499;
const MAX_EXCERPT_CHARS = 320;
const MAX_EXCERPT_LINES = 6;
const MAX_PROCESSED_KEYS = 500;
const MAX_REASON_BYTES = 200;

const processedKeys = new Set();

/** Test hook: forget the in-process delivered/dropped key ledger. */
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
  return (
    `${REPORT_PREFIX} job=${job?.id ?? ''} target=${job?.target ?? ''} ` +
    `model=${job?.model || 'default'} status=${job?.status ?? ''} ` +
    `duration=${jobDurationSeconds(job)}s files=${files}`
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
  const targetSession = job?.caller_session_id || '';
  const revision =
    job?.reason === 'waiting_approval'
      ? `waiting_approval:${job?.workflow?.waiting_stage || '1'}`
      : String(job?.finished_at || job?.status || '1');
  return `${job?.id}::${revision}::${targetSession}`;
}

/** Queue the idempotent report reinjection for one finished DSH-delegated job. */
export function queueDshReportReinject(job, { config = null, root = null, resultText = '' } = {}) {
  if (config?.dshReportReinject !== true) return null;
  if (job?.caller_host !== 'dsh') return null;
  const targetSession =
    typeof job?.caller_session_id === 'string' ? job.caller_session_id.trim() : '';
  if (!targetSession) return null;
  const key = computeReinjectKey(job);
  const existing = job?.report_reinject;
  // A settled receipt is never overwritten: the same (job, revision, session) delivers once.
  if (existing?.key === key && existing.status !== 'pending') return existing;
  const receipt = {
    key,
    job_id: job.id,
    target_session: targetSession,
    event: resolveCallbackEventName(job),
    status: 'pending',
    report: buildDshCompletionReport(job, { resultText }),
    updated_at: new Date().toISOString(),
  };
  try {
    updateJob(job.id, { report_reinject: receipt }, root);
  } catch {}
  return receipt;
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

async function deliverReinject({ job, receipt, key, sessions, injectReport }) {
  const at = new Date().toISOString();
  const targetSession = receipt.target_session;
  if (sessions && !hasSession(sessions, targetSession)) {
    return { status: 'dropped', reason: 'session_closed', updated_at: at };
  }
  const session = typeof sessions?.get === 'function' ? sessions.get(targetSession) : null;
  const injector = resolveInjector({ injectReport, sessions, session });
  if (!injector) return { status: 'dropped', reason: 'host_api_unavailable', updated_at: at };
  try {
    await injector({
      sessionId: targetSession,
      session,
      text: receipt.report,
      key,
      jobId: job.id,
    });
  } catch (err) {
    const reason = excerpt(redactSensitiveText(err?.message || 'inject_failed'), MAX_REASON_BYTES);
    return { status: 'dropped', reason: reason.text, updated_at: new Date().toISOString() };
  }
  return { status: 'delivered', reason: null, delivered_at: at, updated_at: at };
}

// Settle one receipt under the state lock, and only while it is still the pending one we claimed.
function persistReinjectReceipt(trajectoryDir, jobId, key, patch) {
  try {
    return updateTrajectoryState(trajectoryDir, (state) => {
      const job = state.jobs.find((item) => item.id === jobId);
      const current = job?.report_reinject;
      if (!current || current.status !== 'pending') return null;
      if ((current.key || '') !== key) return null;
      job.report_reinject = { ...current, ...patch };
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

const isPendingDshJob = (job) =>
  job?.caller_host === 'dsh' && job?.report_reinject?.status === 'pending';

/**
 * Deliver every pending DSH report receipt exactly once: a settled receipt stays visible as
 * `delivered` or `dropped` with its reason instead of silently disappearing.
 */
export async function reconcileDshReportReinject({
  connCtx = null,
  workspace = null,
  trajectoryDir = null,
  injectReport = null,
} = {}) {
  const dir = trajectoryDir || (workspace ? workspaceTrajectoryDir(workspace) : null);
  if (!dir) return { delivered: [], dropped: [] };
  const pending = loadTrajectoryJobs(dir).filter(isPendingDshJob);
  if (pending.length === 0) return { delivered: [], dropped: [] };
  const sessions = connCtx?.get?.('sessions') || null;
  const delivered = [];
  const dropped = [];
  for (const job of pending) {
    const receipt = job.report_reinject;
    const key = receipt.key || computeReinjectKey(job);
    if (processedKeys.has(key)) continue;
    rememberKey(key);
    const outcome = await deliverReinject({ job, receipt, key, sessions, injectReport });
    const saved = persistReinjectReceipt(dir, job.id, key, outcome);
    if (!saved) continue;
    (saved.status === 'delivered' ? delivered : dropped).push(saved);
  }
  return { delivered, dropped };
}
