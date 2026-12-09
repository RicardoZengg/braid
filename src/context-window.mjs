// Context-window watermark: how full a target's context is right now. Pure and dependency-free so
// the board, `observe`, and drivers can all share one normalization of provider usage shapes.

const INPUT_KEYS = ['input_tokens', 'inputTokens', 'prompt_tokens'];
const OUTPUT_KEYS = ['output_tokens', 'outputTokens', 'completion_tokens'];
const CACHED_KEYS = [
  'cached_input_tokens',
  // A live tracker normalizes every provider to `{ input_tokens, output_tokens, cached_tokens }`.
  'cached_tokens',
  'cache_read_input_tokens',
  'cachedTokens',
  'cacheReadTokens',
];
const CACHE_READ_KEYS = ['cache_read_input_tokens', 'cacheReadInputTokens'];
const CACHE_WRITE_KEYS = ['cache_creation_input_tokens', 'cacheCreationInputTokens'];
const TOTAL_KEYS = ['total_tokens', 'totalTokens'];

// `sonnet[1m]` / `opus[500k]`: an explicit context suffix always wins over the family default.
const CONTEXT_SUFFIX_RE = /\[(\d+)([mk])\]/i;

// Anthropic reports the base window; Codex's GPT-5 family ships 272k and gpt-6/5.4+ ship 400k.
const CLAUDE_LIMIT = 200_000;
const AGY_GEMINI_LIMIT = 1_000_000;
const CODEX_LIMIT = 272_000;
const CODEX_LARGE_LIMIT = 400_000;
const CODEX_FALLBACK_LIMIT = 200_000;
// DSH documents 128k; the DeepSeek V4/V4.1 line actually exposes a 1M (1_048_576) window.
const DSH_LIMIT = 128_000;
const DSH_V4_LIMIT = 1_048_576;
const GROK_LIMIT = 256_000;

function firstFinite(source, keys) {
  if (!source || typeof source !== 'object') return undefined;
  for (const key of keys) {
    const value = source[key];
    if (typeof value === 'number' && Number.isFinite(value)) return value;
  }
  return undefined;
}

/** Normalize any provider usage shape into `{ input_tokens?, output_tokens?, cached_tokens? }`. */
export function normalizeUsageTokens(usage) {
  if (!usage || typeof usage !== 'object') return null;
  const out = {};
  const input = firstFinite(usage, INPUT_KEYS);
  const output = firstFinite(usage, OUTPUT_KEYS);
  const cached = firstFinite(usage, CACHED_KEYS);
  if (input !== undefined) out.input_tokens = input;
  if (output !== undefined) out.output_tokens = output;
  if (cached !== undefined) out.cached_tokens = cached;
  return Object.keys(out).length ? out : null;
}

function suffixLimit(model) {
  const match = CONTEXT_SUFFIX_RE.exec(String(model || ''));
  if (!match) return null;
  const unit = match[2].toLowerCase() === 'm' ? 1_000_000 : 1_000;
  return Number(match[1]) * unit;
}

function agyLimit(model) {
  const lower = String(model || '').toLowerCase();
  if (lower.includes('claude')) return CLAUDE_LIMIT;
  return AGY_GEMINI_LIMIT;
}

function codexLimit(model) {
  const lower = String(model || '').toLowerCase();
  if (/gpt-6|gpt-5\.(?:[4-9]|\d{2})/u.test(lower)) return CODEX_LARGE_LIMIT;
  if (/gpt-5|^o\d/u.test(lower)) return CODEX_LIMIT;
  return CODEX_FALLBACK_LIMIT;
}

function dshLimit(model) {
  const lower = String(model || '').toLowerCase();
  return /deepseek-v4|flash/u.test(lower) ? DSH_V4_LIMIT : DSH_LIMIT;
}

const TARGET_LIMITS = {
  claude: () => CLAUDE_LIMIT,
  agy: agyLimit,
  codex: codexLimit,
  dsh: dshLimit,
  grok: () => GROK_LIMIT,
};

/** Context window for `target`/`model`; an explicit `[1m]`/`[500k]` suffix always wins. */
export function resolveContextWindowLimit(target, model) {
  const explicit = suffixLimit(model);
  if (explicit) return explicit;
  const resolver = TARGET_LIMITS[String(target || '').toLowerCase()];
  return resolver ? resolver(model) : null;
}

function sumOrTotal(sum, total) {
  return sum > 0 ? sum : (total ?? 0);
}

/** Anthropic reports `input_tokens` separately from cache read/write, so all three add up. */
function claudeUsedTokens(input, usage, cached) {
  const cacheRead = firstFinite(usage, CACHE_READ_KEYS);
  const cacheWrite = firstFinite(usage, CACHE_WRITE_KEYS);
  const cacheSum =
    cacheRead !== undefined || cacheWrite !== undefined
      ? (cacheRead || 0) + (cacheWrite || 0)
      : cached || 0;
  return (input || 0) + cacheSum;
}

/**
 * Anthropic and DeepSeek/DSH report the uncached `input_tokens` next to the cached prefix.
 * OpenAI-style usage already folds cached input into `input_tokens`, so adding it would double
 * count — unless `cached > input`, which proves `input` cannot already contain the cached part.
 */
function resolveUsedTokens(target, usage) {
  const total = firstFinite(usage, TOTAL_KEYS);
  const input = firstFinite(usage, INPUT_KEYS);
  const cached = firstFinite(usage, CACHED_KEYS);
  const kind = String(target || '').toLowerCase();
  if (kind === 'claude') return sumOrTotal(claudeUsedTokens(input, usage, cached), total);
  if (kind === 'dsh') return sumOrTotal((input || 0) + (cached || 0), total);
  if (input === undefined || input <= 0) return total ?? 0;
  if (cached !== undefined && cached > input) return input + cached;
  return input;
}

/** `{ used_tokens, limit_tokens, percent, suggest_handoff }` or `null` when unknowable. */
export function computeContextWatermark({ target, model, usage } = {}) {
  const limit = resolveContextWindowLimit(target, model);
  const used = resolveUsedTokens(target, usage);
  if (!Number.isFinite(used) || used <= 0 || !limit) return null;
  const ratio = used / limit;
  return {
    used_tokens: used,
    limit_tokens: limit,
    percent: Math.min(100, Math.round(ratio * 1000) / 10),
    suggest_handoff: ratio >= 0.8,
  };
}
