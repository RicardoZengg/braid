import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { normalizeHostId } from './host-registry.mjs';

export { normalizeHostId };

const MAX_CACHE_ENTRIES = 400;
const AGGREGATE_TTL_MS = 15000;
const SAFE_ID_RE = /^[a-zA-Z0-9._:@-]{1,160}$/u;

const fileTitleCache = new Map();
let aggregateDshCache = { file: '', mtimeMs: 0, at: 0, map: new Map() };
let DatabaseSyncCtor;

export function loadDatabaseSync() {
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

export function resolveCodexHome(codexHome = null) {
  return codexHome || process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
}

export function listCodexStateDbs(home) {
  let entries;
  try {
    entries = fs.readdirSync(home, { withFileTypes: true });
  } catch {
    return [];
  }
  const dbs = [];
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const match = /^state(?:_(\d+))?\.sqlite$/u.exec(entry.name);
    if (!match) continue;
    const full = path.join(home, entry.name);
    let mtimeMs = 0;
    try {
      mtimeMs = fs.statSync(full).mtimeMs;
    } catch {}
    dbs.push({ path: full, version: match[1] ? Number(match[1]) : 0, mtimeMs });
  }
  dbs.sort((a, b) => b.version - a.version || b.mtimeMs - a.mtimeMs);
  return dbs.map((item) => item.path);
}

export function openCodexStateDbReadOnly(dbPath, DatabaseSync) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout=1000;');
  } catch (error) {
    try {
      db.close();
    } catch {}
    throw error;
  }
  return db;
}

// A rollout dir that never existed is normal (ENOENT); any other read failure must fail safe.
export function hasCodexRolloutFile(sessionId, home) {
  const suffix = `-${sessionId}.jsonl`;
  for (const dir of ['sessions', 'archived_sessions']) {
    const root = path.join(home, dir);
    let entries;
    try {
      entries = fs.readdirSync(root, { recursive: true, encoding: 'utf8' });
    } catch (error) {
      if (error?.code === 'ENOENT') continue;
      return { exists: false, error: true };
    }
    for (const entry of entries) {
      const base = path.basename(entry);
      if (base.startsWith('rollout-') && base.endsWith(suffix)) {
        return { exists: true, error: false };
      }
    }
  }
  return { exists: false, error: false };
}

export function isSafeSessionId(raw) {
  if (typeof raw !== 'string') return false;
  const s = raw.trim();
  if (!s || s === '.' || s === '..' || s.includes('..')) return false;
  return SAFE_ID_RE.test(s);
}

export function isJobVisibleToHost(job, currentHost) {
  const scopedHost = normalizeHostId(currentHost);
  if (!scopedHost) return true;
  const host = normalizeHostId(job?.root_caller?.host || job?.caller_host || null);
  return !host || host === 'cli' || host === scopedHost;
}

export function makeParentSessionKey(host, sessionId) {
  const h = normalizeHostId(host);
  const sid = typeof sessionId === 'string' ? sessionId.trim() : '';
  if (h && sid) return `${h}:${sid}`;
  if (h === 'cli') return '__cli__';
  if (h) return `__unidentified:${h}__`;
  if (sid) return `unknown:${sid}`;
  return '__legacy__';
}

function defaultDshHome() {
  return process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
}

function defaultAgyDir() {
  return process.env.ANTIGRAVITY_APP_DATA_DIR || path.join(os.homedir(), '.gemini', 'antigravity');
}

function pushUtf8Bytes(bytes, str) {
  for (const b of Buffer.from(str, 'utf8')) bytes.push(b);
}

function consumePbtxtEscape(src, idx, bytes) {
  const ch = src[idx];
  if (ch >= '0' && ch <= '7') {
    let oct = ch;
    let end = idx + 1;
    while (end < src.length && oct.length < 3 && src[end] >= '0' && src[end] <= '7') {
      oct += src[end];
      end += 1;
    }
    bytes.push(parseInt(oct, 8) & 0xff);
    return end;
  }
  if ((ch === 'x' || ch === 'X') && /^[0-9a-fA-F]{2}$/u.test(src.slice(idx + 1, idx + 3))) {
    bytes.push(parseInt(src.slice(idx + 1, idx + 3), 16) & 0xff);
    return idx + 3;
  }
  const simple = { n: '\n', r: '\r', t: '\t', '"': '"', "'": "'", '\\': '\\' };
  pushUtf8Bytes(bytes, simple[ch] ?? ch);
  return idx + 1;
}

/**
 * Decode protobuf text-format `title: "..."` (supporting adjacent string literals,
 * raw UTF-8, and octal byte escapes `\ooo` representing UTF-8 byte sequences).
 */
export function decodePbtxtTitle(text) {
  const src = String(text || '');
  const m = /(?:^|[\s{,])title\s*:\s*/u.exec(src);
  if (!m) return null;
  let pos = m.index + m[0].length;
  const bytes = [];
  let foundQuote = false;
  while (pos < src.length) {
    while (pos < src.length && /\s/u.test(src[pos])) pos += 1;
    const quote = src[pos];
    if (quote !== '"' && quote !== "'") break;
    foundQuote = true;
    pos += 1;
    let closed = false;
    while (pos < src.length) {
      const ch = src[pos];
      if (ch === '\\' && pos + 1 < src.length) {
        pos = consumePbtxtEscape(src, pos + 1, bytes);
        continue;
      }
      if (ch === quote) {
        pos += 1;
        closed = true;
        break;
      }
      pushUtf8Bytes(bytes, ch);
      pos += 1;
    }
    if (!closed) return null;
  }
  if (!foundQuote) return null;
  const decoded = Buffer.from(bytes).toString('utf8').replace(/\s+/gu, ' ').trim();
  return decoded ? decoded.slice(0, 160) : null;
}

function readCachedFile(filePath, parser, fresh) {
  let stat;
  try {
    stat = fs.statSync(filePath);
  } catch {
    fileTitleCache.delete(filePath);
    return null;
  }
  if (!fresh) {
    const hit = fileTitleCache.get(filePath);
    if (hit && hit.mtimeMs === stat.mtimeMs && hit.size === stat.size) return hit.value;
  }
  let value;
  try {
    value = parser(fs.readFileSync(filePath, 'utf8'));
  } catch {
    value = null;
  }
  if (fileTitleCache.size >= MAX_CACHE_ENTRIES) fileTitleCache.clear();
  fileTitleCache.set(filePath, { mtimeMs: stat.mtimeMs, size: stat.size, value });
  return value;
}

function cleanTitle(raw) {
  if (typeof raw !== 'string') return null;
  const s = raw.replace(/\s+/gu, ' ').trim();
  return s ? s.slice(0, 160) : null;
}

function readDshSingleSessionTitle(sessionId, dshHome, fresh) {
  if (!isSafeSessionId(sessionId)) return null;
  const file = path.join(dshHome, 'storages', 'session_projcache', 'sessions', `${sessionId}.json`);
  return readCachedFile(
    file,
    (raw) => {
      const data = JSON.parse(raw);
      return cleanTitle(data?.record?.rows?.title?.val);
    },
    fresh
  );
}

function loadDshAggregateMap(dshHome, fresh) {
  const file = path.join(dshHome, 'storages', 'session_projcache.json');
  const now = Date.now();
  let stat;
  try {
    stat = fs.statSync(file);
  } catch {
    return new Map();
  }
  if (
    !fresh &&
    aggregateDshCache.file === file &&
    aggregateDshCache.mtimeMs === stat.mtimeMs &&
    now - aggregateDshCache.at < AGGREGATE_TTL_MS
  ) {
    return aggregateDshCache.map;
  }
  const map = new Map();
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    const sessions = parsed?.tables?.sessions;
    if (sessions && typeof sessions === 'object') {
      for (const [sid, entry] of Object.entries(sessions)) {
        const title = cleanTitle(entry?.rows?.title?.val);
        if (title) map.set(sid, title);
      }
    }
  } catch {}
  aggregateDshCache = { file, mtimeMs: stat.mtimeMs, at: now, map };
  return map;
}

function readAgyAnnotationTitle(sessionId, agyDir, fresh) {
  if (!isSafeSessionId(sessionId)) return null;
  const file = path.join(agyDir, 'annotations', `${sessionId}.pbtxt`);
  return readCachedFile(file, decodePbtxtTitle, fresh);
}

function parseCodexSessionIndex(raw) {
  const titles = new Map();
  // Codex 重命名时追加记录，末行写入中也应保留之前的有效标题。
  for (const line of raw.split('\n')) {
    if (!line) continue;
    try {
      const row = JSON.parse(line);
      const title = cleanTitle(row?.thread_name);
      if (title && typeof row.id === 'string') titles.set(row.id, title);
    } catch {}
  }
  return titles;
}

function pickLiveTitle(liveTitles, host, sessionId) {
  if (!liveTitles || typeof liveTitles !== 'object') return null;
  const namespaced = host ? cleanTitle(liveTitles[`${host}:${sessionId}`]) : null;
  if (namespaced) return namespaced;
  return cleanTitle(liveTitles[sessionId]);
}

function probeDshSessionTitle(host, sid, ctx) {
  const perFile = readDshSingleSessionTitle(sid, ctx.dshHome, ctx.fresh);
  if (perFile) {
    return {
      title: perFile,
      source: 'dsh_projcache',
      host: host || 'dsh',
      session_id: sid,
      has_title: true,
    };
  }
  const agg = ctx.getDshAgg().get(sid) || null;
  if (agg) {
    return {
      title: agg,
      source: 'dsh_projcache_agg',
      host: host || 'dsh',
      session_id: sid,
      has_title: true,
    };
  }
  return null;
}

function probeCodexSessionTitle(host, sid, ctx) {
  const title = ctx.getCodexTitles().get(sid);
  return title ? { title, source: 'codex_index', host, session_id: sid, has_title: true } : null;
}

function probeAgySessionTitle(host, sid, ctx) {
  const ann = readAgyAnnotationTitle(sid, ctx.agyDir, ctx.fresh);
  if (!ann) return null;
  return {
    title: ann,
    source: 'agy_annotation',
    host: host || 'agy',
    session_id: sid,
    has_title: true,
  };
}

export const HOST_TITLE_RESOLVERS = Object.freeze({
  agy: probeAgySessionTitle,
  dsh: probeDshSessionTitle,
  codex: probeCodexSessionTitle,
});

const HOSTLESS_TITLE_PROBE_ORDER = Object.freeze(['dsh', 'agy']);

function resolveSingleSession(ref, ctx) {
  const host = normalizeHostId(ref.host);
  const sid = typeof ref.sessionId === 'string' ? ref.sessionId.trim() : '';
  const snap = cleanTitle(ref.titleSnapshot);
  if (!sid) return null;

  const liveHost = host || normalizeHostId(ctx.currentHost);
  const live = pickLiveTitle(ctx.liveTitles, liveHost, sid);
  if (live) {
    return { title: live, source: 'live', host: liveHost, session_id: sid, has_title: true };
  }

  const probeHosts = host
    ? Object.hasOwn(HOST_TITLE_RESOLVERS, host)
      ? [host]
      : []
    : HOSTLESS_TITLE_PROBE_ORDER;
  for (const probeHost of probeHosts) {
    const hit = HOST_TITLE_RESOLVERS[probeHost](host, sid, ctx);
    if (hit) return hit;
  }

  if (snap) return { title: snap, source: 'snapshot', host, session_id: sid, has_title: true };
  return { title: null, source: 'none', host, session_id: sid, has_title: false };
}

function recordResolvedSession(byKey, flat, key, resolved) {
  byKey[key] = resolved;
  const resolvedKey = makeParentSessionKey(resolved.host, resolved.session_id);
  if (resolvedKey !== key && !byKey[resolvedKey]?.has_title) {
    byKey[resolvedKey] = resolved;
  }
  if (!resolved.title) return;
  flat[key] = resolved.title;
  if (resolvedKey !== key && !flat[resolvedKey]) flat[resolvedKey] = resolved.title;
  if (!flat[resolved.session_id]) flat[resolved.session_id] = resolved.title;
}

function pushJobSessionRefs(job, refs) {
  const rc = job.root_caller && typeof job.root_caller === 'object' ? job.root_caller : null;
  const host = rc?.host || job.caller_host || null;
  const sid = rc?.session_id || job.caller_session_id || null;
  const snap = rc?.title_snapshot || job.caller_session_title || null;
  if (sid) refs.push({ host, sessionId: sid, titleSnapshot: snap });
  if (job.caller_session_id && job.caller_session_id !== sid) {
    refs.push({
      host: job.caller_host || host,
      sessionId: job.caller_session_id,
      titleSnapshot: job.caller_session_title || null,
    });
  }
}

export function extractSessionRefsFromJobs(jobs) {
  const refs = [];
  for (const job of Array.isArray(jobs) ? jobs : []) {
    if (job && typeof job === 'object') pushJobSessionRefs(job, refs);
  }
  return refs;
}

export function resolveHostSessions(
  refs,
  {
    liveTitles = {},
    dshHome = defaultDshHome(),
    agyDir = defaultAgyDir(),
    codexHome = resolveCodexHome(),
    fresh = false,
    currentHost = null,
  } = {}
) {
  const byKey = {};
  const flat = {};
  let aggLoaded = null;
  let codexTitles;
  const ctx = {
    liveTitles,
    dshHome,
    agyDir,
    fresh: Boolean(fresh),
    currentHost: normalizeHostId(currentHost),
    getCodexTitles() {
      const file = path.join(codexHome, 'session_index.jsonl');
      codexTitles ??= readCachedFile(file, parseCodexSessionIndex, fresh) || new Map();
      return codexTitles;
    },
    getDshAgg() {
      if (!aggLoaded) aggLoaded = loadDshAggregateMap(dshHome, Boolean(fresh));
      return aggLoaded;
    },
  };
  for (const ref of Array.isArray(refs) ? refs : []) {
    if (!ref || !ref.sessionId) continue;
    const key = makeParentSessionKey(ref.host, ref.sessionId);
    if (byKey[key] && byKey[key].has_title) continue;
    const resolved = resolveSingleSession(ref, ctx);
    if (!resolved) continue;
    recordResolvedSession(byKey, flat, key, resolved);
  }
  return { byKey, flat };
}

export function clearHostSessionsCache() {
  fileTitleCache.clear();
  aggregateDshCache = { file: '', mtimeMs: 0, at: 0, map: new Map() };
}
