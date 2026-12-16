// Context-window watermark and provider-usage accounting. Pure and dependency-free so the
// board, `observe`, drivers, and event streams share one normalization of provider usage shapes.
import { getAgentSpec } from './agent-registry.mjs';
import { estimateUsageCostUsd } from './pricing.mjs';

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
const INCLUDES_CACHE_KEYS = [
  'cached_input_tokens',
  'cachedInputTokens',
  'cache_write_input_tokens',
];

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
const STEP_LIMIT = 60;
const MAX_STEP_DURATION_MS = 15 * 60 * 1000;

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

const TARGET_LIMIT_OVERRIDES = {
  agy: agyLimit,
  codex: codexLimit,
  dsh: dshLimit,
};

/** Context window for `target`/`model`; an explicit `[1m]`/`[500k]` suffix always wins. */
export function resolveContextWindowLimit(target, model) {
  const explicit = suffixLimit(model);
  if (explicit) return explicit;
  const kind = String(target || '').toLowerCase();
  const resolver = TARGET_LIMIT_OVERRIDES[kind];
  if (resolver) return resolver(model);
  return getAgentSpec(kind)?.capabilities?.defaultContextLimit ?? null;
}

function sumOrTotal(sum, total) {
  return sum > 0 ? sum : (total ?? 0);
}

/** Harnesses with cache-write tokens report input separately from cache read/write, so all add. */
function additiveCacheWriteTokens(input, usage, cached) {
  const cacheRead = firstFinite(usage, CACHE_READ_KEYS);
  const cacheWrite = firstFinite(usage, CACHE_WRITE_KEYS);
  const cacheSum =
    cacheRead !== undefined || cacheWrite !== undefined
      ? (cacheRead || 0) + (cacheWrite || 0)
      : cached || 0;
  return (input || 0) + cacheSum;
}

/**
 * Additive harnesses report uncached `input_tokens` next to the cached prefix.
 * Inclusive-cached usage already folds cached input into `input_tokens`, so adding it would
 * double count — unless `cached > input`, which proves `input` cannot already contain the cache.
 */
function resolveUsedTokens(target, usage) {
  const total = firstFinite(usage, TOTAL_KEYS);
  const input = firstFinite(usage, INPUT_KEYS);
  const cached = firstFinite(usage, CACHED_KEYS);
  const accounting = getAgentSpec(target)?.usageAccounting;
  if (accounting?.hasCacheWriteTokens && usage?.input_includes_cache !== true) {
    return sumOrTotal(additiveCacheWriteTokens(input, usage, cached), total);
  }
  if (accounting?.mode === 'additive' && usage?.input_includes_cache !== true) {
    return sumOrTotal((input || 0) + (cached || 0), total);
  }
  if (input === undefined || input <= 0) return total ?? 0;
  if (cached !== undefined && cached > input) return input + cached;
  return input;
}

function tokensIncludeCachedInput(target, usage) {
  if (typeof usage?.input_includes_cache === 'boolean') return usage.input_includes_cache;
  if (INCLUDES_CACHE_KEYS.some((key) => typeof usage?.[key] === 'number')) return true;
  const kind = String(target || '').toLowerCase();
  const accounting = getAgentSpec(kind)?.usageAccounting;
  if (accounting) return accounting.mode === 'inclusive_cached';
  return kind === 'openai';
}

function readCacheTokens(target, usage) {
  const input = firstFinite(usage, INPUT_KEYS);
  const cacheRead = firstFinite(usage, CACHE_READ_KEYS);
  const cacheWrite = firstFinite(usage, CACHE_WRITE_KEYS);
  const generic = firstFinite(usage, CACHED_KEYS);
  let cached = generic ?? 0;
  const hasCacheWrite = Boolean(getAgentSpec(target)?.usageAccounting?.hasCacheWriteTokens);
  // Cache creation is part of the occupied context, but not a cache read.
  if (cacheWrite !== undefined || hasCacheWrite) {
    if (cacheRead !== undefined || cacheWrite !== undefined) {
      cached = (cacheRead || 0) + (cacheWrite || 0);
    }
  }
  return { input, cached, cacheRead: cacheRead ?? generic ?? 0 };
}

function pct(part, whole) {
  if (!(whole > 0)) return null;
  return Math.min(100, Math.round((part / whole) * 1000) / 10);
}

/**
 * Cache/input totals with the exact per-target contract: OpenAI/Codex `input_tokens` already
 * includes cached input; DSH/Claude/AGY report uncached input next to a separate cache count.
 */
export function computeUsageCacheStats({ target, usage } = {}) {
  if (!usage || typeof usage !== 'object') return null;
  const tokens = readCacheTokens(target, usage);
  const reportedTotal = firstFinite(usage, TOTAL_KEYS);
  if (tokens.input === undefined && tokens.cached === 0 && reportedTotal === undefined) {
    return null;
  }
  const output = firstFinite(usage, OUTPUT_KEYS) ?? 0;
  const input = tokens.input ?? 0;
  const includes = tokensIncludeCachedInput(target, usage);
  const cached = Math.min(includes ? input : Number.MAX_SAFE_INTEGER, tokens.cached);
  const uncached = includes ? Math.max(0, input - cached) : input;
  const total = includes ? input + output : input + cached + output;
  const hitRead = tokens.cacheRead ?? cached;
  return {
    input_tokens: input,
    cached_tokens: cached,
    uncached_tokens: uncached,
    output_tokens: output,
    total_tokens: total,
    cache_hit_pct: pct(hitRead, uncached + hitRead),
    input_includes_cache: includes,
  };
}

const EMPTY_STATS = { step_metrics: [], speed: null, timing_ms: null, source: null };

/** Estimated reference cost next to the normalized cache/input totals. */
export function buildUsageStats({ target, model, usage, nativeCostUsd } = {}) {
  const stats = computeUsageCacheStats({ target, usage });
  if (!stats) return null;
  return { ...stats, ...estimateUsageCostUsd({ target, model, usage, nativeCostUsd }) };
}

function pickTelemetry(nativeTelemetry, timelineTelemetry) {
  if (nativeTelemetry) {
    return {
      step_metrics: nativeTelemetry.step_metrics || [],
      speed: nativeTelemetry.speed ?? null,
      timing_ms: nativeTelemetry.timing_ms ?? null,
      source: nativeTelemetry.context_window?.source || null,
    };
  }
  if (timelineTelemetry) {
    return {
      step_metrics: timelineTelemetry.step_metrics || [],
      speed: timelineTelemetry.speed ?? null,
      timing_ms: timelineTelemetry.timing_ms ?? null,
      source: 'events_jsonl',
    };
  }
  return EMPTY_STATS;
}

function mergeTimelineUsage(usage, timelineTelemetry) {
  if (!timelineTelemetry?.usage) return usage;
  if (usage?.context_usage) return usage;
  return {
    ...timelineTelemetry.usage,
    ...(timelineTelemetry.context_usage ? { context_usage: timelineTelemetry.context_usage } : {}),
  };
}

/**
 * One authoritative usage summary for a board item: native official context + cost + bounded
 * step telemetry, with historical `events.jsonl` usage backfill when the job record lacks it.
 */
export function describeUsageTelemetry({
  target,
  model,
  usage = null,
  nativeCostUsd,
  nativeTelemetry = null,
  timelineTelemetry = null,
} = {}) {
  const effectiveUsage = mergeTimelineUsage(usage, timelineTelemetry);
  return {
    usage: effectiveUsage,
    usage_stats: buildUsageStats({ target, model, usage: effectiveUsage, nativeCostUsd }),
    context_window: computeContextWatermark({
      target,
      model,
      usage: effectiveUsage,
      officialContext: nativeTelemetry?.context_window || null,
    }),
    telemetry: pickTelemetry(nativeTelemetry, timelineTelemetry),
  };
}

/** Mutate-in-place variant for a job/item that already carries a usage snapshot. */
export function applyJobUsageTelemetry(item, job, nativeTelemetry, timelineTelemetry) {
  Object.assign(
    item,
    describeUsageTelemetry({
      target: job.target,
      model: job.model,
      usage: item.usage,
      nativeCostUsd: job.native?.total_cost_usd,
      nativeTelemetry,
      timelineTelemetry,
    })
  );
  return item;
}

/** Thread roll-up across turns: each turn contributes its own normalized usage snapshot. */
export function summarizeThreadUsage(turns = []) {
  if (!Array.isArray(turns) || turns.length === 0) return null;
  const totals = {
    turns: turns.length,
    input_tokens: 0,
    cached_tokens: 0,
    uncached_tokens: 0,
    output_tokens: 0,
    total_tokens: 0,
    elapsed_ms: 0,
    cost_usd: 0,
  };
  let costed = false;
  for (const turn of turns) {
    totals.elapsed_ms += Number(turn.elapsed_ms) || 0;
    const stats = turn.usage_stats;
    if (!stats) continue;
    totals.input_tokens += stats.input_tokens;
    totals.cached_tokens += stats.cached_tokens;
    totals.uncached_tokens += stats.uncached_tokens;
    totals.output_tokens += stats.output_tokens;
    totals.total_tokens += stats.total_tokens;
    if (typeof stats.cost_usd === 'number') {
      costed = true;
      totals.cost_usd += stats.cost_usd;
    }
  }
  totals.cost_usd = costed ? Number(totals.cost_usd.toFixed(6)) : null;
  return totals;
}

function officialWatermark(official) {
  if (!official || !(official.used_tokens > 0) || !(official.limit_tokens > 0)) return null;
  const used = official.used_tokens;
  const limit = official.limit_tokens;
  const cached = Math.min(used, official.cached_tokens || 0);
  const ratio = used / limit;
  return {
    used_tokens: used,
    cached_tokens: cached,
    uncached_tokens: official.uncached_tokens ?? Math.max(0, used - cached),
    limit_tokens: limit,
    percent: official.percent ?? Math.min(100, Math.round(ratio * 1000) / 10),
    suggest_handoff: official.suggest_handoff ?? ratio >= 0.8,
    ...(official.categories ? { categories: official.categories } : {}),
    ...(official.source ? { source: official.source } : {}),
  };
}

function stepWatermark(target, model, usage) {
  const current = usage?.context_usage;
  if (!current || typeof current !== 'object') return null;
  const limit =
    firstFinite(usage, ['context_window_limit']) || resolveContextWindowLimit(target, model);
  const used = resolveUsedTokens(target, current);
  if (!(used > 0) || !limit) return null;
  const stats = computeUsageCacheStats({ target, usage: current });
  const ratio = used / limit;
  return {
    used_tokens: used,
    cached_tokens: stats?.cached_tokens || 0,
    uncached_tokens: stats?.uncached_tokens ?? used,
    limit_tokens: limit,
    percent: Math.min(100, Math.round(ratio * 1000) / 10),
    suggest_handoff: ratio >= 0.8,
  };
}

/** `{ used_tokens, cached_tokens, uncached_tokens, limit_tokens, percent, ... }` or `null`. */
export function computeContextWatermark({ target, model, usage, officialContext } = {}) {
  const official = officialWatermark(officialContext);
  if (official) return official;
  const live = stepWatermark(target, model, usage);
  if (live) return live;
  const limit = resolveContextWindowLimit(target, model);
  const used = resolveUsedTokens(target, usage);
  if (!Number.isFinite(used) || used <= 0 || !limit) return null;
  // Harnesses whose terminal usage is cumulative multi-request tokens must never divide that by a
  // single context window; a plain single-turn usage object keeps the legacy watermark.
  const accounting = getAgentSpec(target)?.usageAccounting;
  const looksCumulative = usage?.is_cumulative === true || used > limit * 1.05;
  if (accounting?.rejectCumulativeContext && looksCumulative) return null;
  const ratio = used / limit;
  return {
    used_tokens: used,
    limit_tokens: limit,
    percent: Math.min(100, Math.round(ratio * 1000) / 10),
    suggest_handoff: ratio >= 0.8,
  };
}

// --- Bounded event telemetry -------------------------------------------------------------
export function toEpochMs(ts) {
  if (typeof ts === 'number' && Number.isFinite(ts)) return ts;
  if (typeof ts !== 'string') return null;
  const ms = Date.parse(ts);
  return Number.isFinite(ms) ? ms : null;
}

function eventTimestamp(event) {
  const raw = event?.ts ?? event?.timestamp ?? event?.time ?? event?.braid_ts;
  return typeof raw === 'string' || typeof raw === 'number' ? raw : null;
}

function usageFromEvent(event) {
  if (!event || typeof event !== 'object') return null;
  if (event.type === 'status' && event.phase === 'step_end' && event.usage) return event.usage;
  if (event.type === 'assistant' && event.message?.usage) return event.message.usage;
  if (event.type === 'usage') {
    if (event.usage) return event.usage;
    return normalizeUsageTokens(event) ? event : null;
  }
  return null;
}

function hasUsageTokens(usage) {
  return Boolean(
    usage &&
    typeof usage === 'object' &&
    (firstFinite(usage, INPUT_KEYS) !== undefined ||
      firstFinite(usage, OUTPUT_KEYS) !== undefined ||
      firstFinite(usage, CACHED_KEYS) !== undefined)
  );
}

export function createEventTelemetryState() {
  return { usage: null, contextUsage: null, steps: [], lastTs: null };
}

function buildEventStep(state, usage, ts) {
  const tokens = readCacheTokens(null, usage);
  const includes =
    typeof usage.input_includes_cache === 'boolean'
      ? usage.input_includes_cache
      : tokensIncludeCachedInput(null, usage);
  const at = toEpochMs(ts);
  const delta =
    at !== null && state.lastTs !== null && at > state.lastTs ? at - state.lastTs : null;
  const duration = delta !== null && delta <= MAX_STEP_DURATION_MS ? delta : null;
  const output = firstFinite(usage, OUTPUT_KEYS) ?? 0;
  const input = includes ? (tokens.input ?? 0) : (tokens.input ?? 0) + tokens.cacheRead;
  const hit = pct(tokens.cacheRead, input);
  return {
    tokens,
    includes,
    step: {
      step: state.steps.length + 1,
      ts,
      input_tokens: tokens.input ?? 0,
      cached_tokens: tokens.cached,
      output_tokens: output,
      cache_hit_pct: hit,
      duration_ms: duration,
      tok_per_s:
        duration && duration > 0 ? Math.round((output / (duration / 1000)) * 10) / 10 : null,
    },
    at,
  };
}

/**
 * Fold one already-parsed `events.jsonl` event into bounded telemetry. Never mutates the event:
 * the caller's timeline items and the original stream stay untouched.
 */
export function ingestEventTelemetry(state, event) {
  const usage = usageFromEvent(event);
  if (!hasUsageTokens(usage)) return;
  const ts = eventTimestamp(event);
  const built = buildEventStep(state, usage, ts);
  const { tokens, includes, step, at } = built;
  const input = tokens.input ?? 0;
  const output = step.output_tokens;
  if (!state.usage) {
    state.usage = {
      input_tokens: 0,
      cached_tokens: 0,
      output_tokens: 0,
      total_tokens: 0,
      steps: 0,
    };
  }
  state.usage.input_tokens += input;
  state.usage.cached_tokens += tokens.cached;
  state.usage.output_tokens += output;
  state.usage.total_tokens += includes ? input + output : input + tokens.cached + output;
  state.usage.steps += 1;
  state.contextUsage = {
    input_tokens: input,
    cached_tokens: tokens.cached,
    output_tokens: output,
    ...(includes ? { input_includes_cache: true } : {}),
  };
  state.steps.push(step);
  if (state.steps.length > STEP_LIMIT) state.steps.shift();
  if (at !== null) state.lastTs = at;
}

function summarizeSpeed(steps) {
  const values = steps.map((step) => step.tok_per_s).filter((value) => Number.isFinite(value));
  if (!values.length) return { avg_tps: null, peak_tps: null, latest_tps: null };
  const average = values.reduce((sum, value) => sum + value, 0) / values.length;
  return {
    avg_tps: Math.round(average * 10) / 10,
    peak_tps: Math.max(...values),
    latest_tps: values.at(-1),
  };
}

export function summarizeEventTelemetry(
  state,
  toolTiming = { tool_ms: 0, tool_samples: 0 },
  options = {}
) {
  const steps = state.steps.slice(-STEP_LIMIT);
  const modelMs = steps
    .map((step) => step.duration_ms)
    .filter((value) => Number.isFinite(value) && value > 0)
    .reduce((sum, value) => sum + value, 0);
  return {
    usage: state.usage ? { ...state.usage } : null,
    context_usage: state.contextUsage ? { ...state.contextUsage } : null,
    step_metrics: steps.map((step) => ({ ...step })),
    speed: summarizeSpeed(steps),
    timing_ms: {
      tool_ms: toolTiming.tool_ms,
      tool_samples: toolTiming.tool_samples,
      model_ms: modelMs,
      ttft_ms: null,
      has_timing: modelMs > 0,
    },
    ...(options.partial ? { partial: true } : {}),
  };
}

export function emptyEventTelemetry() {
  return summarizeEventTelemetry(createEventTelemetryState(), { tool_ms: 0, tool_samples: 0 });
}

// --- Tool wall-time (overlapping spans merged before summing) -----------------------------
export function noteToolTiming(state, id, status, ts) {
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

export function summarizeToolTiming(state) {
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
