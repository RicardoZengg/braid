import fs from 'node:fs';
import path from 'node:path';
import { braidHomeDir, workspaceTrajectoryDir } from './config.mjs';
import { redactSensitiveText } from './guardrails.mjs';
import { normalizeHostId } from './host-registry.mjs';
import { repoRoot } from './job-store.mjs';
import { invokeNativeStateOp } from './native-core.mjs';
import { atomicJSON } from './stream-worker.mjs';
import { readTextRetry, withStateLock } from './state-lock.mjs';

const STATE_VERSION = 1;
const SESSION_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_SESSION_ENTRIES = 256;
const MAX_COOLDOWN_ENTRIES = 128;
const MAX_COOLDOWN_MS = 24 * 60 * 60 * 1000;
const MAX_FAILURES_PER_CHANNEL = 16;
const MAX_REASON_LEN = 240;
const DEFAULT_COOLDOWN = {
  enabled: true,
  failureThreshold: 2,
  windowMs: 900_000,
  durationMs: 300_000,
};
const TRANSIENT_REASON_RE =
  /rate.?limit|too many requests|429|network|timeout|timed out|econnrefused|econnreset|etimedout|epipe|socket/iu;

function parseNonNegativeInt(value) {
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value < 0 || !Number.isInteger(value)) return 0;
    return value > Number.MAX_SAFE_INTEGER ? Number.MAX_SAFE_INTEGER : value;
  }
  const text = String(value ?? '').trim();
  if (!/^\d+$/u.test(text)) return 0;
  const parsed = Number.parseInt(text, 10);
  return Number.isSafeInteger(parsed) ? parsed : Number.MAX_SAFE_INTEGER;
}

/** Depth is the max of the request hint and the env set by Braid's own dispatch boundary. */
export function resolveEffectiveRoutingDepth(requestDepth = 0, env = process.env) {
  return Math.max(parseNonNegativeInt(env?.BRAID_ROUTING_DEPTH), parseNonNegativeInt(requestDepth));
}

function routingStatePath() {
  return path.join(braidHomeDir(), 'routing-state.json');
}

function emptyState() {
  return { version: STATE_VERSION, sessions: {}, cooldowns: {} };
}

function asObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

export function normalizeSessionKey(value) {
  const key = String(value ?? '')
    .trim()
    .slice(0, 160);
  return !key || key === '__proto__' || key === 'constructor' || key === 'prototype'
    ? 'default'
    : key;
}

/** 无会话标识时同一宿主在同一仓库内共用限额，子目录不能另开额度。 */
export function resolveRoutingSession(request, env = process.env) {
  let host = normalizeHostId(request.callerHost) || normalizeHostId(env.BRAID_CALLER_HOST);
  const explicit = request.sessionId?.trim() || request.sessionKey?.trim();
  let id = explicit || env.BRAID_CALLER_SESSION_ID?.trim();
  if (!id && (!host || host === 'agy') && env.ANTIGRAVITY_CONVERSATION_ID?.trim()) {
    id = env.ANTIGRAVITY_CONVERSATION_ID.trim();
    host = 'agy';
  }
  if (id) return { host, id, key: normalizeSessionKey(id), scope: explicit ? 'explicit' : 'host' };
  const root = repoRoot(request.cwd || process.cwd());
  const workspace = path.basename(workspaceTrajectoryDir(root)).slice(-16);
  return {
    host,
    id: null,
    key: `workspace:${workspace}:${host || 'cli'}`,
    scope: 'host_workspace',
  };
}

function sanitizeCooldownReason(reason, fallback = null) {
  const raw = typeof reason === 'string' && reason.trim() ? reason : fallback;
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const cleaned = redactSensitiveText(raw).replace(/\s+/gu, ' ').trim().slice(0, MAX_REASON_LEN);
  return cleaned || null;
}

function normalizeCooldownConfig(raw) {
  const cfg = asObject(raw);
  return {
    enabled: cfg.enabled !== false,
    failureThreshold:
      Number.isInteger(cfg.failureThreshold) &&
      cfg.failureThreshold >= 1 &&
      cfg.failureThreshold <= 10
        ? cfg.failureThreshold
        : DEFAULT_COOLDOWN.failureThreshold,
    windowMs:
      Number.isInteger(cfg.windowMs) && cfg.windowMs > 0
        ? Math.min(cfg.windowMs, MAX_COOLDOWN_MS)
        : DEFAULT_COOLDOWN.windowMs,
    durationMs:
      Number.isInteger(cfg.durationMs) && cfg.durationMs > 0
        ? Math.min(cfg.durationMs, MAX_COOLDOWN_MS)
        : DEFAULT_COOLDOWN.durationMs,
  };
}

export function routingChannelKey(target, model) {
  const t = String(target ?? '')
    .trim()
    .toLowerCase();
  const m = typeof model === 'string' ? model.trim() : '';
  return `${t}::${m.toLowerCase() === 'inherit' ? '' : m}`;
}

function parseChannelKey(key) {
  const index = key.indexOf('::');
  return index < 0
    ? { target: key, model: '' }
    : { target: key.slice(0, index), model: key.slice(index + 2) };
}

function readRawState() {
  const file = routingStatePath();
  if (!fs.existsSync(file)) return emptyState();
  try {
    const parsed = JSON.parse(readTextRetry(file));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return emptyState();
    return {
      version: STATE_VERSION,
      sessions: asObject(parsed.sessions),
      cooldowns: asObject(parsed.cooldowns),
    };
  } catch {
    return emptyState();
  }
}

function pruneSessions(raw, now) {
  const entries = Object.entries(asObject(raw))
    .map(([key, entry]) => [key, asObject(entry)])
    .filter(
      ([, entry]) => Number.isFinite(entry.updated_at) && entry.updated_at > now - SESSION_TTL_MS
    )
    .sort((a, b) => b[1].updated_at - a[1].updated_at);
  const sessions = {};
  for (const [key, entry] of entries.slice(0, MAX_SESSION_ENTRIES)) {
    sessions[key] = {
      count: Number.isInteger(entry.count) && entry.count > 0 ? entry.count : 0,
      updated_at: entry.updated_at,
    };
  }
  return sessions;
}

function pruneCooldowns(raw, now, { activeOnly = false } = {}) {
  const entries = Object.entries(asObject(raw))
    .map(([key, entry]) => [key, asObject(entry)])
    .filter(([, entry]) => {
      if (!Number.isFinite(entry.cooled_until)) return false;
      if (activeOnly) return entry.cooled_until > now;
      return entry.cooled_until === 0 || entry.cooled_until > now;
    })
    .sort((a, b) => (b[1].updated_at || 0) - (a[1].updated_at || 0));
  const cooldowns = {};
  for (const [key, entry] of entries.slice(0, MAX_COOLDOWN_ENTRIES)) {
    cooldowns[key] = {
      failures: Array.isArray(entry.failures)
        ? entry.failures.filter((ts) => Number.isFinite(ts)).slice(-MAX_FAILURES_PER_CHANNEL)
        : [],
      cooled_until: entry.cooled_until,
      last_reason: sanitizeCooldownReason(entry.last_reason),
      updated_at: Number.isFinite(entry.updated_at) ? entry.updated_at : now,
    };
  }
  return cooldowns;
}

/** Read-only snapshot with expired sessions/cooldowns filtered out; never writes. */
export function readRoutingState({ now = Date.now() } = {}) {
  const raw = readRawState();
  return {
    version: STATE_VERSION,
    sessions: pruneSessions(raw.sessions, now),
    cooldowns: pruneCooldowns(raw.cooldowns, now, { activeOnly: true }),
  };
}

export function getActiveCooldowns({ now = Date.now() } = {}) {
  const state = readRoutingState({ now });
  return Object.entries(state.cooldowns)
    .filter(([, entry]) => entry.cooled_until > now)
    .map(([key, entry]) => ({
      ...parseChannelKey(key),
      key,
      failures: entry.failures.length,
      cooled_until: entry.cooled_until,
      last_reason: entry.last_reason,
      updated_at: entry.updated_at,
    }));
}

export function isChannelCooledDown(target, model, { now = Date.now(), state = null } = {}) {
  const source = state && typeof state === 'object' ? state : readRoutingState({ now });
  const entry = asObject(source.cooldowns)[routingChannelKey(target, model)];
  return Boolean(entry && Number.isFinite(entry.cooled_until) && entry.cooled_until > now);
}

function writeState(file, state, now) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  atomicJSON(file, {
    version: STATE_VERSION,
    sessions: pruneSessions(state.sessions, now),
    cooldowns: pruneCooldowns(state.cooldowns, now),
  });
}

/** Record one terminal channel outcome; done clears, errors accumulate into a short cooldown. */
export function recordChannelOutcome({
  target,
  model = null,
  status = 'error',
  reason = null,
  cooldownConfig = null,
  now = Date.now(),
} = {}) {
  const key = routingChannelKey(target, model);
  if (!key || key === '::') return { ok: false, reason: 'invalid_target' };
  const cfg = normalizeCooldownConfig(cooldownConfig);
  const file = routingStatePath();
  const channel = parseChannelKey(key);
  const native = invokeNativeStateOp('routing_cooldown', {
    home: path.dirname(path.resolve(file)),
    ...channel,
    status,
    reason: sanitizeCooldownReason(reason, status),
    config: cfg,
    now,
  });
  if (native) return native;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  let outcome = { ok: true, active: false, cooled_until: 0 };
  withStateLock(`${file}.lock`, () => {
    const state = readRawState();
    const sessions = pruneSessions(state.sessions, now);
    const cooldowns = pruneCooldowns(state.cooldowns, now);
    if (status === 'done') {
      delete cooldowns[key];
    } else if (
      cfg.enabled &&
      (status === 'error' || status === 'timeout' || TRANSIENT_REASON_RE.test(String(reason ?? '')))
    ) {
      const previous = asObject(cooldowns[key]);
      const failures = (Array.isArray(previous.failures) ? previous.failures : []).filter(
        (ts) => Number.isFinite(ts) && ts >= now - cfg.windowMs
      );
      failures.push(now);
      const cap = Math.max(cfg.failureThreshold, MAX_FAILURES_PER_CHANNEL);
      const boundedFailures = failures.slice(-cap);
      const cooledUntil =
        boundedFailures.length >= cfg.failureThreshold
          ? now + cfg.durationMs
          : previous.cooled_until;
      cooldowns[key] = {
        failures: boundedFailures,
        cooled_until: Number.isFinite(cooledUntil) ? cooledUntil : 0,
        last_reason: sanitizeCooldownReason(reason, status),
        updated_at: now,
      };
      outcome = {
        ok: true,
        active: cooldowns[key].cooled_until > now,
        cooled_until: cooldowns[key].cooled_until,
      };
    }
    writeState(file, { sessions, cooldowns }, now);
  });
  return outcome;
}

/** Atomically reserve one auto-safe delegation slot for a session. */
export function reserveSessionAutoDelegate({
  sessionKey = 'default',
  maxPerSession = 3,
  now = Date.now(),
} = {}) {
  const key = normalizeSessionKey(sessionKey);
  const limit = Number.isInteger(maxPerSession) ? Math.max(0, maxPerSession) : 3;
  const file = routingStatePath();
  const native = invokeNativeStateOp('routing_reserve', {
    home: path.dirname(path.resolve(file)),
    session: key,
    limit,
    now,
  });
  if (native) return native;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  let outcome;
  withStateLock(`${file}.lock`, () => {
    const state = readRawState();
    const sessions = pruneSessions(state.sessions, now);
    const current = asObject(sessions[key]);
    const count = Number.isInteger(current.count) && current.count > 0 ? current.count : 0;
    if (count >= limit) {
      outcome = { ok: false, reason: 'session_budget_exhausted', count, limit };
    } else {
      const next = count + 1;
      sessions[key] = { count: next, updated_at: now };
      outcome = { ok: true, count: next, remaining: Math.max(0, limit - next) };
    }
    writeState(file, { sessions, cooldowns: state.cooldowns }, now);
  });
  return outcome;
}

/** Roll back a reservation when isolation or dispatch fails. */
export function releaseSessionAutoDelegate({ sessionKey = 'default', now = Date.now() } = {}) {
  const key = normalizeSessionKey(sessionKey);
  const file = routingStatePath();
  const native = invokeNativeStateOp('routing_release', {
    home: path.dirname(path.resolve(file)),
    session: key,
    now,
  });
  if (native) return native;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  let outcome = { ok: true, count: 0 };
  withStateLock(`${file}.lock`, () => {
    const state = readRawState();
    const sessions = pruneSessions(state.sessions, now);
    const current = asObject(sessions[key]);
    const count = Number.isInteger(current.count) && current.count > 0 ? current.count : 0;
    const next = Math.max(0, count - 1);
    if (next > 0) sessions[key] = { count: next, updated_at: now };
    else delete sessions[key];
    outcome = { ok: true, count: next };
    writeState(file, { sessions, cooldowns: state.cooldowns }, now);
  });
  return outcome;
}

/** Clear cooldowns by target/model, or every routing state entry when all=true. */
export function resetRoutingState({
  target = null,
  model = null,
  sessions = false,
  all = false,
  now = Date.now(),
} = {}) {
  const file = routingStatePath();
  const native = invokeNativeStateOp('routing_reset', {
    home: path.dirname(path.resolve(file)),
    target: target ? String(target) : null,
    model: typeof model === 'string' ? model : null,
    sessions: Boolean(sessions),
    all: Boolean(all),
    now,
  });
  if (native) return native;
  if (!fs.existsSync(file)) {
    return { ok: true, all, sessions_reset: Boolean(all || sessions), removed_cooldowns: 0 };
  }
  let removed = 0;
  let sessionsReset = false;
  withStateLock(`${file}.lock`, () => {
    const state = readRawState();
    if (all) {
      removed = Object.keys(state.cooldowns).length;
      sessionsReset = true;
      writeState(file, emptyState(), now);
      return;
    }
    const cooldowns = {};
    const targetId = target ? String(target).trim().toLowerCase() : null;
    const modelId = typeof model === 'string' && model.trim() ? model.trim() : null;
    for (const [key, entry] of Object.entries(state.cooldowns)) {
      const parts = parseChannelKey(key);
      const matchesTarget = !targetId || parts.target === targetId;
      const matchesModel = !modelId || parts.model === modelId;
      if (matchesTarget && matchesModel) removed += 1;
      else cooldowns[key] = entry;
    }
    const nextSessions = sessions ? {} : state.sessions;
    sessionsReset = Boolean(sessions);
    writeState(file, { sessions: nextSessions, cooldowns }, now);
  });
  return { ok: true, all: Boolean(all), sessions_reset: sessionsReset, removed_cooldowns: removed };
}
