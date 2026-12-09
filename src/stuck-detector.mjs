/* Lightweight, memory-only loop detector over completed tool calls (OpenHands-inspired).

   It only ever *reports* a notice: nothing here stops a job, downgrades its status or touches
   `state.json`. A detector that cannot see a tool's output degrades to silence instead of
   guessing, so a driver without output plumbing can never produce a false positive. */

const SNIPPET_MAX = 160;
const TOOL_MAX = 60;
const DEFAULT_WINDOW = 12;
const PING_PONG_TAIL = 6;
const MAX_SEEN_KEYS = 512;

/** One comparable form for tool names, inputs and outputs: separators, whitespace, length. */
export function normalizeSnippet(text) {
  // MCP arguments and results arrive as objects: `String()` would collapse every distinct one
  // into `[object Object]` and fake a repeated_result loop.
  let raw = text;
  if (raw !== null && typeof raw === 'object') {
    try {
      raw = JSON.stringify(raw);
    } catch {
      raw = String(raw);
    }
  }
  return String(raw ?? '')
    .replace(/\\/gu, '/')
    .replace(/\s+/gu, ' ')
    .trim()
    .slice(0, SNIPPET_MAX);
}

function toEntry({ status, tool, inputPreview, outputPreview }) {
  const name = normalizeSnippet(tool);
  const output = normalizeSnippet(outputPreview);
  return {
    status,
    name,
    actionKey: `${name}|${normalizeSnippet(inputPreview)}`,
    outcomeKey: `${status}|${output}`,
    hasOutput: Boolean(output),
  };
}

const sameCall = (a, b) => a.actionKey === b.actionKey && a.outcomeKey === b.outcomeKey;

/** Trailing run length of identical calls that satisfy `ok`, or 0 below `min`. */
function repeatedRun(window, min, ok) {
  if (window.length < min || !ok(window[window.length - 1])) return 0;
  let count = 1;
  for (let i = window.length - 2; i >= 0; i -= 1) {
    if (!ok(window[i]) || !sameCall(window[i], window[i + 1])) break;
    count += 1;
  }
  return count >= min ? count : 0;
}

/** `ABABAB` in the tail: two calls alternating with a real outcome on every step. */
function isPingPong(window) {
  const tail = window.slice(-PING_PONG_TAIL);
  if (tail.length < PING_PONG_TAIL) return false;
  if (!tail.every((entry) => entry.hasOutput || entry.status === 'error')) return false;
  const keys = tail.map((entry) => `${entry.actionKey}|${entry.outcomeKey}`);
  return (
    keys[0] === keys[2] &&
    keys[2] === keys[4] &&
    keys[1] === keys[3] &&
    keys[3] === keys[5] &&
    keys[0] !== keys[1]
  );
}

function detectPattern(window) {
  // A repeated failure is the most specific signal, so it wins over a repeated result.
  const errors = repeatedRun(window, 3, (entry) => entry.status === 'error');
  if (errors) return { pattern: 'repeated_error', count: errors };
  const results = repeatedRun(window, 4, (entry) => entry.hasOutput);
  if (results) return { pattern: 'repeated_result', count: results };
  if (isPingPong(window)) return { pattern: 'ping_pong', count: PING_PONG_TAIL };
  return null;
}

/**
 * Bounded ring window + completion de-dupe. `snapshot()` is the only state a caller may persist,
 * and it stays a small, bounded object: the raw input/output previews never leave this module.
 */
export function createStuckDetector({ windowSize = DEFAULT_WINDOW } = {}) {
  const size =
    Number.isFinite(windowSize) && windowSize > 0 ? Math.floor(windowSize) : DEFAULT_WINDOW;
  const window = [];
  const seenKeys = new Set();
  let stuck = null;

  const clear = () => {
    stuck = null;
  };

  const recordToolCompletion = (params = {}) => {
    const { key, status } = params;
    if (status !== 'done' && status !== 'error') return stuck;
    const dedupe = key === undefined || key === null ? '' : String(key);
    if (dedupe) {
      if (seenKeys.has(dedupe)) return stuck;
      seenKeys.add(dedupe);
      // De-dupe is a memory guard, not the detector: drop the oldest key, never grow forever.
      if (seenKeys.size > MAX_SEEN_KEYS) seenKeys.delete(seenKeys.values().next().value);
    }
    const entry = toEntry(params);
    window.push(entry);
    if (window.length > size) window.shift();
    const hit = detectPattern(window);
    // A changed result or a new action is real progress: any notice must clear itself.
    if (!hit) {
      stuck = null;
      return stuck;
    }
    stuck =
      stuck && stuck.pattern === hit.pattern
        ? { ...stuck, count: hit.count }
        : {
            pattern: hit.pattern,
            count: hit.count,
            tool: entry.name.slice(0, TOOL_MAX),
            detected_at: new Date().toISOString(),
          };
    return stuck;
  };

  return {
    recordToolCompletion,
    clear,
    snapshot: () => (stuck ? { ...stuck } : null),
  };
}
