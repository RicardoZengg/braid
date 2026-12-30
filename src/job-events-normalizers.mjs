import { redactActivity } from './observation.mjs';
import { noteToolTiming } from './context-window.mjs';

const THINKING_CAP = 1200;
const TEXT_CAP = 2000;
const PREVIEW_CAP = 320;
const STREAM_TEXT_CAP = 2000;
const ACTIVE_TOOL_NAME_CAP = 80;
const ACTIVE_TOOL_SUMMARY_CAP = 120;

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

// States that prove the stream is healthy again: they clear a pending reconnect counter.
const RESUMED_LIVE_STATES = new Set(['thinking', 'tool_running', 'responding', 'done']);

function capText(value, cap, tail = false) {
  const text = typeof value === 'string' ? value : String(value ?? '');
  if (text.length <= cap) return text;
  return tail ? `…${text.slice(text.length - (cap - 1))}` : `${text.slice(0, cap - 1)}…`;
}

function previewValue(value) {
  if (value === undefined || value === null) return '';
  const text = typeof value === 'string' ? value : (JSON.stringify(value) ?? '');
  return capText(redactActivity(text), PREVIEW_CAP);
}

function firstString(...candidates) {
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate) return candidate;
  }
  return null;
}

export function eventTs(event) {
  const raw = event?.ts ?? event?.timestamp ?? event?.time ?? event?.braid_ts;
  return typeof raw === 'string' || typeof raw === 'number' ? raw : null;
}

export function noteTs(state, ts) {
  if (ts !== null && ts !== undefined) state.lastEventTs = ts;
}

function genericToolOutput(event) {
  return previewValue(event.rawOutput ?? event.error ?? event.output ?? event.content);
}

// Leaving `tool_running` for any other state retires the active tool so it never looks stuck.
function leaveToolState(state, nextState) {
  state.liveState = nextState;
  state.activeTool = null;
  state.activeToolId = null;
  if (RESUMED_LIVE_STATES.has(nextState)) state.reconnectAttempt = 0;
}

function activeToolPreview(item) {
  return {
    name: capText(item.tool || 'tool', ACTIVE_TOOL_NAME_CAP),
    summary: capText(item.input_preview || '', ACTIVE_TOOL_SUMMARY_CAP),
  };
}

function syncToolLiveState(state, item) {
  if (item.status === 'running') {
    leaveToolState(state, 'tool_running');
    state.activeToolId = item.id;
    state.activeTool = activeToolPreview(item);
    return;
  }
  if (state.activeToolId !== null && state.activeToolId === item.id) {
    leaveToolState(state, 'thinking');
  }
}

function retireTool(state, item) {
  // The timing ledger doubles as exact replay evidence, including for untimed calls.
  const timing = state.toolTiming.get(item.id) ?? { start: null, end: null };
  const { name, summary } = activeToolPreview(item);
  // Detach clipped strings: a slice can otherwise pin a much larger input in V8.
  timing.name = name.length < ACTIVE_TOOL_NAME_CAP ? name : copyText(name);
  timing.summary = summary.length < ACTIVE_TOOL_SUMMARY_CAP ? summary : copyText(summary);
  timing.ts = item.ts;
  state.toolTiming.set(item.id, timing);
  state.toolIndex.delete(item.id);
}

function copyText(text) {
  return Buffer.from(text, 'utf16le').toString('utf16le');
}

function pushItem(state, item) {
  state.items.push(item);
  if (state.items.length > state.maxItems) {
    state.truncated = true;
    const oldest = state.items.shift();
    if (oldest.kind === 'tool' && oldest.status !== 'running') retireTool(state, oldest);
  }
}

function pushThinking(state, text, ts) {
  pushItem(state, { kind: 'thinking', text: capText(text, THINKING_CAP), ts });
  state.totalThinking += 1;
  noteTs(state, ts);
  leaveToolState(state, 'thinking');
}

function pushText(state, text, ts) {
  pushItem(state, { kind: 'text', text: capText(text, TEXT_CAP), ts });
  state.streamingText = capText(text, STREAM_TEXT_CAP, true);
  noteTs(state, ts);
  leaveToolState(state, 'responding');
}

function pushError(state, text, ts) {
  pushItem(state, { kind: 'error', text: capText(text, TEXT_CAP), ts });
  noteTs(state, ts);
  leaveToolState(state, 'error');
}

function upsertTool(state, id, fields, statusTs) {
  let item = state.toolIndex.get(id);
  if (!item) {
    const prior = state.toolTiming.get(id);
    item = {
      kind: 'tool',
      id,
      tool: prior?.name ?? 'tool',
      status: 'running',
      input_preview: prior?.summary ?? '',
      output_preview: '',
      ts: prior?.ts ?? null,
    };
    if (!prior) {
      pushItem(state, item);
      // Standalone normalizer callers can supply their own counted-ID set.
      if (!state.countedToolIds?.has(id)) {
        state.countedToolIds?.add(id);
        state.totalToolCalls += 1;
      }
    }
    state.toolIndex.set(id, item);
  }
  for (const [key, value] of Object.entries(fields)) {
    if (value !== undefined && value !== null && value !== '') item[key] = value;
  }
  const ts = statusTs ?? fields.ts ?? item.ts;
  if (ts !== null) {
    noteToolTiming(state, id, item.status, ts);
    state.timingSummary = null;
  }
  syncToolLiveState(state, item);
  if (state.truncated && item.status !== 'running' && state.items.lastIndexOf(item) < 0) {
    retireTool(state, item);
  }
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
}

export function normalizeDshEvent(event, state) {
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

export function normalizeCodexEvent(event, state) {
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
}

export function normalizeClaudeEvent(event, state) {
  const blocks = event?.message?.content;
  if (!Array.isArray(blocks)) return;
  const ts = eventTs(event);
  if (event.type === 'assistant') {
    for (const block of blocks) normalizeClaudeAssistantBlock(block, state, ts);
    return;
  }
  for (const block of blocks) normalizeClaudeToolResult(block, state, ts);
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
}

export function normalizeGenericEvent(event, state) {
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

export function normalizeAgyStepUpdate(event, state) {
  const su = event?.step_update;
  if (!su || typeof su !== 'object') return;
  const ts = eventTs(su) ?? eventTs(event);
  const stepType = su.step_type;
  if (stepType === 'tool') {
    const info = su.tool_info && typeof su.tool_info === 'object' ? su.tool_info : {};
    const id = `agy:${su.step_index ?? su.step_name ?? 'step'}`;
    upsertTool(state, id, { ...agyToolStep(su, info), ts });
    return;
  }
  const chunk = firstString(su.text_delta, su.text, su.content);
  if (!chunk) return;
  if (stepType === 'thinking') pushThinking(state, chunk, ts);
  else if (!appendTextDelta(state, chunk)) pushText(state, chunk, ts);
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

export function dispatchEvent(event, state) {
  markTerminalLiveState(event, state);
  if (event?.event === 'step_update') return normalizeAgyStepUpdate(event, state);
  const type = event?.type;
  if (type === 'assistant' || type === 'user') return normalizeClaudeEvent(event, state);
  if (CODEX_ITEM_TYPES.has(type)) return normalizeCodexEvent(event, state);
  if (DSH_KNOWN_TYPES.has(type)) return normalizeDshEvent(event, state);
  return normalizeGenericEvent(event, state);
}
