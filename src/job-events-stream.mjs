import fs from 'node:fs';

const THINKING_CAP = 1200;
const TEXT_CAP = 2000;
const PREVIEW_CAP = 320;
const STREAM_TEXT_CAP = 2000;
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
  };
}

function pushThinking(state, text, ts) {
  state.items.push({ kind: 'thinking', text: capText(text, THINKING_CAP), ts });
  state.totalThinking += 1;
}

function pushText(state, text, ts) {
  state.items.push({ kind: 'text', text: capText(text, TEXT_CAP), ts });
  state.streamingText = capText(text, STREAM_TEXT_CAP, true);
}

function pushError(state, text, ts) {
  state.items.push({ kind: 'error', text: capText(text, TEXT_CAP), ts });
}

function upsertTool(state, id, fields) {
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
  const { text, result, response, answer, output, content } = event;
  return firstString(text, result, response, answer, output, content);
}

function normalizeDshTool(event, state, ts) {
  const id = event.callId || event.id || event.toolCallId || 'dsh_tool';
  if (DSH_TOOL_CALL_TYPES.has(event.type)) {
    upsertTool(state, id, {
      tool: event.name || event.tool || event.toolName || 'tool',
      status: 'running',
      input_preview: previewValue(event.input ?? event.args ?? event.arguments),
      ts,
    });
    return;
  }
  const isError = Boolean(event.isError || event.is_error || event.error);
  upsertTool(state, id, {
    status: isError ? 'error' : 'done',
    output_preview: previewValue(event.error ?? event.output ?? event.result ?? event.content),
  });
  state.totalToolCalls += 1;
}

function normalizeDshEvent(event, state) {
  const type = event.type;
  const ts = eventTs(event);
  if (type === 'thinking') pushThinking(state, dshTextPayload(event) || '', ts);
  else if (DSH_TEXT_TYPES.has(type)) {
    const full = typeof event.delta === 'string' ? event.delta : dshTextPayload(event);
    if (full !== null) {
      if (typeof event.delta !== 'string' || !appendTextDelta(state, full)) {
        pushText(state, full, ts);
      }
    }
  } else if (DSH_TOOL_CALL_TYPES.has(type) || DSH_TOOL_RESULT_TYPES.has(type)) {
    normalizeDshTool(event, state, ts);
  } else if (DSH_TERMINAL_TYPES.has(type)) {
    const final = dshTextPayload(event);
    if (final) state.streamingText = capText(final, STREAM_TEXT_CAP, true);
  } else if (type === 'error') {
    pushError(state, firstString(event.message, event.error, event.error?.message) || 'error', ts);
  }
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
  if (out !== undefined && out !== null) return out;
  return item.exit_code != null ? `exit ${item.exit_code}` : undefined;
}

function codexToolStatus(type, item) {
  if (CODEX_ERROR_STATUSES.has(item.status)) return 'error';
  if (type === 'item.completed' || item.status === 'completed') return 'done';
  return 'running';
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
    for (const block of blocks) {
      if (!block || typeof block !== 'object') continue;
      if (block.type === 'thinking') {
        pushThinking(state, firstString(block.thinking, block.text) || '', ts);
      } else if (block.type === 'text') {
        pushText(state, firstString(block.text) || '', ts);
      } else if (block.type === 'tool_use') {
        upsertTool(state, block.id || 'tool', {
          tool: block.name || 'tool',
          status: 'running',
          input_preview: previewValue(block.input),
          ts,
        });
      }
    }
    return;
  }
  for (const block of blocks) {
    if (block?.type !== 'tool_result') continue;
    upsertTool(state, block.tool_use_id || 'tool_result', {
      status: block.is_error ? 'error' : 'done',
      output_preview: previewValue(block.content),
    });
    state.totalToolCalls += 1;
  }
}

function genericToolStatus(event) {
  const raw = String(event?.status || '').toLowerCase();
  if (GENERIC_ERROR_STATUSES.has(raw)) return 'error';
  if (event?.is_error || event?.isError || event?.error) return 'error';
  return 'done';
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
    upsertTool(state, id, {
      status: genericToolStatus(event),
      output_preview: previewValue(event.rawOutput ?? event.error ?? event.output ?? event.content),
    });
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

function normalizeEvent(event, state) {
  const type = event?.type;
  if (type === 'assistant' || type === 'user') return normalizeClaudeEvent(event, state);
  if (CODEX_ITEM_TYPES.has(type)) return normalizeCodexEvent(event, state);
  if (DSH_KNOWN_TYPES.has(type)) return normalizeDshEvent(event, state);
  return normalizeGenericEvent(event, state);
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

/**
 * Normalize a job's `events.jsonl` NDJSON stream into a compact UI timeline.
 * Supports incremental reads via `byteOffset` (partial trailing lines are never consumed).
 */
export function readJobEventTimeline(
  eventsFile,
  { maxItems = DEFAULT_MAX_ITEMS, byteOffset = 0 } = {}
) {
  if (!eventsFile) return emptyTimeline();
  const start = Math.max(0, Math.floor(Number(byteOffset) || 0));
  const text = readSlice(eventsFile, start);
  if (text === null) return emptyTimeline();

  const cap = Number.isFinite(maxItems) && maxItems > 0 ? Math.floor(maxItems) : DEFAULT_MAX_ITEMS;
  const state = createState();
  // A partial trailing line stays unread so the next call can resume exactly at `byte_offset`.
  const lastNewline = text.lastIndexOf('\n');
  const consumed = lastNewline === -1 ? '' : text.slice(0, lastNewline + 1);
  consumeLines(consumed, state);

  const truncated = state.items.length > cap;
  return {
    items: truncated ? state.items.slice(-cap) : state.items,
    total_tool_calls: state.totalToolCalls,
    total_thinking: state.totalThinking,
    streaming_text: state.streamingText,
    byte_offset: start + Buffer.byteLength(consumed, 'utf8'),
    truncated,
  };
}
