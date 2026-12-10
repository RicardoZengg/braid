import fs from 'node:fs';
import { extractReconnectAttempt, isTransientReconnectEvent } from './drivers/reconnect-utils.mjs';

const THINKING_CAP = 1200;
const TEXT_CAP = 2000;
const PREVIEW_CAP = 320;
const STREAM_TEXT_CAP = 2000;
const ACTIVE_TOOL_NAME_CAP = 80;
const ACTIVE_TOOL_SUMMARY_CAP = 120;
const DEFAULT_MAX_ITEMS = 250;

const DSH_TEXT_TYPES = new Set(['text', 'message', 'assistant_message', 'assistant/message']);
const DSH_TOOL_CALL_TYPES = new Set(['tool_call', 'tool/call']);
const DSH_TOOL_RESULT_TYPES = new Set(['tool_result', 'tool/result']);
const DSH_TERMINAL_TYPES = new Set(['final', 'result']);
const DSH_KNOWN_TYPES = new Set([
  'thinking',
  'session',
  'status',
  'error',
  ...DSH_TEXT_TYPES,
  ...DSH_TOOL_CALL_TYPES,
  ...DSH_TOOL_RESULT_TYPES,
  ...DSH_TERMINAL_TYPES,
]);

const CODEX_ITEM_TYPES = new Set(['item.started', 'item.updated', 'item.completed']);
const CODEX_TOOL_ITEM_TYPES = new Set([
  'command_execution',
  'file_change',
  'mcp_tool_call',
  'collab_tool_call',
  'web_search',
]);
const CODEX_ERROR_STATUSES = new Set(['failed', 'declined', 'errored']);

const GENERIC_TEXT_TYPES = new Set(['text', 'assistant', 'delta', 'agent_response']);
const GENERIC_TOOL_UPDATE_TYPES = new Set(['tool_call_update', 'tool_result']);
const GENERIC_ERROR_STATUSES = new Set(['failed', 'error', 'cancelled', 'canceled']);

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
  };
}

function capText(value, cap, tail = false) {
  const text = typeof value === 'string' ? value : String(value ?? '');
  if (text.length <= cap) return text;
  return tail ? `…${text.slice(text.length - (cap - 1))}` : `${text.slice(0, cap - 1)}…`;
}

function previewValue(value) {
  if (value === undefined || value === null) return '';
  const text = typeof value === 'string' ? value : (JSON.stringify(value) ?? '');
  return capText(text, PREVIEW_CAP);
}

function firstString(...candidates) {
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate) return candidate;
  }
  return null;
}

function eventTs(event) {
  const raw = event?.ts ?? event?.timestamp ?? event?.time;
  return typeof raw === 'string' || typeof raw === 'number' ? raw : null;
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
  };
}

function noteTs(state, ts) {
  if (ts !== null && ts !== undefined) state.lastEventTs = ts;
}

/* Tool runs overlap: a single span is merged before summing so wall time never double-counts. */
function toEpochMs(ts) {
  if (typeof ts === 'number' && Number.isFinite(ts)) return ts;
  if (typeof ts !== 'string') return null;
  const ms = Date.parse(ts);
  return Number.isFinite(ms) ? ms : null;
}

function noteToolTiming(state, id, status, ts) {
  const at = toEpochMs(ts);
  if (at === null) return;
  let timing = state.toolTiming.get(id);
  if (!timing) {
    timing = { start: null, end: null };
    state.toolTiming.set(id, timing);
  }
  if (status === 'running') {
    if (timing.start === null || at < timing.start) timing.start = at;
  } else if (timing.start !== null && timing.end === null) {
    timing.end = at;
  }
}

function genericToolOutput(event) {
  return previewValue(event.rawOutput ?? event.error ?? event.output ?? event.content);
}

function summarizeToolTiming(state) {
  const spans = [];
  for (const timing of state.toolTiming.values()) {
    if (timing.start === null || timing.end === null || timing.end < timing.start) continue;
    spans.push([timing.start, timing.end]);
  }
  spans.sort((a, b) => a[0] - b[0]);
  let total = 0;
  let start = null;
  let end = null;
  for (const [spanStart, spanEnd] of spans) {
    if (start === null) {
      start = spanStart;
      end = spanEnd;
    } else if (spanStart <= end) {
      if (spanEnd > end) end = spanEnd;
    } else {
      total += end - start;
      start = spanStart;
      end = spanEnd;
    }
  }
  if (start !== null) total += end - start;
  return { tool_ms: total, tool_samples: spans.length };
}

// States that prove the stream is healthy again: they clear a pending reconnect counter.
const RESUMED_LIVE_STATES = new Set(['thinking', 'tool_running', 'responding', 'done']);

// Leaving `tool_running` for any other state retires the active tool so it never looks stuck.
function leaveToolState(state, nextState) {
  state.liveState = nextState;
  state.activeTool = null;
  state.activeToolId = null;
  if (RESUMED_LIVE_STATES.has(nextState)) state.reconnectAttempt = 0;
}

function syncToolLiveState(state, item) {
  if (item.status === 'running') {
    leaveToolState(state, 'tool_running');
    state.activeToolId = item.id;
    state.activeTool = {
      name: capText(item.tool || 'tool', ACTIVE_TOOL_NAME_CAP),
      summary: capText(item.input_preview || '', ACTIVE_TOOL_SUMMARY_CAP),
    };
    return;
  }
  if (state.activeToolId !== null && state.activeToolId === item.id) {
    leaveToolState(state, 'thinking');
  }
}

function pushThinking(state, text, ts) {
  state.items.push({ kind: 'thinking', text: capText(text, THINKING_CAP), ts });
  state.totalThinking += 1;
  noteTs(state, ts);
  leaveToolState(state, 'thinking');
}

function pushText(state, text, ts) {
  state.items.push({ kind: 'text', text: capText(text, TEXT_CAP), ts });
  state.streamingText = capText(text, STREAM_TEXT_CAP, true);
  noteTs(state, ts);
  leaveToolState(state, 'responding');
}

function pushError(state, text, ts) {
  state.items.push({ kind: 'error', text: capText(text, TEXT_CAP), ts });
  noteTs(state, ts);
  leaveToolState(state, 'error');
}

function upsertTool(state, id, fields, statusTs) {
  let item = state.toolIndex.get(id);
  if (!item) {
    item = {
      kind: 'tool',
      id,
      tool: 'tool',
      status: 'running',
      input_preview: '',
      output_preview: '',
      ts: null,
    };
    state.items.push(item);
    state.toolIndex.set(id, item);
  }
  for (const [key, value] of Object.entries(fields)) {
    if (value !== undefined && value !== null && value !== '') item[key] = value;
  }
  noteToolTiming(state, id, item.status, statusTs ?? fields.ts ?? item.ts);
  syncToolLiveState(state, item);
  return item;
}

function countToolCallOnce(state, id) {
  if (state.countedToolIds.has(id)) return;
  state.countedToolIds.add(id);
  state.totalToolCalls += 1;
}

function appendTextDelta(state, chunk) {
  const last = state.items[state.items.length - 1];
  if (!last || last.kind !== 'text') return false;
  last.text = capText(last.text + chunk, TEXT_CAP);
  state.streamingText = capText(state.streamingText + chunk, STREAM_TEXT_CAP, true);
  return true;
}

function dshTextPayload(event) {
  const { text, result, response, answer, output, content, data, text_delta } = event;
  return firstString(text, result, response, answer, output, content, data, text_delta);
}

// Grok/AGY text streams carry the incremental chunk in `data`; `text` is only the snapshot.
function dshTextDelta(event, type) {
  if (typeof event.delta === 'string') return event.delta;
  if (typeof event.text_delta === 'string') return event.text_delta;
  if (type === 'text' && typeof event.data === 'string') return event.data;
  return null;
}

function normalizeDshEvent(event, state) {
  const type = event.type;
  const ts = eventTs(event);
  if (type === 'thinking') pushThinking(state, dshTextPayload(event) || '', ts);
  else if (DSH_TEXT_TYPES.has(type)) {
    const delta = dshTextDelta(event, type);
    const full = delta !== null ? delta : dshTextPayload(event);
    if (full !== null) {
      if (delta === null || !appendTextDelta(state, full)) {
        pushText(state, full, ts);
      }
    }
  } else if (DSH_TOOL_CALL_TYPES.has(type) || DSH_TOOL_RESULT_TYPES.has(type)) {
    normalizeDshTool(event, state, ts);
  } else if (DSH_TERMINAL_TYPES.has(type)) {
    const final = dshTextPayload(event);
    if (final) state.streamingText = capText(final, STREAM_TEXT_CAP, true);
    leaveToolState(state, event.is_error || event.error ? 'error' : 'done');
  } else if (type === 'error') {
    pushError(
      state,
      firstString(event.message, event.error, event.error?.message, event.data) || 'error',
      ts
    );
  }
}

function normalizeDshTool(event, state, ts) {
  const id = event.callId || event.id || event.toolCallId || 'dsh_tool';
  if (DSH_TOOL_CALL_TYPES.has(event.type)) {
    upsertTool(state, id, {
      tool: event.name || event.tool || event.toolName || 'tool',
      status: 'running',
      input_preview: previewValue(
        event.input ?? event.rawInput ?? event.args ?? event.arguments ?? event.parameters
      ),
      ts,
    });
    countToolCallOnce(state, id);
    return;
  }
  const isError = Boolean(event.isError || event.is_error || event.error);
  upsertTool(
    state,
    id,
    {
      status: isError ? 'error' : 'done',
      output_preview: previewValue(
        event.error ?? event.output ?? event.rawOutput ?? event.result ?? event.content
      ),
    },
    ts
  );
  countToolCallOnce(state, id);
}

function codexToolLabel(item) {
  if (item.type === 'mcp_tool_call') {
    return item.server && item.tool ? `mcp:${item.server}/${item.tool}` : 'mcp_tool_call';
  }
  if (item.type === 'collab_tool_call') return `collab:${item.tool || 'call'}`;
  return item.type;
}

function codexToolInput(item) {
  if (Array.isArray(item.changes) && item.changes.length > 0) {
    return item.changes.map((c) => `${c.kind || 'edit'} ${c.path}`).join(', ');
  }
  return item.command ?? item.arguments ?? item.prompt ?? item.query;
}

function codexToolOutput(item) {
  const out = item.aggregated_output ?? item.error ?? item.result;
  const hasOutput = out !== undefined && out !== null && out !== '';
  const exit = item.exit_code ?? null;
  // A non-zero exit is evidence: appending it keeps the code from vanishing behind the output.
  if (exit !== null && exit !== 0) return hasOutput ? `${out}\n[exit ${exit}]` : `exit ${exit}`;
  if (hasOutput) return out;
  return exit !== null ? `exit ${exit}` : undefined;
}

function codexToolStatus(type, item) {
  if (CODEX_ERROR_STATUSES.has(item.status)) return 'error';
  const completed = type === 'item.completed' || item.status === 'completed';
  if (!completed) return 'running';
  return typeof item.exit_code === 'number' && item.exit_code !== 0 ? 'error' : 'done';
}

function normalizeCodexEvent(event, state) {
  const item = event.item;
  if (!item || typeof item !== 'object') return;
  const id = item.id || 'item';
  const ts = eventTs(item) ?? eventTs(event);
  if (item.type === 'reasoning') {
    if (state.countedThinkingIds.has(id)) return;
    state.countedThinkingIds.add(id);
    pushThinking(state, firstString(item.text, item.summary, item.content) || '', ts);
    return;
  }
  if (item.type === 'agent_message') {
    pushText(state, firstString(item.text, item.message) || '', ts);
    return;
  }
  if (!CODEX_TOOL_ITEM_TYPES.has(item.type)) return;
  upsertTool(state, id, {
    tool: codexToolLabel(item),
    status: codexToolStatus(event.type, item),
    input_preview: previewValue(codexToolInput(item)),
    output_preview: previewValue(codexToolOutput(item)),
    ts,
  });
  countToolCallOnce(state, id);
}

function normalizeClaudeEvent(event, state) {
  const blocks = event?.message?.content;
  if (!Array.isArray(blocks)) return;
  const ts = eventTs(event);
  if (event.type === 'assistant') {
    for (const block of blocks) normalizeClaudeAssistantBlock(block, state, ts);
    return;
  }
  for (const block of blocks) normalizeClaudeToolResult(block, state, ts);
}

function normalizeClaudeAssistantBlock(block, state, ts) {
  if (!block || typeof block !== 'object') return;
  if (block.type === 'thinking') {
    pushThinking(state, firstString(block.thinking, block.text) || '', ts);
  } else if (block.type === 'text') {
    pushText(state, firstString(block.text) || '', ts);
  } else if (block.type === 'tool_use') {
    const id = block.id || 'tool';
    upsertTool(state, id, {
      tool: block.name || 'tool',
      status: 'running',
      input_preview: previewValue(block.input),
      ts,
    });
    countToolCallOnce(state, id);
  }
}

function normalizeClaudeToolResult(block, state, ts) {
  if (block?.type !== 'tool_result') return;
  const id = block.tool_use_id || 'tool_result';
  upsertTool(
    state,
    id,
    {
      status: block.is_error ? 'error' : 'done',
      output_preview: previewValue(block.content),
    },
    ts
  );
  countToolCallOnce(state, id);
}

function genericToolStatus(event) {
  const raw = String(event?.status || '').toLowerCase();
  if (GENERIC_ERROR_STATUSES.has(raw)) return 'error';
  if (event?.is_error || event?.isError || event?.error) return 'error';
  // `in_progress` and unknown statuses stay running; only a terminal status finishes the tool.
  if (raw === 'completed' || raw === 'done') return 'done';
  return 'running';
}

function normalizeGenericText(event, state, type, ts) {
  const chunk = firstString(event.delta, event.text_delta, event.text, event.data) || '';
  const isDelta = Boolean(event.delta || event.text_delta || type === 'delta');
  if (!isDelta || !appendTextDelta(state, chunk)) pushText(state, chunk, ts);
}

function normalizeGenericTool(event, state, type, ts) {
  const id = event.toolCallId || event.id || event.tool_call_id || 'tool';
  if (type === 'tool_call' || event.step_type === 'tool') {
    upsertTool(state, id, {
      tool: event.toolName || event.name || event.tool || event.tool_name || 'tool',
      status: 'running',
      input_preview: previewValue(
        event.rawInput ?? event.input ?? event.arguments ?? event.args ?? event.parameters
      ),
      ts,
    });
  } else {
    upsertTool(
      state,
      id,
      {
        status: genericToolStatus(event),
        output_preview: genericToolOutput(event),
      },
      ts
    );
  }
  countToolCallOnce(state, id);
}

function normalizeGenericEvent(event, state) {
  const type = event.type || event.event || null;
  const ts = eventTs(event);
  const isThinking = type === 'thinking' || type === 'reasoning' || event.step_type === 'thinking';
  const isText = GENERIC_TEXT_TYPES.has(type) || event.step_type === 'agent_response';
  const isTool =
    type === 'tool_call' || event.step_type === 'tool' || GENERIC_TOOL_UPDATE_TYPES.has(type);
  if (isThinking) {
    pushThinking(state, firstString(event.text, event.thinking, event.content) || '', ts);
  } else if (type === 'error') {
    pushError(state, firstString(event.message, event.error, event.error?.message) || 'error', ts);
  } else if (isText) {
    normalizeGenericText(event, state, type, ts);
  } else if (isTool) {
    normalizeGenericTool(event, state, type, ts);
  }
}

function agyToolStep(su, info) {
  const errVal = info.error ?? su.error;
  const failed = Boolean(errVal) || /ERROR|FAIL/iu.test(String(su.state || ''));
  const label = su.tool_name || info.name || null;
  return {
    // Omit an unknown label: a DONE update must not downgrade a known tool name back to "tool".
    ...(label ? { tool: label } : {}),
    status: failed ? 'error' : su.state === 'DONE' ? 'done' : 'running',
    input_preview: previewValue(info.parameters),
    output_preview: previewValue(errVal ?? info.output),
  };
}

function normalizeAgyStepUpdate(event, state) {
  const su = event?.step_update;
  if (!su || typeof su !== 'object') return;
  const ts = eventTs(su) ?? eventTs(event);
  const stepType = su.step_type;
  if (stepType === 'tool') {
    const info = su.tool_info && typeof su.tool_info === 'object' ? su.tool_info : {};
    const id = `agy:${su.step_index ?? su.step_name ?? 'step'}`;
    upsertTool(state, id, { ...agyToolStep(su, info), ts });
    countToolCallOnce(state, id);
    return;
  }
  const chunk = firstString(su.text_delta, su.text, su.content);
  if (!chunk) return;
  if (stepType === 'thinking') pushThinking(state, chunk, ts);
  else if (!appendTextDelta(state, chunk)) pushText(state, chunk, ts);
}

function dispatchEvent(event, state) {
  markTerminalLiveState(event, state);
  if (event?.event === 'step_update') return normalizeAgyStepUpdate(event, state);
  const type = event?.type;
  if (type === 'assistant' || type === 'user') return normalizeClaudeEvent(event, state);
  if (CODEX_ITEM_TYPES.has(type)) return normalizeCodexEvent(event, state);
  if (DSH_KNOWN_TYPES.has(type)) return normalizeDshEvent(event, state);
  return normalizeGenericEvent(event, state);
}

/** Every driver has its own terminal spelling; all of them mean the same `done`. */
function markTerminalLiveState(event, state) {
  if (event?.event === 'result') {
    const result = event.result;
    if (result && typeof result === 'object' && result.status !== 'ERROR' && !result.error) {
      leaveToolState(state, 'done');
    }
    return;
  }
  const type = event?.type;
  if (type === 'turn.completed') {
    leaveToolState(state, 'done');
    return;
  }
  if (type === 'result') {
    if (!event.is_error && !event.error) leaveToolState(state, 'done');
    return;
  }
  if (type === 'end' && event.stopReason === 'end_turn' && !event.error) {
    leaveToolState(state, 'done');
  }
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
    if (event && typeof event === 'object' && !Array.isArray(event)) normalizeEvent(event, state);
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
    timing_ms: toolTimingFor(state, requested),
  };
}
