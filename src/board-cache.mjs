import fs from 'node:fs';
import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { braidHomeDir, enabledAgentsMap, loadEffectiveConfig } from './config.mjs';
import { invokeNativeReadonlyQuery, resolveCoreBackend } from './native-core.mjs';
import { stripDeliverableFooter } from './envelope.mjs';
import { readJobEventTimeline } from './job-events-stream.mjs';
import {
  excerpt,
  heartbeatAgeSeconds,
  progressHealth,
  redactActivity,
  redactActivities,
} from './observation.mjs';
import { readTextRetry } from './state-lock.mjs';

// Two 500-row boards, each with spec, progress and terminal JSON plus one result per job.
const JOB_CACHE_LIMIT = 1024;
const JSON_CACHE_LIMIT = 3 * JOB_CACHE_LIMIT;
const PROGRESS_BATCH_MIN = 32;
const LATEST_TEXT_PREVIEW_BYTES = 320;
const RESULT_SUMMARY_READ_BYTES = 4096;
const RESULT_SUMMARY_DEFAULT_BYTES = 220;
const DETAIL_ACTIVITIES_MAX = 40;
export const STALE_BUSY_THRESHOLD_MS = 15 * 60 * 1000;
const jsonCache = new Map();
const resultSummaryCache = new Map();
const jobSummaryCache = new Map();
const HTML_COMMENT_RE = /<!--[\s\S]*?(?:-->|$)/gu;
const FENCE_LINE_RE = /^\s*(?:```|~~~)/u;
const HEADING_LINE_RE = /^\s*#{1,6}\s+/u;
const HORIZONTAL_RULE_LINE_RE = /^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/u;
const STATUS_LINE_RE = /^status\s*:/iu;
const FOOTER_LINE_RE =
  /^\s*(?:-{3,}\s*$|\[braid\s+(?:workspace\s+delta|verification|flow\s+profile|warning)\b)/iu;

export function readWorkspaceConfig(root) {
  if (resolveCoreBackend() !== 'js' && root && path.isAbsolute(root)) {
    const paths = { root, home: braidHomeDir() };
    if (!process.env.BRAID_HOME && !process.env.BRAID_CONFIG_DIR) {
      paths.legacy = path.join(os.homedir(), '.config', 'braid', 'config.json');
    }
    if (process.env.BRAID_CONFIG) paths.explicit = path.resolve(process.env.BRAID_CONFIG);
    const result = invokeNativeReadonlyQuery('policy.effective', paths);
    if (result) return result.config;
  }
  return loadEffectiveConfig({ workspaceRoot: root }).config;
}

export function readBoardPreferences(workspace) {
  try {
    const config = readWorkspaceConfig(workspace);
    const { groupThreads, notifyOnFinish, soundOnFinish, palette, theme, showSecondaryAgents } =
      config.ui;
    return {
      enabled_agents: enabledAgentsMap(config),
      ui: { groupThreads, notifyOnFinish, soundOnFinish, palette, theme, showSecondaryAgents },
    };
  } catch (error) {
    if (error?.category) throw error;
    return { enabled_agents: enabledAgentsMap(null) };
  }
}

function remember(cache, key, entry, limit) {
  cache.delete(key);
  cache.set(key, entry);
  if (cache.size > limit) cache.delete(cache.keys().next().value);
  return entry.value;
}

function fileInfo(file, throwIfNoEntry) {
  const stat = fs.statSync(file, { bigint: true, throwIfNoEntry });
  if (!stat) return null;
  const { dev, ino, ctimeNs, mtimeNs, size } = stat;
  return { stamp: `${dev}:${ino}:${ctimeNs}:${mtimeNs}:${size}`, size: Number(size) };
}

function readCachedFile(file, snapshot, cache, limit, read) {
  if (!file) return null;
  try {
    const info = snapshot ? snapshot.files.get(file) : fileInfo(file, true);
    if (info) {
      const cached = cache.get(file);
      const entry =
        cached?.stamp === info.stamp ? cached : { stamp: info.stamp, value: read(file, info.size) };
      return remember(cache, file, entry, limit);
    }
  } catch {
    // A failed read must not pin a fallback value or allow a later conditional hit.
    if (snapshot) snapshot.valid = false;
  }
  cache.delete(file);
  return null;
}

function readJson(file) {
  return JSON.parse(readTextRetry(file));
}

export function readJsonCached(filePath, snapshot) {
  return readCachedFile(filePath, snapshot, jsonCache, JSON_CACHE_LIMIT, readJson);
}

/** Markdown → readable single-paragraph plain text for card previews and titles. */
export function stripMarkdownPreview(raw) {
  const text = typeof raw === 'string' ? raw : String(raw ?? '');
  if (!text) return '';
  const lines = text
    .replace(HTML_COMMENT_RE, ' ')
    .split(/\r?\n/u)
    .map((line) => {
      let out = line.trim();
      if (!out || HORIZONTAL_RULE_LINE_RE.test(out) || FENCE_LINE_RE.test(out)) return '';
      out = out
        .replace(/^(?:(?:>\s*)+|#{1,6}\s+|(?:[-*•]\s+|\d+[.)]\s+))+/u, '')
        .replace(/^\[[ xX]\]\s+/u, '');
      return out;
    })
    .filter(Boolean);
  return lines
    .join(' ')
    .replace(/\[([^\]]+)\]\([^)]*\)/gu, '$1')
    .replace(/`([^`\n]*)`/gu, '$1')
    .replace(/`/gu, '')
    .replace(/\*\*(.+?)\*\*/gu, '$1')
    .replace(/__(.+?)__/gu, '$1')
    .replace(/\s+/gu, ' ')
    .trim();
}

function truncateResultPreview(text, byteLimit) {
  const limit = Math.max(16, Math.floor(Number(byteLimit) || RESULT_SUMMARY_DEFAULT_BYTES));
  if (!text || Buffer.byteLength(text, 'utf8') <= limit) return text;
  const ellipsis = '…';
  const budget = Math.max(1, limit - Buffer.byteLength(ellipsis, 'utf8'));
  let out = '';
  let used = 0;
  for (const ch of text) {
    const size = Buffer.byteLength(ch, 'utf8');
    if (used + size > budget) break;
    out += ch;
    used += size;
  }
  const boundary = Math.max(
    out.lastIndexOf(' '),
    out.lastIndexOf('，'),
    out.lastIndexOf('。'),
    out.lastIndexOf('；'),
    out.lastIndexOf('、'),
    out.lastIndexOf(','),
    out.lastIndexOf('.'),
    out.lastIndexOf(';')
  );
  if (boundary >= Math.floor(out.length * 0.6)) out = out.slice(0, boundary);
  out = out.replace(/[\s，。；、,.;:：]+$/u, '');
  return out ? `${out}${ellipsis}` : '';
}

function cutResultFooter(raw) {
  const lines = String(raw || '').split(/\r?\n/u);
  const index = lines.findIndex((line) => FOOTER_LINE_RE.test(line));
  return (index === -1 ? lines : lines.slice(0, index)).join('\n');
}

function pickResultLead(raw) {
  const text = cutResultFooter(stripDeliverableFooter(raw));
  const picked = [];
  for (const line of text.split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (!trimmed || HORIZONTAL_RULE_LINE_RE.test(trimmed) || FENCE_LINE_RE.test(trimmed)) continue;
    if (HEADING_LINE_RE.test(trimmed)) continue;
    const plain = stripMarkdownPreview(trimmed);
    if (plain.length <= 1 || STATUS_LINE_RE.test(plain)) continue;
    picked.push(trimmed);
    if (picked.length >= 2) break;
  }
  if (picked.length > 0) return stripMarkdownPreview(picked.join(' '));
  return stripMarkdownPreview(
    text
      .split(/\r?\n/u)
      .filter((line) => !STATUS_LINE_RE.test(stripMarkdownPreview(line)))
      .join('\n')
  );
}

/**
 * Lead summary of a settled job's result file: cached by file stamp, reading at
 * most the first 4 KiB and only until the machine footer, so a board poll never re-reads it.
 */
function readResultLead(file, size) {
  const readSize = Math.min(size, RESULT_SUMMARY_READ_BYTES);
  if (!readSize) return '';
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.allocUnsafe(readSize);
    const read = fs.readSync(fd, buf, 0, readSize, 0);
    return pickResultLead(new StringDecoder('utf8').write(buf.subarray(0, read)));
  } finally {
    fs.closeSync(fd);
  }
}

export function readResultSummaryCached(resultFile, byteLimit, snapshot) {
  const lead = readCachedFile(
    resultFile,
    snapshot,
    resultSummaryCache,
    JOB_CACHE_LIMIT,
    readResultLead
  );
  return truncateResultPreview(lead || '', byteLimit);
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
    const plain = stripMarkdownPreview(line);
    if (plain.length > 1) return excerpt(plain, byteLimit).text;
  }
  const collapsed = stripMarkdownPreview(cleaned);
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
    active_tool: source.active_tool
      ? { ...source.active_tool, summary: redactActivity(source.active_tool.summary) }
      : null,
    reconnect_attempt: Number.isFinite(source.reconnect_attempt) ? source.reconnect_attempt : 0,
    usage: source.usage ?? null,
    context_window: source.context_window ?? null,
    failure_certainty: source.failure_certainty ?? null,
    // Advisory loop notice: board rows, the incremental detail and the UI all read the same shape.
    stuck_notice: source.stuck_notice ?? null,
    stall_signal: source.stall_signal ?? null,
    heartbeat_age_seconds:
      source.heartbeat_age_seconds ?? heartbeatAgeSeconds(source.last_event_at),
  };
}

/**
 * A settled job unlinks `progress.json`, so `progress.live_state` cannot be trusted as the final
 * word: the job status (and a staged pause) always wins once the worker stopped running.
 */
export function resolveBoardLiveState(job, status, progress) {
  if (['running', 'attention'].includes(status) && job?.workflow?.phase === 'waiting_approval')
    return 'waiting_approval';
  if (status === 'done') return 'done';
  if (status === 'error' || status === 'crashed') return 'error';
  if (status === 'running') return progress?.live_state || 'initializing';
  return status;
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
      ? redactActivities(progress.recent_activities.slice(-5))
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
  if (receipts.some((item) => item?.status === 'unknown' || item?.outcome_unknown))
    status = 'unknown';
  else if (delivered + failed < receipts.length) status = 'pending';
  const revision = createHash('sha256').update(JSON.stringify(receipts)).digest('hex').slice(0, 16);
  return { count: receipts.length, delivered, failed, status, revision };
}

export function sanitizeProgressDetail(progress) {
  if (!progress || typeof progress !== 'object') return null;
  const latest = extractProgressText(progress);
  const allActs = redactActivities(progress.recent_activities);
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

export function boardDigest(value) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 16);
}

// 只忽略客户端自行计时的字段，正文、进展、审批和回执变化都必须使版本失效。
export function computeBoardEtag(board) {
  const jobs = (board?.jobs || []).map((job) => ({
    ...job,
    elapsed_ms: undefined,
    heartbeat_age_seconds: undefined,
    progress_age_seconds: undefined,
    stale_silence_ms: undefined,
    worker_check: job.worker_check && { ...job.worker_check, checked_at: undefined },
  }));
  return boardDigest({ ...board, updated_at: undefined, etag: undefined, jobs });
}

// Only skip negative lookups for standard progress paths. Never infer changes to existing
// files from the directory mtime: in-place writes need a fresh file stamp on every query.
export function indexMissingProgress(entries) {
  const files = new Map();
  if (entries.length < PROGRESS_BATCH_MIN) return files;
  const groups = new Map();
  for (const { job, entry } of entries) {
    if (!job.progress_file || typeof job.id !== 'string' || !/^[a-zA-Z0-9_-]+$/u.test(job.id)) {
      continue;
    }
    const dir = `${entry.trajectory_dir}${path.sep}jobs`;
    if (job.progress_file !== `${dir}${path.sep}${job.id}.progress.json`) continue;
    if (!groups.has(dir)) groups.set(dir, []);
    groups.get(dir).push(job);
  }
  for (const [dir, jobs] of groups) {
    if (jobs.length < PROGRESS_BATCH_MIN) continue;
    try {
      const names = new Set(fs.readdirSync(dir).map((name) => name.toUpperCase()));
      for (const job of jobs) {
        if (!names.has(`${job.id}.progress.json`.toUpperCase())) files.set(job.progress_file, null);
      }
    } catch {
      // A directory may not be listable even when individual files are readable.
    }
  }
  return files;
}

export function boardFileStamp(file, files = new Map()) {
  if (!file) return null;
  if (!files.has(file)) files.set(file, fileInfo(file, false));
  return files.get(file)?.stamp;
}

export function readBoardSummary(snapshot, build) {
  if (!snapshot) return build();
  const { key, stamp } = snapshot;
  let cached = jobSummaryCache.get(key);
  if (cached?.stamp !== stamp) {
    const value = build();
    // Rows with a ticking elapsed time or heartbeat still need their per-read projection.
    if (!snapshot.valid || !Date.parse(value.finished_at || '') || value.last_event_at) {
      return value;
    }
    cached = { stamp, value };
  }
  // Callers enrich and mutate returned rows, including nested recovery and thread fields.
  return structuredClone(remember(jobSummaryCache, key, cached, JOB_CACHE_LIMIT));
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
export function guardStaleBusy(item, job, { thresholdMs, now = Date.now() } = {}) {
  if (!item || !job || item.status !== 'running') return item;
  return Object.assign(item, progressHealth(job, item, now, thresholdMs));
}

/** Incremental job detail: compact status + only the events appended since `requestedOffset`. */
export function buildIncrementalJobDetail({
  workspace,
  jobId,
  item,
  progress,
  eventsFile,
  requestedOffset,
  rawJob,
}) {
  const timeline = readJobEventTimeline(eventsFile, { byteOffset: requestedOffset });
  let size = null;
  try {
    size = fs.statSync(eventsFile).size;
  } catch {}
  if (rawJob && resolveCoreBackend() !== 'js') {
    const result = invokeNativeReadonlyQuery('query.detail', {
      workspace,
      trajectory: item.trajectory_id,
      now: new Date().toISOString(),
      entries: [{ job: rawJob, inspection: { status: item.status }, events_size: size }],
      detail: { id: jobId, since_offset: requestedOffset, timeline_only: true },
    });
    // Keep the host's byte-offset timeline and compact, already redacted live projection.
    if (result) return { ...result, job: item, progress, timeline };
  }
  return {
    ok: true,
    workspace,
    job_id: jobId,
    incremental: true,
    // A rotated/shrunk events file or a settled job needs one full snapshot from the client.
    full_refresh_required: (size !== null && size < requestedOffset) || item.status !== 'running',
    job: item,
    progress,
    timeline,
  };
}
