import fs from 'node:fs';
import { StringDecoder } from 'node:string_decoder';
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
import { tryReadNativeTimeline } from './native-core.mjs';

export {
  dispatchEvent,
  normalizeAgyStepUpdate,
  normalizeClaudeEvent,
  normalizeCodexEvent,
  normalizeDshEvent,
  normalizeGenericEvent,
};

const DEFAULT_MAX_ITEMS = 250;
const CHUNK_BYTES = 64 * 1024;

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

function createState(maxItems) {
  return {
    items: [],
    maxItems,
    truncated: false,
    toolIndex: new Map(),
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

function consumeLine(line, state) {
  const trimmed = line.trim();
  if (!trimmed) return;
  let event;
  try {
    event = JSON.parse(trimmed);
  } catch {
    return;
  }
  if (event && typeof event === 'object' && !Array.isArray(event)) {
    ingestEventTelemetry(state.telemetry, event);
    normalizeEvent(event, state);
  }
}

function consumeLines(fd, start, size, state) {
  if (start >= size) return start;
  const buffer = Buffer.allocUnsafe(Math.min(size - start, CHUNK_BYTES));
  const decoder = new StringDecoder('utf8');
  let tail = '';
  let offset = start;
  for (let pos = start; pos < size;) {
    const read = fs.readSync(fd, buffer, 0, Math.min(buffer.length, size - pos), pos);
    if (!read) break;
    const chunk = read === buffer.length ? buffer : buffer.subarray(0, read);
    const text = decoder.write(chunk);
    let from = 0;
    for (let end = text.indexOf('\n'); end !== -1; end = text.indexOf('\n', from)) {
      consumeLine(tail + text.slice(from, end), state);
      tail = '';
      from = end + 1;
    }
    // Count raw bytes even for malformed UTF-8. The next call rereads the unfinished line.
    if (from) offset = pos + chunk.lastIndexOf(10) + 1;
    tail += text.slice(from);
    pos += read;
  }
  return offset;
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
  const shrunk = stat.size < cached.size;
  const rewritten =
    stat.size === cached.size &&
    (stat.mtimeMs !== cached.mtimeMs || stat.ctimeMs !== cached.ctimeMs);
  if (rotated || shrunk || rewritten) {
    timelineCache.delete(cacheKey);
    return null;
  }
  return cached;
}

function toolTimingFor(state, requested) {
  if (requested) return { tool_ms: 0, tool_samples: 0 };
  state.timingSummary ??= summarizeToolTiming(state);
  return { ...state.timingSummary };
}

/**
 * Normalize a job's `events.jsonl` NDJSON stream into a compact UI timeline.
 * Supports incremental reads via `byteOffset` (partial trailing lines are never consumed).
 */
export function readJobEventTimeline(eventsFile, options = {}) {
  const { maxItems = DEFAULT_MAX_ITEMS, byteOffset = 0 } = options;
  const native = tryReadNativeTimeline(eventsFile, maxItems, byteOffset, options);
  if (native !== null) return native;
  if (!eventsFile) return emptyTimeline();
  const requested = Math.max(0, Math.floor(Number(byteOffset) || 0));
  const cap = Number.isFinite(maxItems) && maxItems >= 1 ? Math.floor(maxItems) : DEFAULT_MAX_ITEMS;
  const cacheKey = `${eventsFile}::${cap}`;
  let fd, stat, state, nextOffset;
  try {
    fd = fs.openSync(eventsFile, 'r');
    stat = fs.fstatSync(fd);
    // Explicit offsets ask for the delta only: never reuse or cache that suffix.
    const cached = requested === 0 ? cachedTimeline(cacheKey, stat) : null;
    state = cached?.state ?? createState(cap);
    nextOffset = consumeLines(fd, cached?.byteOffset ?? requested, stat.size, state);
  } catch {
    // A later read can fail after earlier chunks mutated the cached state.
    if (requested === 0) timelineCache.delete(cacheKey);
    return emptyTimeline();
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
  }
  const toolTiming = toolTimingFor(state, requested);
  if (requested === 0) {
    rememberTimeline(cacheKey, {
      ino: stat.ino,
      size: stat.size,
      mtimeMs: stat.mtimeMs,
      ctimeMs: stat.ctimeMs,
      byteOffset: nextOffset,
      state,
    });
  }

  return {
    items: state.items.slice(),
    total_tool_calls: state.totalToolCalls,
    total_thinking: state.totalThinking,
    streaming_text: state.streamingText,
    byte_offset: nextOffset,
    truncated: state.truncated,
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
