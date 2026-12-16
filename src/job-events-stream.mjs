import fs from 'node:fs';
import {
  createEventTelemetryState,
  emptyEventTelemetry,
  ingestEventTelemetry,
  summarizeEventTelemetry,
  summarizeToolTiming,
} from './context-window.mjs';
import { extractReconnectAttempt, isTransientReconnectEvent } from './drivers/reconnect-utils.mjs';
import {
  dispatchEvent,
  eventTs,
  normalizeAgyStepUpdate,
  normalizeClaudeEvent,
  normalizeCodexEvent,
  normalizeDshEvent,
  normalizeGenericEvent,
  noteTs,
} from './job-events-normalizers.mjs';

export {
  dispatchEvent,
  normalizeAgyStepUpdate,
  normalizeClaudeEvent,
  normalizeCodexEvent,
  normalizeDshEvent,
  normalizeGenericEvent,
};

const DEFAULT_MAX_ITEMS = 250;

function emptyTimeline() {
  return {
    items: [],
    total_tool_calls: 0,
    total_thinking: 0,
    streaming_text: '',
    byte_offset: 0,
    truncated: false,
    live_state: 'initializing',
    active_tool: null,
    reconnect_attempt: 0,
    last_event_ts: null,
    timing_ms: { tool_ms: 0, tool_samples: 0 },
    telemetry: emptyEventTelemetry(),
  };
}

function createState() {
  return {
    items: [],
    toolIndex: new Map(),
    countedToolIds: new Set(),
    countedThinkingIds: new Set(),
    totalToolCalls: 0,
    totalThinking: 0,
    streamingText: '',
    liveState: 'initializing',
    activeTool: null,
    activeToolId: null,
    reconnectAttempt: 0,
    lastEventTs: null,
    toolTiming: new Map(),
    telemetry: createEventTelemetryState(),
  };
}

function applyReconnectState(event, state) {
  if (!isTransientReconnectEvent(event)) return false;
  state.liveState = 'reconnecting';
  state.activeTool = null;
  state.activeToolId = null;
  state.reconnectAttempt = extractReconnectAttempt(event, state.reconnectAttempt);
  return true;
}

function normalizeEvent(event, state) {
  noteTs(state, eventTs(event));
  // A retry notice is metadata: it must never surface as a fake red `error` timeline item.
  if (applyReconnectState(event, state)) return;
  dispatchEvent(event, state);
}

function readSlice(eventsFile, start) {
  let fd;
  try {
    fd = fs.openSync(eventsFile, 'r');
    const length = fs.fstatSync(fd).size - start;
    if (length <= 0) return '';
    const buf = Buffer.alloc(length);
    const read = fs.readSync(fd, buf, 0, length, start);
    return buf.toString('utf8', 0, read);
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
  }
}

function consumeLines(consumed, state) {
  for (const line of consumed.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let event;
    try {
      event = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (event && typeof event === 'object' && !Array.isArray(event)) {
      ingestEventTelemetry(state.telemetry, event);
      normalizeEvent(event, state);
    }
  }
}

// Incremental timeline state per events file + item cap: resuming from a byte offset would
// otherwise lose the toolIndex mapping and re-parse megabytes on every 350ms/1.5s refresh.
const TIMELINE_CACHE_LIMIT = 8;
const timelineCache = new Map();

function rememberTimeline(cacheKey, entry) {
  timelineCache.delete(cacheKey);
  timelineCache.set(cacheKey, entry);
  while (timelineCache.size > TIMELINE_CACHE_LIMIT) {
    timelineCache.delete(timelineCache.keys().next().value);
  }
}

function cachedTimeline(cacheKey, stat) {
  const cached = timelineCache.get(cacheKey);
  if (!cached) return null;
  // A truncated/rotated/rewritten file invalidates the state entirely.
  const rotated = Boolean(cached.ino && stat.ino && cached.ino !== stat.ino);
  const shrunk = stat.size < cached.byteOffset;
  const rewritten =
    stat.size === cached.byteOffset && Number(stat.mtimeMs) !== Number(cached.mtimeMs);
  if (rotated || shrunk || rewritten) {
    timelineCache.delete(cacheKey);
    return null;
  }
  return cached;
}

function toolTimingFor(state, requested) {
  return requested === 0 ? summarizeToolTiming(state) : { tool_ms: 0, tool_samples: 0 };
}

/**
 * Normalize a job's `events.jsonl` NDJSON stream into a compact UI timeline.
 * Supports incremental reads via `byteOffset` (partial trailing lines are never consumed).
 */
export function readJobEventTimeline(
  eventsFile,
  { maxItems = DEFAULT_MAX_ITEMS, byteOffset = 0 } = {}
) {
  if (!eventsFile) return emptyTimeline();
  let stat;
  try {
    stat = fs.statSync(eventsFile);
  } catch {
    return emptyTimeline();
  }
  const requested = Math.max(0, Math.floor(Number(byteOffset) || 0));
  const cap = Number.isFinite(maxItems) && maxItems > 0 ? Math.floor(maxItems) : DEFAULT_MAX_ITEMS;
  const cacheKey = `${eventsFile}::${cap}`;
  // Explicit offsets ask for the delta only: caching that suffix would poison later full reads.
  const cached = requested === 0 ? cachedTimeline(cacheKey, stat) : null;
  const start = cached ? cached.byteOffset : requested;
  const state = cached ? cached.state : createState();
  const text = readSlice(eventsFile, start);
  if (text === null) return emptyTimeline();

  // A partial trailing line stays unread so the next call can resume exactly at `byte_offset`.
  const lastNewline = text.lastIndexOf('\n');
  const consumed = lastNewline === -1 ? '' : text.slice(0, lastNewline + 1);
  consumeLines(consumed, state);

  const truncated = state.items.length > cap;
  if (truncated) state.items = state.items.slice(-cap);
  const nextOffset = start + Buffer.byteLength(consumed, 'utf8');
  const wasTruncated = Boolean(cached && cached.truncated);
  const toolTiming = toolTimingFor(state, requested);
  if (requested === 0) {
    rememberTimeline(cacheKey, {
      ino: stat.ino,
      mtimeMs: stat.mtimeMs,
      byteOffset: nextOffset,
      truncated: wasTruncated || truncated,
      state,
    });
  }

  return {
    items: state.items.slice(),
    total_tool_calls: state.totalToolCalls,
    total_thinking: state.totalThinking,
    streaming_text: state.streamingText,
    byte_offset: nextOffset,
    truncated: wasTruncated || truncated,
    live_state: state.liveState,
    active_tool: state.activeTool ? { ...state.activeTool } : null,
    reconnect_attempt: state.reconnectAttempt,
    last_event_ts: state.lastEventTs,
    // A delta read starts a fresh state, so it reports zeros; the client keeps the previous sum.
    timing_ms: toolTiming,
    telemetry: summarizeEventTelemetry(state.telemetry, toolTiming, {
      partial: requested > 0,
    }),
  };
}
