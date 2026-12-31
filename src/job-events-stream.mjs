import { emptyEventTelemetry } from './context-window.mjs';
import { tryReadNativeTimeline } from './native-core.mjs';

export {
  dispatchEvent,
  normalizeAgyStepUpdate,
  normalizeClaudeEvent,
  normalizeCodexEvent,
  normalizeDshEvent,
  normalizeGenericEvent,
} from './job-events-normalizers.mjs';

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

/**
 * Normalize a job's `events.jsonl` NDJSON stream into a compact UI timeline.
 * Supports incremental reads via `byteOffset` (partial trailing lines are never consumed).
 */
export function readJobEventTimeline(eventsFile, options = {}) {
  if (!eventsFile) return emptyTimeline();
  const { maxItems = DEFAULT_MAX_ITEMS, byteOffset = 0 } = options;
  return tryReadNativeTimeline(eventsFile, maxItems, byteOffset, options);
}
