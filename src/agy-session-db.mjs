// AGY CLI official telemetry from its local SQLite conversation DB. Zero runtime dependencies:
// `node:sqlite` is loaded lazily (Node >= 22.5) and a compact protobuf wire reader decodes the
// stored generation metadata. Any missing DB / unavailable sqlite yields `null`, never a throw.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const CACHE_LIMIT = 64;
const STEP_LIMIT = 60;
const CONVERSATION_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/u;
let DatabaseSyncCtor;

function loadDatabaseSync() {
  if (DatabaseSyncCtor !== undefined) return DatabaseSyncCtor;
  DatabaseSyncCtor = null;
  try {
    DatabaseSyncCtor = process.getBuiltinModule?.('node:sqlite')?.DatabaseSync || null;
  } catch {}
  if (!DatabaseSyncCtor) {
    try {
      DatabaseSyncCtor = createRequire(import.meta.url)('node:sqlite').DatabaseSync;
    } catch {}
  }
  return DatabaseSyncCtor;
}

function appDataCandidates(explicitDir) {
  const candidates = [];
  if (typeof explicitDir === 'string' && explicitDir.trim()) candidates.push(explicitDir.trim());
  candidates.push(path.join(os.homedir(), '.gemini', 'antigravity-cli'));
  candidates.push(
    process.env.ANTIGRAVITY_APP_DATA_DIR || path.join(os.homedir(), '.gemini', 'antigravity')
  );
  return candidates;
}

function findConversationDb(conversationId, appDataDir) {
  for (const dir of appDataCandidates(appDataDir)) {
    const file = path.join(dir, 'conversations', `${conversationId}.db`);
    try {
      if (fs.statSync(file).isFile()) return file;
    } catch {}
  }
  return null;
}

function dbStamp(dbPath) {
  return [dbPath, `${dbPath}-wal`]
    .map((file) => {
      try {
        const stat = fs.statSync(file);
        return `${stat.mtimeMs}:${stat.size}`;
      } catch {
        return '-';
      }
    })
    .join('|');
}

function remember(cache, key, value) {
  cache.delete(key);
  cache.set(key, value);
  while (cache.size > CACHE_LIMIT) cache.delete(cache.keys().next().value);
}

// --- Protobuf wire reader (varint + length-delimited fields, unknown wire types rejected) ---
function fields(bytes) {
  const data = Buffer.from(bytes || []);
  const result = new Map();
  let offset = 0;
  const varint = () => {
    let value = 0n;
    for (let shift = 0n; shift < 70n && offset < data.length; shift += 7n) {
      const byte = data[offset++];
      value |= BigInt(byte & 127) << shift;
      if (!(byte & 128)) return value;
    }
    throw new Error('Invalid protobuf varint');
  };
  while (offset < data.length) {
    const key = Number(varint());
    const number = key >>> 3;
    const wire = key & 7;
    if (!number) throw new Error('Invalid protobuf field');
    let value;
    if (wire === 0) {
      value = Number(BigInt.asIntN(64, varint()));
    } else if (wire === 1 || wire === 2 || wire === 5) {
      const length = wire === 2 ? Number(varint()) : wire === 1 ? 8 : 4;
      if (length < 0 || offset + length > data.length) throw new Error('Truncated protobuf');
      value = data.subarray(offset, offset + length);
      offset += length;
    } else {
      throw new Error('Unsupported protobuf wire type');
    }
    if (!result.has(number)) result.set(number, []);
    result.get(number).push(value);
  }
  return result;
}

function first(map, number, fallback = null) {
  return map.get(number)?.[0] ?? fallback;
}

function nested(map, number) {
  const value = first(map, number);
  return value && typeof value !== 'number' ? fields(value) : new Map();
}

function string(map, number) {
  const value = first(map, number);
  return value && typeof value !== 'number' ? Buffer.from(value).toString('utf8') : '';
}

function milliseconds(bytes) {
  const value = Buffer.from(bytes || []);
  if (value.length === 0) return null;
  const map = fields(value);
  return first(map, 1, 0) * 1000 + first(map, 2, 0) / 1e6;
}

function decodeGeneration(bytes) {
  const generation = fields(bytes);
  const chat = nested(generation, 1);
  const usage = nested(chat, 4);
  const start = nested(chat, 9);
  const context = nested(start, 10);
  const breakdown = nested(context, 3);
  const usedTokens = first(context, 1, 0);
  const limitTokens = first(context, 4, 0);
  const categories =
    usedTokens > 0
      ? (breakdown.get(1) || [])
          .map((groupBytes) => {
            if (typeof groupBytes === 'number') return null;
            const group = fields(groupBytes);
            return { label: string(group, 1), tokens: first(group, 4, 0) };
          })
          .filter((category) => category && category.tokens > 0)
      : [];
  return {
    inputTokens: first(usage, 2, 0),
    outputTokens: first(usage, 3, 0),
    cacheReadTokens: first(usage, 5, 0),
    thinkingTokens: first(usage, 9, 0),
    ttftMs: milliseconds(first(chat, 11)),
    streamingMs: milliseconds(first(chat, 12)),
    context: usedTokens > 0 && limitTokens > 0 ? { usedTokens, limitTokens, categories } : null,
  };
}

function cacheHitPct(cached, input) {
  if (!(input > 0)) return null;
  return Math.round(Math.min(100, (cached / input) * 100) * 10) / 10;
}

function tokPerSecond(output, durationMs) {
  return durationMs > 0 ? Math.round((output / (durationMs / 1000)) * 10) / 10 : null;
}

function buildStep(generation, index) {
  return {
    step: index + 1,
    input_tokens: generation.inputTokens,
    cached_tokens: generation.cacheReadTokens,
    output_tokens: generation.outputTokens,
    cache_hit_pct: cacheHitPct(generation.cacheReadTokens, generation.inputTokens),
    ttft_ms: generation.ttftMs,
    duration_ms: generation.streamingMs,
    tok_per_s: tokPerSecond(generation.outputTokens, generation.streamingMs),
  };
}

function buildContextWindow(generation) {
  const context = generation.context;
  if (!context) return null;
  const cached = Math.min(context.usedTokens, generation.cacheReadTokens || 0);
  const ratio = context.usedTokens / context.limitTokens;
  return {
    used_tokens: context.usedTokens,
    cached_tokens: cached,
    uncached_tokens: Math.max(0, context.usedTokens - cached),
    limit_tokens: context.limitTokens,
    percent: Math.min(100, Math.round(ratio * 1000) / 10),
    suggest_handoff: ratio >= 0.8,
    categories: context.categories,
    source: 'agy_db',
  };
}

function roundMs(value) {
  return Number.isFinite(value) ? Math.round(value) : null;
}

function buildTiming(generations) {
  let modelMs = 0;
  let ttftSum = 0;
  let ttftSamples = 0;
  for (const generation of generations) {
    const ttft = generation.ttftMs;
    const streaming = generation.streamingMs;
    if (Number.isFinite(ttft)) {
      modelMs += ttft;
      ttftSum += ttft;
      ttftSamples += 1;
    }
    if (Number.isFinite(streaming)) modelMs += streaming;
  }
  return {
    model_ms: roundMs(modelMs) || 0,
    ttft_ms: ttftSamples > 0 ? roundMs(ttftSum / ttftSamples) : null,
    has_timing: ttftSamples > 0 || modelMs > 0,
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

function summarizeGenerations(generations) {
  const usage = {
    input_tokens: 0,
    cached_tokens: 0,
    output_tokens: 0,
    thinking_tokens: 0,
    total_tokens: 0,
    input_includes_cache: false,
  };
  for (const generation of generations) {
    usage.input_tokens += generation.inputTokens;
    usage.cached_tokens += generation.cacheReadTokens;
    usage.output_tokens += generation.outputTokens;
    usage.thinking_tokens += generation.thinkingTokens;
  }
  usage.total_tokens = usage.input_tokens + usage.cached_tokens + usage.output_tokens;
  const contextGeneration = generations.filter((generation) => generation.context).at(-1);
  const steps = generations.slice(-STEP_LIMIT).map(buildStep);
  return {
    context_window: contextGeneration ? buildContextWindow(contextGeneration) : null,
    usage,
    step_metrics: steps,
    speed: summarizeSpeed(steps),
    timing_ms: buildTiming(generations),
  };
}

function readGenerations(db) {
  const blobColumn = db
    .prepare('PRAGMA table_info(gen_metadata)')
    .all()
    .map((column) => column.name)
    .find((name) => name === 'data' || name === 'metadata');
  if (!blobColumn) return [];
  let rows;
  try {
    rows = db.prepare(`SELECT idx, ${blobColumn} AS blob FROM gen_metadata ORDER BY idx`).all();
  } catch {
    return [];
  }
  const generations = [];
  for (const row of rows) {
    try {
      generations.push({ index: Number(row.idx) || 0, ...decodeGeneration(row.blob) });
    } catch {}
  }
  return generations;
}

const telemetryCache = new Map();

/**
 * Read AGY's official session telemetry for a conversation ID. Returns `null` when sqlite is
 * unavailable, the DB is missing, or the DB holds no decodable generation metadata.
 */
export function readAgySessionTelemetry(conversationId, { appDataDir = null } = {}) {
  if (typeof conversationId !== 'string' || !CONVERSATION_ID_RE.test(conversationId)) return null;
  const dbPath = findConversationDb(conversationId, appDataDir);
  if (!dbPath) return null;
  const DatabaseSync = loadDatabaseSync();
  if (!DatabaseSync) return null;
  const key = `${dbPath}|${dbStamp(dbPath)}`;
  if (telemetryCache.has(key)) {
    const cached = telemetryCache.get(key);
    remember(telemetryCache, key, cached);
    return cached;
  }
  let db;
  let value = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    db.exec('PRAGMA busy_timeout=1000;');
    const generations = readGenerations(db);
    if (generations.length > 0) value = summarizeGenerations(generations);
  } catch {
    value = null;
  } finally {
    try {
      db?.close();
    } catch {}
  }
  remember(telemetryCache, key, value);
  return value;
}
