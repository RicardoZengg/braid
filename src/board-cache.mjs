import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { readJobEventTimeline } from './job-events-stream.mjs';
import { liveJobStatus, pidAlive } from './job-store.mjs';
import { excerpt } from './observation.mjs';
import { readTextRetry } from './state-lock.mjs';

const JSON_CACHE_LIMIT = 500;
const LATEST_TEXT_PREVIEW_BYTES = 320;
const DETAIL_ACTIVITIES_MAX = 40;
export const STALE_BUSY_THRESHOLD_MS = 15 * 60 * 1000;
const jsonCache = new Map();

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

function readProgressToolCallTotal(progress) {
  const n = Number(progress?.total_tool_calls);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

export function summarizeBoardProgress(progress) {
  const touchedFiles = Array.isArray(progress?.touched_files)
    ? progress.touched_files.slice(0, 8).map((f) => excerpt(String(f), 160).text)
    : [];
  const rawLatest = extractProgressText(progress);
  return {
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

export function sanitizeProgressDetail(progress) {
  if (!progress || typeof progress !== 'object') return null;
  const latest = extractProgressText(progress);
  const allActs = Array.isArray(progress.recent_activities) ? progress.recent_activities : [];
  return {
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
const ETAG_JOB_KEYS = [
  'id',
  'status',
  'started_at',
  'finished_at',
  'elapsed_ms',
  'phase',
  'last_event_at',
  'thread_size',
  'flow_child_count',
  'archived_at',
  'workspace_delta_count',
];

export function computeBoardEtag(board) {
  const jobs = (board?.jobs || []).map((job) => ETAG_JOB_KEYS.map((key) => job?.[key] ?? null));
  const payload = JSON.stringify([
    board?.project || null,
    board?.trajectory_id || null,
    board?.enabled_agents || null,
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
  const lastMs = Date.parse(item.last_event_at || job.started_at || '');
  const silenceMs = Number.isFinite(lastMs) ? Math.max(0, now - lastMs) : null;
  if (!pidAlive(job.pid)) {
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
