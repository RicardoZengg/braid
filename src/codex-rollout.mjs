// Codex CLI official telemetry: the newest `token_count` record in a rollout file carries both
// the exact per-turn context window (`last_token_usage` + `model_context_window`) and the
// cumulative session total (`total_token_usage`). Parsed once per file revision.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveContextWindowLimit } from './context-window.mjs';

const CACHE_LIMIT = 64;
const STEP_LIMIT = 60;
const MAX_DURATION_MS = 15 * 60 * 1000;
const MISS_TTL_MS = 5_000;
const rolloutCache = new Map();
const lookupCache = new Map();

function remember(cache, key, value) {
  cache.delete(key);
  cache.set(key, value);
  while (cache.size > CACHE_LIMIT) cache.delete(cache.keys().next().value);
}

function safeThreadId(threadId) {
  return (
    typeof threadId === 'string' &&
    threadId.length > 0 &&
    threadId.length <= 128 &&
    !/[/\\\0]/u.test(threadId) &&
    !threadId.includes('..')
  );
}

function codexSessionsRoot(codexHome) {
  const root = codexHome || process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
  return path.join(root, 'sessions');
}

function findRolloutFile(threadId, codexHome) {
  const root = codexSessionsRoot(codexHome);
  const key = `${root}::${threadId}`;
  const cached = lookupCache.get(key);
  if (cached && (cached.path || Date.now() - cached.checkedAt < MISS_TTL_MS)) return cached.path;
  let found = null;
  try {
    for (const entry of fs.readdirSync(root, { recursive: true, encoding: 'utf8' })) {
      const base = path.basename(entry);
      if (base.startsWith('rollout-') && base.endsWith(`-${threadId}.jsonl`)) {
        found = path.join(root, entry);
        break;
      }
    }
  } catch {}
  remember(lookupCache, key, { path: found, checkedAt: Date.now() });
  return found;
}

function toEpochMs(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value !== 'string') return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function tokenCountInfo(event) {
  const payload = event?.payload;
  if (payload?.type === 'token_count' || event?.type === 'token_count') {
    return {
      info: payload?.info ?? event?.info,
      timestamp: event?.timestamp ?? payload?.timestamp,
    };
  }
  return null;
}

function readRolloutSamples(file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
  const samples = [];
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let event;
    try {
      event = JSON.parse(trimmed);
    } catch {
      continue;
    }
    const tokenCount = tokenCountInfo(event);
    if (!tokenCount || !tokenCount.info || typeof tokenCount.info !== 'object') continue;
    samples.push({ ...tokenCount, timestamp: tokenCount.timestamp ?? event.timestamp });
  }
  return samples;
}

function cacheHitPct(cached, input) {
  if (!(input > 0)) return null;
  return Math.round(Math.min(100, (cached / input) * 100) * 10) / 10;
}

function buildStep(sample, previousTs, step) {
  const last = sample.last_token_usage;
  const ts = toEpochMs(sample.timestamp);
  if (!last || !ts) return null;
  const input = Number(last.input_tokens) || 0;
  const cached = Number(last.cached_input_tokens) || 0;
  const output = Number(last.output_tokens) || 0;
  const delta = previousTs !== null && ts > previousTs ? ts - previousTs : null;
  const duration = delta !== null && delta <= MAX_DURATION_MS ? delta : null;
  const rate = duration && duration > 0 ? Math.round((output / (duration / 1000)) * 10) / 10 : null;
  return {
    step,
    ts: sample.timestamp,
    input_tokens: input,
    cached_tokens: cached,
    output_tokens: output,
    cache_hit_pct: cacheHitPct(cached, input),
    duration_ms: duration,
    tok_per_s: rate,
  };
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

function buildContext(sample, model) {
  const last = sample.last_token_usage;
  if (!last) return null;
  const used = Number(last.input_tokens) || 0;
  if (used <= 0) return null;
  const cached = Math.min(used, Number(last.cached_input_tokens) || 0);
  const limit = Number(sample.model_context_window) || resolveContextWindowLimit('codex', model);
  if (!limit) return null;
  const ratio = used / limit;
  return {
    used_tokens: used,
    cached_tokens: cached,
    uncached_tokens: Math.max(0, used - cached),
    limit_tokens: limit,
    percent: Math.min(100, Math.round(ratio * 1000) / 10),
    suggest_handoff: ratio >= 0.8,
    source: 'codex_rollout',
  };
}

function buildUsage(sample) {
  const total = sample.total_token_usage;
  if (!total) return null;
  return {
    input_tokens: Number(total.input_tokens) || 0,
    cached_tokens: Number(total.cached_input_tokens) || 0,
    output_tokens: Number(total.output_tokens) || 0,
    reasoning_tokens: Number(total.reasoning_output_tokens) || 0,
    total_tokens: Number(total.total_tokens) || 0,
    input_includes_cache: true,
  };
}

function parseRollout(file, model) {
  const samples = readRolloutSamples(file);
  if (!samples || !samples.length) return null;
  const annotated = samples.map((sample) => {
    const info = sample.info;
    return {
      ...info,
      timestamp: sample.timestamp,
      hasLast: Boolean(info.last_token_usage),
      hasTotal: Boolean(info.total_token_usage),
    };
  });
  const valid = annotated.filter((sample) => sample.hasLast || sample.hasTotal);
  if (!valid.length) return null;

  const steps = [];
  let previousTs = null;
  for (const sample of annotated) {
    const ts = toEpochMs(sample.timestamp);
    const step = buildStep(sample, previousTs, steps.length + 1);
    if (step && (step.input_tokens > 0 || step.output_tokens > 0)) steps.push(step);
    if (ts) previousTs = ts;
  }
  const lastContextSample =
    annotated
      .filter((sample) => sample.hasLast && (Number(sample.last_token_usage.input_tokens) || 0) > 0)
      .at(-1) || null;
  const lastTotalSample = annotated.filter((sample) => sample.hasTotal).at(-1) || null;
  const limitedSteps = steps.slice(-STEP_LIMIT);
  const contextWindow = lastContextSample ? buildContext(lastContextSample, model) : null;
  const usage = lastTotalSample ? buildUsage(lastTotalSample) : null;
  const durations = limitedSteps
    .map((step) => step.duration_ms)
    .filter((value) => Number.isFinite(value) && value > 0);
  return {
    context_window: contextWindow,
    usage,
    step_metrics: limitedSteps,
    speed: summarizeSpeed(limitedSteps),
    timing_ms: {
      model_ms: durations.reduce((sum, value) => sum + value, 0),
      ttft_ms: null,
      has_timing: durations.length > 0,
    },
  };
}

/**
 * Read the official Codex telemetry for a thread. Repeated board polls are one stat call;
 * a missing rollout file or a file without `token_count` records yields `null`.
 */
export function readCodexRolloutTelemetry(threadId, { codexHome = null, model = null } = {}) {
  if (!safeThreadId(threadId)) return null;
  const file = findRolloutFile(threadId, codexHome);
  if (!file) return null;
  let stat;
  try {
    stat = fs.statSync(file);
  } catch {
    return null;
  }
  const key = `${file}|${stat.mtimeMs}|${stat.size}`;
  if (rolloutCache.has(key)) {
    const cached = rolloutCache.get(key);
    remember(rolloutCache, key, cached);
    return cached;
  }
  const value = parseRollout(file, model);
  remember(rolloutCache, key, value);
  return value;
}
