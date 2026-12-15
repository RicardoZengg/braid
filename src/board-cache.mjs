import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { enabledAgentsMap, loadEffectiveConfig } from './config.mjs';
import { readJobEventTimeline } from './job-events-stream.mjs';
import { liveJobStatus, pidAlive } from './job-store.mjs';
import { excerpt, heartbeatAgeSeconds } from './observation.mjs';
import { readTextRetry } from './state-lock.mjs';

const JSON_CACHE_LIMIT = 500;
const LATEST_TEXT_PREVIEW_BYTES = 320;
const DETAIL_ACTIVITIES_MAX = 40;
export const STALE_BUSY_THRESHOLD_MS = 15 * 60 * 1000;
const jsonCache = new Map();

export function readBoardPreferences(workspace) {
  try {
    const { config } = loadEffectiveConfig({ workspaceRoot: workspace });
    const { groupThreads, notifyOnFinish, soundOnFinish, palette, theme } = config.ui;
    return {
      enabled_agents: enabledAgentsMap(config),
      ui: { groupThreads, notifyOnFinish, soundOnFinish, palette, theme },
    };
  } catch {
    return { enabled_agents: enabledAgentsMap(null) };
  }
}

/**
 * `(filePath, mtimeMs, size)` memo for the JSON files a board poll re-reads every refresh:
 * an unchanged `progress.json` / `.status.json` must never be parsed twice.
 */
export function readJsonCached(filePath) {
  if (!filePath) return null;
  let stat;
  try {
    stat = fs.statSync(filePath);
  } catch {
    jsonCache.delete(filePath);
    return null;
  }
  const cached = jsonCache.get(filePath);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
    return cached.value;
  }
  let value = null;
  try {
    value = JSON.parse(readTextRetry(filePath));
  } catch {}
  jsonCache.delete(filePath);
  jsonCache.set(filePath, { mtimeMs: stat.mtimeMs, size: stat.size, value });
  if (jsonCache.size > JSON_CACHE_LIMIT) jsonCache.delete(jsonCache.keys().next().value);
  return value;
}

function extractProgressText(progress) {
  const raw = progress?.latest_text;
  if (typeof raw === 'string') return raw;
  if (raw && typeof raw.text === 'string') return raw.text;
  return '';
}

/** Split a stored prompt into the task body and the delegating harness envelope around it. */
export function splitPromptEnvelope(rawPrompt) {
  const raw = String(rawPrompt || '').trim();
  if (!raw) return { clean: '', raw: '', envelope: '', hasEnvelope: false };
  const taskMatch = /\r?\n\r?\n\[Task\]\r?\n/u.exec(raw);
  if (taskMatch && raw.startsWith('[braid delegation context]')) {
    return {
      clean: raw.slice(taskMatch.index + taskMatch[0].length).trim(),
      raw,
      envelope: raw.slice(0, taskMatch.index).trim(),
      hasEnvelope: true,
    };
  }
  const followMatch = /^(\[braid follow-up \|[^\]]*\])\s*/u.exec(raw);
  if (followMatch) {
    return {
      clean: raw.slice(followMatch[0].length).trim(),
      raw,
      envelope: followMatch[1].trim(),
      hasEnvelope: true,
    };
  }
  const mdMatch = /^## Task\r?\n/mu.exec(raw);
  if (mdMatch && mdMatch.index > 0 && mdMatch.index < 600) {
    const preamble = raw.slice(0, mdMatch.index).trim();
    if (preamble) {
      return {
        clean: raw.slice(mdMatch.index + mdMatch[0].length).trim(),
        raw,
        envelope: preamble,
        hasEnvelope: true,
      };
    }
  }
  return { clean: raw, raw, envelope: '', hasEnvelope: false };
}

function extractCleanTaskPrompt(rawPrompt) {
  return splitPromptEnvelope(rawPrompt).clean;
}

/** First readable line of the task body, bounded to `byteLimit`, for board card previews. */
export function normalizeWhitespacePreview(rawPrompt, byteLimit) {
  const cleaned = extractCleanTaskPrompt(rawPrompt);
  const lines = cleaned
    .split(/\r?\n/u)
    .map((l) => l.trim())
    .filter(Boolean);
  for (const line of lines) {
    if (/^#+\s*(?:context|background|task|goal|summary|背景|任务|目标)\s*$/iu.test(line)) {
      continue;
    }
    const plain = line.replace(/^#+\s*/u, '').trim();
    if (plain.length > 1) return excerpt(plain, byteLimit).text;
  }
  const collapsed = cleaned.replace(/\s+/g, ' ').trim();
  return collapsed ? excerpt(collapsed, byteLimit).text : '';
}

function readProgressToolCallTotal(progress) {
  const n = Number(progress?.total_tool_calls);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

/**
 * The fine-grained live fields every board surface shares (item, incremental progress, detail).
 * One shape, so a new state field never has to be threaded through three separate mappers.
 */
export function pickLiveStateFields(source) {
  source ??= {};
  return {
    live_state: source.live_state ?? 'initializing',
    last_progress_at: source.last_progress_at || null,
    turn_seq: Number.isFinite(source.turn_seq) ? source.turn_seq : 0,
    active_tool: source.active_tool ?? null,
    reconnect_attempt: Number.isFinite(source.reconnect_attempt) ? source.reconnect_attempt : 0,
    usage: source.usage ?? null,
    context_window: source.context_window ?? null,
    failure_certainty: source.failure_certainty ?? null,
    // Advisory loop notice: board rows, the incremental detail and the UI all read the same shape.
    stuck_notice: source.stuck_notice ?? null,
    heartbeat_age_seconds:
      source.heartbeat_age_seconds ?? heartbeatAgeSeconds(source.last_event_at),
  };
}

/**
 * A settled job unlinks `progress.json`, so `progress.live_state` cannot be trusted as the final
 * word: the job status (and a staged pause) always wins once the worker stopped running.
 */
export function resolveBoardLiveState(job, status, progress) {
  if (job?.workflow?.phase === 'waiting_approval') return 'waiting_approval';
  if (status === 'done') return 'done';
  if (status === 'error' || status === 'crashed') return 'error';
  if (status === 'running') return progress?.live_state || 'initializing';
  return progress?.live_state || status;
}

export function summarizeBoardProgress(progress) {
  const touchedFiles = Array.isArray(progress?.touched_files)
    ? progress.touched_files.slice(0, 8).map((f) => excerpt(String(f), 160).text)
    : [];
  const rawLatest = extractProgressText(progress);
  return {
    ...pickLiveStateFields(progress),
    phase: progress?.phase || null,
    touched_files: touchedFiles,
    recent_activities: Array.isArray(progress?.recent_activities)
      ? progress.recent_activities.slice(-5)
      : [],
    latest_text: rawLatest ? excerpt(rawLatest, LATEST_TEXT_PREVIEW_BYTES).text : '',
    last_event_at: progress?.last_event_at || null,
    total_tool_calls: readProgressToolCallTotal(progress),
  };
}

/** Compact `report_reinject` receipt for board rows: the report text stays on the detail read. */
export function compactReportReinject(receipt) {
  if (!receipt || typeof receipt !== 'object') return null;
  return {
    key: receipt.key || null,
    target_session: receipt.target_session || null,
    status: receipt.status || null,
    reason: receipt.reason || null,
    updated_at: receipt.updated_at || null,
    delivered_at: receipt.delivered_at || null,
  };
}

/** Board-row digest of `callback_receipts`: how many terminals were tried and how they went. */
export function summarizeCallbackReceipts(receipts) {
  if (!Array.isArray(receipts) || receipts.length === 0) return null;
  const delivered = receipts.filter((item) => item?.status === 'delivered').length;
  const failed = receipts.filter((item) => item?.status === 'failed').length;
  let status = failed === 0 ? 'delivered' : delivered === 0 ? 'failed' : 'partial';
  if (receipts.some((item) => item?.status === 'unknown')) status = 'unknown';
  else if (delivered + failed < receipts.length) status = 'pending';
  const revision = createHash('sha256').update(JSON.stringify(receipts)).digest('hex').slice(0, 16);
  return { count: receipts.length, delivered, failed, status, revision };
}

export function sanitizeProgressDetail(progress) {
  if (!progress || typeof progress !== 'object') return null;
  const latest = extractProgressText(progress);
  const allActs = Array.isArray(progress.recent_activities) ? progress.recent_activities : [];
  return {
    ...pickLiveStateFields(progress),
    phase: progress.phase || null,
    last_event_at: progress.last_event_at || null,
    touched_files: Array.isArray(progress.touched_files)
      ? progress.touched_files.slice(0, 25).map((f) => excerpt(String(f), 200).text)
      : [],
    recent_activities: allActs.slice(-5),
    activities: allActs.slice(-DETAIL_ACTIVITIES_MAX),
    latest_text: latest ? excerpt(latest, 2048, true).text : '',
    warnings: Array.isArray(progress.warnings) ? progress.warnings.slice(0, 5) : [],
  };
}

// Everything a board poll can actually change: `updated_at` stays out or no etag would ever match.
// `elapsed_ms` stays out too — it grows every millisecond of a run and the client already ticks it
// locally, so including it would make a running board never answer 304.
const ETAG_JOB_KEYS = [
  'id',
  'status',
  'started_at',
  'finished_at',
  'phase',
  'live_state',
  'turn_seq',
  'failure_certainty',
  // A silent run crossing the stale threshold flips this flag, so a 304 must not hide the hint.
  'stale_busy',
  'last_event_at',
  'last_progress_at',
  'verification',
  // An advisory loop notice appearing or clearing is board-visible, so it must move the etag.
  'stuck_notice',
  'thread_size',
  'flow_child_count',
  'archived_at',
  'workspace_delta_count',
  // Callback/reinjection receipts settle after the job does, so their status is board-visible.
  'report_reinject',
  'callback_receipts',
];

export function computeBoardEtag(board) {
  const jobs = (board?.jobs || []).map((job) => ETAG_JOB_KEYS.map((key) => job?.[key] ?? null));
  const payload = JSON.stringify([
    board?.project || null,
    board?.trajectory_id || null,
    board?.enabled_agents || null,
    board?.ui || null,
    board?.session_titles || null,
    jobs,
  ]);
  return createHash('sha256').update(payload).digest('hex').slice(0, 16);
}

/** Accept `W/"<etag>"`, `"<etag>"` and a bare etag: clients echo whichever form they were given. */
export function etagMatches(candidate, etag) {
  const raw = String(candidate ?? '')
    .trim()
    .replace(/^W\//u, '')
    .replace(/"/gu, '');
  return Boolean(raw) && Boolean(etag) && raw === etag;
}

/**
 * A worker can die without ever writing a terminal status. Annotate the silent/stale busy item and
 * downgrade a provably dead worker in the query layer only — `state.json` is never mutated here.
 */
export function guardStaleBusy(
  item,
  job,
  { thresholdMs = STALE_BUSY_THRESHOLD_MS, now = Date.now() } = {}
) {
  if (!item || !job || item.status !== 'running') return item;
  const eventMs = Date.parse(item.last_event_at || job.started_at || '');
  if (Number.isFinite(eventMs))
    item.heartbeat_age_seconds = Math.max(0, Math.round((now - eventMs) / 1000));
  const progressMs = Date.parse(item.last_progress_at || '');
  const anchor =
    item.live_state !== 'tool_running' && Number.isFinite(progressMs) ? progressMs : eventMs;
  const silenceMs = Number.isFinite(anchor) ? Math.max(0, now - anchor) : null;
  // A worker that already flagged itself stalled is the most reliable staleness signal there is.
  if (item.live_state === 'stalled') {
    item.stale_busy = true;
  } else if (!pidAlive(job.pid)) {
    item.status = liveJobStatus(job);
    item.stale_busy = true;
  } else if (silenceMs !== null && silenceMs > thresholdMs) {
    item.stale_busy = true;
  }
  if (item.stale_busy && silenceMs !== null) item.stale_silence_ms = silenceMs;
  return item;
}

/** Incremental job detail: compact status + only the events appended since `requestedOffset`. */
export function buildIncrementalJobDetail({
  workspace,
  jobId,
  item,
  progress,
  eventsFile,
  requestedOffset,
}) {
  const timeline = readJobEventTimeline(eventsFile, { byteOffset: requestedOffset });
  let shrank = false;
  try {
    shrank = fs.statSync(eventsFile).size < requestedOffset;
  } catch {}
  return {
    ok: true,
    workspace,
    job_id: jobId,
    incremental: true,
    // A rotated/shrunk events file or a settled job needs one full snapshot from the client.
    full_refresh_required: shrank || item.status !== 'running',
    job: item,
    progress,
    timeline,
  };
}
