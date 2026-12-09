// Shared reconnect tolerance: every target harness retries transient stream failures in its own
// dialect, and a retry is not a failure unless the turn never completes.

const TRANSIENT_RE =
  /reconnect|retrying|retry|overloaded|rate limit|429|502|503|529|ECONNRESET|ETIMEDOUT|socket hang up|temporarily unavailable|stream disconnected/iu;

const RECONNECT_TYPES = new Set(['reconnecting', 'retry', 'reconnect', 'retrying']);
const RECONNECT_STATUSES = new Set(['reconnecting', 'retrying']);
const TRANSIENT_EVENT_TYPES = new Set(['error', 'status', 'system']);

/** True when `text` reads like a transient stream/network/rate-limit retry notice. */
export function isTransientReconnectMessage(text) {
  return typeof text === 'string' && text.length > 0 && TRANSIENT_RE.test(text);
}

function messageOf(event) {
  if (!event || typeof event !== 'object') return '';
  for (const key of ['message', 'error', 'detail', 'data', 'text', 'reason']) {
    const value = event[key];
    if (typeof value === 'string' && value) return value;
    if (value && typeof value === 'object' && typeof value.message === 'string') {
      return value.message;
    }
  }
  return '';
}

function numericAttempt(event) {
  for (const key of ['attempt', 'retry_attempt', 'retryCount', 'retry_count']) {
    const value = Number(event?.[key]);
    if (Number.isFinite(value) && value > 0) return Math.floor(value);
  }
  return null;
}

// `(attempt 2)` and `3/5` are the two counter spellings the harnesses print.
function textAttempt(text) {
  const paren = /\(attempt\s+(\d+)/iu.exec(text);
  if (paren) return Number(paren[1]);
  const ratio = /\b(\d{1,3})\s*\/\s*(\d{1,3})\b/u.exec(text);
  if (ratio && Number(ratio[1]) <= Number(ratio[2])) return Number(ratio[1]);
  return null;
}

/** Retry counter carried by `event`, else one more than `fallbackAttempt`. */
export function extractReconnectAttempt(event, fallbackAttempt = 0) {
  const base =
    Number.isFinite(fallbackAttempt) && fallbackAttempt > 0 ? Math.floor(fallbackAttempt) : 0;
  const explicit = numericAttempt(event) ?? textAttempt(messageOf(event));
  return explicit !== null && explicit > 0 ? explicit : base + 1;
}

/** True when `event` is a transient retry/reconnect signal rather than a terminal failure. */
export function isTransientReconnectEvent(event) {
  if (!event || typeof event !== 'object') return false;
  if (event.retryable === true) return true;
  const type = String(event.type || '').toLowerCase();
  if (RECONNECT_TYPES.has(type)) return true;
  if (RECONNECT_STATUSES.has(String(event.status || '').toLowerCase())) return true;
  if (!TRANSIENT_EVENT_TYPES.has(type)) return false;
  return isTransientReconnectMessage(messageOf(event));
}
