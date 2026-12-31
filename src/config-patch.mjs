import { AGENT_IDS } from './agent-registry.mjs';
import { parseFiniteTimeout, parseValidSendTimeout } from './cli-args.mjs';
import { CONFIGURABLE_AGENT_IDS } from './config-defaults.mjs';
import { invokeNativeStateOp } from './native-core.mjs';

export const CONFIG_SET_TARGETS = new Set(AGENT_IDS);
export const CONFIG_AGENT_TARGETS = new Set(CONFIGURABLE_AGENT_IDS);
export const CONFIG_SET_DEFAULT_KEYS = new Set([
  'model',
  'askModel',
  'effort',
  'askEffort',
  'provider',
  'permissions',
  'stallTimeout',
]);
export const TIMEOUT_KEYS = new Set(['send', 'ask', 'stall']);
export const UI_PREF_KEYS = new Set([
  'lang',
  'palette',
  'theme',
  'defaultScope',
  'groupThreads',
  'quickBarDefaultOpen',
  'notifyOnFinish',
  'soundOnFinish',
  'hideCostWarnings',
  'responseLanguage',
  'showSecondaryAgents',
  'agentOrder',
  'modelOrder',
  'profileOrder',
  'scenarioOrder',
]);
export const CALLBACK_EVENT_NAMES = [
  'done',
  'error',
  'crashed',
  'canceled',
  'attention',
  'waiting_approval',
];

export const ROUTING_MODES = new Set(['off', 'suggest', 'auto_safe']);
export const ROUTING_ISOLATIONS = new Set(['none', 'readonly', 'worktree', 'any']);
export const ROUTING_SCENARIO_KEYS = new Set([
  'mode',
  'candidates',
  'allow',
  'deny',
  'requireIsolation',
  'effort',
  'useAskModel',
  'autoSafe',
]);
export const ROUTING_KEYS = new Set([
  'mode',
  'activeProfile',
  'profiles',
  'candidates',
  'scenarios',
  'autoSafeScenarios',
  'maxAutoDelegatesPerSession',
  'denyPaths',
  'denyPatterns',
  'cooldown',
]);
const ROUTING_PROFILE_KEYS = new Set([
  'label',
  'mode',
  'candidates',
  'scenarios',
  'autoSafeScenarios',
  'maxAutoDelegatesPerSession',
  'denyPaths',
  'denyPatterns',
  'cooldown',
]);
const ROUTING_COOLDOWN_KEYS = new Set(['enabled', 'failureThreshold', 'windowMs', 'durationMs']);
const MAX_ROUTING_COOLDOWN_MS = 604_800_000;

const RESPONSE_LANGUAGES = new Set(['auto', 'zh', 'en', 'off']);
const CALLBACK_EVENT_SET = new Set(CALLBACK_EVENT_NAMES);
const CALLBACK_MIN_TIMEOUT_MS = 500;
const CALLBACK_MAX_TIMEOUT_MS = 30_000;

export function isPermissionMode(value) {
  return value === 'restricted' || value === 'unrestricted';
}

export function isRoutingMode(value) {
  return typeof value === 'string' && ROUTING_MODES.has(value);
}

export function isRoutingIsolation(value) {
  return typeof value === 'string' && ROUTING_ISOLATIONS.has(value);
}

export function normalizeRoutingStringList(value) {
  if (!Array.isArray(value)) return null;
  const out = [];
  for (const item of value) {
    if (typeof item !== 'string') return null;
    const trimmed = item.trim();
    if (trimmed && !out.includes(trimmed)) out.push(trimmed);
  }
  return out;
}

export function isValidAutoSafeDelegateLimit(value) {
  return Number.isInteger(value) && value >= 1 && value <= 20;
}

function isValidRoutingCooldownMs(value) {
  return Number.isInteger(value) && value > 0 && value <= MAX_ROUTING_COOLDOWN_MS;
}

/** Merge one `routing.cooldown` layer; strict mode turns bad values into patch errors. */
export function normalizeRoutingCooldown(value, base = null, { strict = false } = {}) {
  if (value === null) return null;
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    if (strict) throw new Error('invalid routing.cooldown (expected object)');
    return undefined;
  }
  const merged = { ...(base && typeof base === 'object' && !Array.isArray(base) ? base : {}) };
  for (const [key, raw] of Object.entries(value)) {
    if (!ROUTING_COOLDOWN_KEYS.has(key)) {
      if (strict) throw new Error(`invalid routing.cooldown key "${key}"`);
      continue;
    }
    if (strict && raw === null) {
      delete merged[key];
      continue;
    }
    if (key === 'enabled') {
      if (typeof raw !== 'boolean') {
        if (strict) throw new Error('invalid routing.cooldown.enabled (expected boolean)');
        continue;
      }
    } else if (key === 'failureThreshold') {
      if (!Number.isInteger(raw) || raw < 1 || raw > 10) {
        if (strict) {
          throw new Error('invalid routing.cooldown.failureThreshold (expected integer 1..10)');
        }
        continue;
      }
    } else if (!isValidRoutingCooldownMs(raw)) {
      if (strict) {
        throw new Error(`invalid routing.cooldown.${key} (expected positive integer ms)`);
      }
      continue;
    }
    merged[key] = raw;
  }
  return merged;
}

export function isValidRetainedJobs(value) {
  return Number.isInteger(value) && value >= 1 && value <= 500;
}

// 0 is legal and means "never auto-purge by age".
export function isValidRetainedDays(value) {
  return Number.isInteger(value) && value >= 0 && value <= 365;
}

export function isHttpUrl(value) {
  try {
    const parsed = new URL(String(value || '').trim());
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

/** Validate one `callbacks.<key>` value: `{ ok: true, value }` or `{ ok: false, error }`. */
export function parseCallbackSetting(key, value) {
  switch (key) {
    case 'webhookIdempotent':
      return typeof value === 'boolean'
        ? { ok: true, value }
        : { ok: false, error: 'invalid callbacks.webhookIdempotent (expected boolean)' };
    case 'webhookUrl': {
      if (value === null) return { ok: true, value: null };
      const url = String(value || '').trim();
      if (!url) return { ok: true, value: null };
      if (isHttpUrl(url)) return { ok: true, value: url };
      return { ok: false, error: `invalid callbacks.webhookUrl "${url}" (expected http/https)` };
    }
    case 'command': {
      if (value === null) return { ok: true, value: null };
      const command = String(value || '').trim();
      if (command) return { ok: true, value: command };
      return { ok: false, error: 'invalid callbacks.command (expected non-empty string)' };
    }
    case 'events': {
      if (!Array.isArray(value) || value.length === 0) {
        return { ok: false, error: 'invalid callbacks.events (expected non-empty array)' };
      }
      const bad = value.find((name) => !CALLBACK_EVENT_SET.has(name));
      if (bad !== undefined) {
        return { ok: false, error: `invalid callbacks.events entry "${bad}"` };
      }
      return { ok: true, value: [...new Set(value)] };
    }
    case 'timeoutMs': {
      const inRange =
        Number.isInteger(value) &&
        value >= CALLBACK_MIN_TIMEOUT_MS &&
        value <= CALLBACK_MAX_TIMEOUT_MS;
      if (inRange) return { ok: true, value };
      return { ok: false, error: 'invalid callbacks.timeoutMs (expected integer 500..30000)' };
    }
    default:
      return { ok: false, error: `invalid callbacks key "${key}"` };
  }
}

export function setSparseGroupKey(rootObj, group, target, key, value) {
  const groupObj = { ...(rootObj[group] || {}) };
  const targetObj = { ...(groupObj[target] || {}) };
  if (value === null) delete targetObj[key];
  else targetObj[key] = value;
  if (Object.keys(targetObj).length) groupObj[target] = targetObj;
  else delete groupObj[target];
  if (Object.keys(groupObj).length) rootObj[group] = groupObj;
  else delete rootObj[group];
}

function applyOptionalBoolean(next, patch, key) {
  if (!Object.hasOwn(patch, key)) return;
  const value = patch[key];
  if (value === null) delete next[key];
  else if (typeof value === 'boolean') next[key] = value;
  else throw new Error(`invalid ${key} (expected boolean)`);
}

export function applyTopLevelScalars(next, patch) {
  if (Object.hasOwn(patch, 'permissions')) {
    if (patch.permissions === null) delete next.permissions;
    else if (isPermissionMode(patch.permissions)) next.permissions = patch.permissions;
    else throw new Error('invalid permissions (expected "restricted" or "unrestricted")');
  }
  if (Object.hasOwn(patch, 'maxRetainedJobs')) {
    const n = patch.maxRetainedJobs;
    if (n === null) delete next.maxRetainedJobs;
    else if (isValidRetainedJobs(n)) next.maxRetainedJobs = n;
    else throw new Error('invalid maxRetainedJobs (expected integer 1..500)');
  }
  if (Object.hasOwn(patch, 'maxRetainedDays')) {
    const n = patch.maxRetainedDays;
    if (n === null) delete next.maxRetainedDays;
    else if (isValidRetainedDays(n)) next.maxRetainedDays = n;
    else throw new Error('invalid maxRetainedDays (expected integer 0..365)');
  }
  for (const key of [
    'defaultReadonly',
    'updateCheck',
    'pruneDeletedHostSessions',
    'dshReportReinject',
  ]) {
    applyOptionalBoolean(next, patch, key);
  }
}

export function applyFlatGroupPatch(next, group, incoming, allowedKeys, validator) {
  if (!Object.hasOwn(incoming, group)) return;
  const src = incoming[group];
  if (src === null) {
    delete next[group];
    return;
  }
  if (!src || typeof src !== 'object' || Array.isArray(src)) {
    throw new Error(`invalid ${group} patch (expected object)`);
  }
  const groupObj = { ...(next[group] || {}) };
  for (const [k, v] of Object.entries(src)) {
    if (!allowedKeys.has(k)) throw new Error(`invalid ${group} key "${k}"`);
    if (v === null && k !== 'agentOrder' && k !== 'modelOrder') delete groupObj[k];
    else {
      const normalized = validator(k, v, groupObj[k]);
      groupObj[k] = normalized === undefined ? v : normalized;
    }
  }
  if (Object.keys(groupObj).length) next[group] = groupObj;
  else delete next[group];
}

export function applyAgentsPatch(next, patch) {
  if (!Object.hasOwn(patch, 'agents')) return;
  if (patch.agents === null) {
    delete next.agents;
    return;
  }
  if (!patch.agents || typeof patch.agents !== 'object' || Array.isArray(patch.agents)) {
    throw new Error('invalid agents patch (expected object)');
  }
  for (const [id, entry] of Object.entries(patch.agents)) {
    if (!CONFIG_AGENT_TARGETS.has(id)) throw new Error(`unknown agent "${id}"`);
    if (entry === null) {
      setSparseGroupKey(next, 'agents', id, 'enabled', null);
      continue;
    }
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new Error(`invalid agents.${id} entry`);
    }
    if (Object.hasOwn(entry, 'enabled')) {
      if (entry.enabled !== null && typeof entry.enabled !== 'boolean') {
        throw new Error(`invalid agents.${id}.enabled (expected boolean)`);
      }
      setSparseGroupKey(next, 'agents', id, 'enabled', entry.enabled);
    }
  }
}

export function applyTargetGroupPatch(next, patch, group, allowedKeys) {
  if (!Object.hasOwn(patch, group)) return;
  const src = patch[group];
  if (src === null) {
    delete next[group];
    return;
  }
  if (!src || typeof src !== 'object' || Array.isArray(src)) {
    throw new Error(`invalid ${group} patch (expected object)`);
  }
  for (const [target, vals] of Object.entries(src)) {
    if (!CONFIG_SET_TARGETS.has(target)) throw new Error(`unknown target "${target}"`);
    if (vals === null) {
      const g = { ...(next[group] || {}) };
      delete g[target];
      if (Object.keys(g).length) next[group] = g;
      else delete next[group];
      continue;
    }
    if (!vals || typeof vals !== 'object' || Array.isArray(vals)) {
      throw new Error(`invalid ${group}.${target} patch`);
    }
    for (const [k, v] of Object.entries(vals)) {
      if (allowedKeys && !allowedKeys.has(k)) throw new Error(`invalid ${group} key "${k}"`);
      let value = v;
      // Per-agent slow-response window: `none` / finite duration, `null` clears (deleted below).
      if (group === 'defaults' && k === 'stallTimeout' && v !== null) {
        try {
          value = parseValidSendTimeout(v);
        } catch (err) {
          throw new Error(`invalid defaults.${target}.stallTimeout "${v}": ${err.message}`, {
            cause: err,
          });
        }
      }
      setSparseGroupKey(next, group, target, k, value);
    }
  }
}

export function applyCallbacksPatch(next, patch) {
  if (!Object.hasOwn(patch, 'callbacks')) return;
  const src = patch.callbacks;
  if (src === null) {
    delete next.callbacks;
    return;
  }
  if (!src || typeof src !== 'object' || Array.isArray(src)) {
    throw new Error('invalid callbacks patch (expected object)');
  }
  const groupObj = { ...(next.callbacks || {}) };
  if (Object.hasOwn(src, 'webhookUrl') && src.webhookUrl !== groupObj.webhookUrl) {
    delete groupObj.webhookIdempotent;
  }
  for (const [key, value] of Object.entries(src)) {
    if (value === null) {
      delete groupObj[key];
      continue;
    }
    const parsed = parseCallbackSetting(key, value);
    if (!parsed.ok) throw new Error(parsed.error);
    groupObj[key] = parsed.value;
  }
  if (Object.keys(groupObj).length) next.callbacks = groupObj;
  else delete next.callbacks;
}

function validateRoutingScenarioEntry(name, incoming) {
  if (incoming === null) return null;
  if (!incoming || typeof incoming !== 'object' || Array.isArray(incoming)) {
    throw new Error(`invalid routing.scenarios.${name} (expected object)`);
  }
  const out = {};
  for (const [key, value] of Object.entries(incoming)) {
    if (!ROUTING_SCENARIO_KEYS.has(key)) {
      throw new Error(`invalid routing.scenarios.${name} key "${key}"`);
    }
    if (value === null) {
      out[key] = null;
      continue;
    }
    if (key === 'mode') {
      if (!isRoutingMode(value)) {
        throw new Error(
          `invalid routing.scenarios.${name}.mode "${value}" (expected off|suggest|auto_safe)`
        );
      }
      out[key] = value;
    } else if (key === 'requireIsolation') {
      if (!isRoutingIsolation(value)) {
        throw new Error(
          `invalid routing.scenarios.${name}.requireIsolation "${value}" ` +
            '(expected none|readonly|worktree|any)'
        );
      }
      out[key] = value;
    } else if (key === 'effort') {
      if (typeof value !== 'string' || !value.trim()) {
        throw new Error(`invalid routing.scenarios.${name}.effort (expected non-empty string)`);
      }
      out[key] = value.trim();
    } else if (key === 'autoSafe' || key === 'useAskModel') {
      if (typeof value !== 'boolean') {
        throw new Error(`invalid routing.scenarios.${name}.${key} (expected boolean)`);
      }
      out[key] = value;
    } else {
      const list = normalizeRoutingStringList(value);
      if (!list) {
        throw new Error(`invalid routing.scenarios.${name}.${key} (expected string array)`);
      }
      out[key] = list;
    }
  }
  return out;
}

const FORBIDDEN_MAP_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function validateRoutingMapKey(rawKey, label) {
  const key = String(rawKey ?? '')
    .trim()
    .slice(0, 64);
  if (!key || FORBIDDEN_MAP_KEYS.has(key)) {
    throw new Error(`invalid ${label} key "${rawKey}"`);
  }
  return key;
}

function applyRoutingFields(target, src, prefix, allowedKeys) {
  for (const [key, value] of Object.entries(src)) {
    if (!allowedKeys.has(key)) throw new Error(`invalid ${prefix} key "${key}"`);
    if (value === null) {
      delete target[key];
      continue;
    }
    if (key === 'label') {
      if (typeof value !== 'string' || !value.trim()) {
        throw new Error(`invalid ${prefix}.label (expected non-empty string)`);
      }
      target.label = value.trim().slice(0, 64);
      continue;
    }
    if (key === 'mode') {
      if (!isRoutingMode(value)) {
        throw new Error(`invalid ${prefix}.mode "${value}" (expected off|suggest|auto_safe)`);
      }
      target.mode = value;
      continue;
    }
    if (
      key === 'candidates' ||
      key === 'denyPaths' ||
      key === 'denyPatterns' ||
      key === 'autoSafeScenarios'
    ) {
      const list = normalizeRoutingStringList(value);
      if (!list) throw new Error(`invalid ${prefix}.${key} (expected string array)`);
      target[key] = list;
      continue;
    }
    if (key === 'maxAutoDelegatesPerSession') {
      if (!isValidAutoSafeDelegateLimit(value)) {
        throw new Error(`invalid ${prefix}.maxAutoDelegatesPerSession (expected integer 1..20)`);
      }
      target[key] = value;
      continue;
    }
    if (key === 'cooldown') {
      target.cooldown = normalizeRoutingCooldown(value, target.cooldown, { strict: true });
      continue;
    }
    if (key === 'scenarios') {
      if (!value || typeof value !== 'object' || Array.isArray(value)) {
        throw new Error(`invalid ${prefix}.scenarios (expected object)`);
      }
      const scenarios = { ...(target.scenarios || {}) };
      for (const [rawName, entry] of Object.entries(value)) {
        const name = validateRoutingMapKey(rawName, `${prefix}.scenarios`);
        const validated = validateRoutingScenarioEntry(name, entry);
        if (validated === null) {
          delete scenarios[name];
          continue;
        }
        const existing = Object.hasOwn(scenarios, name) ? scenarios[name] : {};
        scenarios[name] = { ...existing, ...validated };
        for (const field of Object.keys(validated)) {
          if (validated[field] === null) delete scenarios[name][field];
        }
      }
      if (Object.keys(scenarios).length) target.scenarios = scenarios;
      else delete target.scenarios;
    }
  }
}

export function applyRoutingPatch(next, patch) {
  if (!Object.hasOwn(patch, 'routing')) return;
  const src = patch.routing;
  if (src === null) {
    delete next.routing;
    return;
  }
  if (!src || typeof src !== 'object' || Array.isArray(src)) {
    throw new Error('invalid routing patch (expected object)');
  }
  const groupObj = { ...(next.routing || {}) };
  const topFields = {};
  let hasActivePatch = false;
  let nextActiveValue;
  const deletedProfiles = new Set();
  for (const [key, value] of Object.entries(src)) {
    if (!ROUTING_KEYS.has(key)) throw new Error(`invalid routing key "${key}"`);
    if (key === 'activeProfile') {
      hasActivePatch = true;
      nextActiveValue = value;
      continue;
    }
    if (key === 'profiles') {
      if (value === null) {
        delete groupObj.profiles;
        delete groupObj.activeProfile;
        continue;
      }
      if (!value || typeof value !== 'object' || Array.isArray(value)) {
        throw new Error('invalid routing.profiles (expected object)');
      }
      const profiles = { ...(groupObj.profiles || {}) };
      for (const [rawId, entry] of Object.entries(value)) {
        const id = validateRoutingMapKey(rawId, 'routing.profiles');
        if (entry === null) {
          delete profiles[id];
          deletedProfiles.add(id);
          continue;
        }
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
          throw new Error(`invalid routing.profiles.${id} (expected object)`);
        }
        const existing = Object.hasOwn(profiles, id) ? profiles[id] : {};
        const mergedProfile = { ...existing };
        applyRoutingFields(mergedProfile, entry, `routing.profiles.${id}`, ROUTING_PROFILE_KEYS);
        profiles[id] = mergedProfile;
      }
      if (Object.keys(profiles).length) groupObj.profiles = profiles;
      else delete groupObj.profiles;
      continue;
    }
    topFields[key] = value;
  }
  if (hasActivePatch) {
    if (
      nextActiveValue === null ||
      (typeof nextActiveValue === 'string' && !nextActiveValue.trim())
    ) {
      delete groupObj.activeProfile;
    } else if (typeof nextActiveValue === 'string') {
      const id = validateRoutingMapKey(nextActiveValue, 'routing.activeProfile');
      groupObj.activeProfile = id;
    } else {
      throw new Error('invalid routing.activeProfile (expected non-empty string or null)');
    }
  }
  if (
    groupObj.activeProfile &&
    (deletedProfiles.has(groupObj.activeProfile) ||
      (Object.hasOwn(src, 'profiles') &&
        (!groupObj.profiles || !Object.hasOwn(groupObj.profiles, groupObj.activeProfile))))
  ) {
    delete groupObj.activeProfile;
  }
  applyRoutingFields(groupObj, topFields, 'routing', ROUTING_KEYS);
  if (Object.keys(groupObj).length) next.routing = groupObj;
  else delete next.routing;
}

function unionRoutingStringLists(a, b) {
  const out = [];
  for (const list of [a, b]) {
    const normalized = normalizeRoutingStringList(list);
    if (!normalized) continue;
    for (const item of normalized) {
      if (!out.includes(item)) out.push(item);
    }
  }
  return out;
}

/**
 * Resolves the effective routing policy from top-level `routing` + `profiles[activeProfile]`.
 * Master switch invariant: top-level `mode: 'off'` always disables routing.
 */
export function resolveEffectiveRouting(rawRouting) {
  if (!rawRouting || typeof rawRouting !== 'object' || Array.isArray(rawRouting)) return {};
  const activeId =
    typeof rawRouting.activeProfile === 'string' && rawRouting.activeProfile.trim()
      ? rawRouting.activeProfile.trim()
      : null;
  const profiles =
    rawRouting.profiles &&
    typeof rawRouting.profiles === 'object' &&
    !Array.isArray(rawRouting.profiles)
      ? rawRouting.profiles
      : null;
  const profile =
    activeId &&
    profiles &&
    Object.hasOwn(profiles, activeId) &&
    profiles[activeId] &&
    typeof profiles[activeId] === 'object' &&
    !Array.isArray(profiles[activeId])
      ? profiles[activeId]
      : null;
  if (!profile) {
    return activeId ? { ...rawRouting, activeProfile: null } : rawRouting;
  }
  const masterOff = rawRouting.mode === 'off';
  const effectiveMode = masterOff
    ? 'off'
    : isRoutingMode(profile.mode)
      ? profile.mode
      : isRoutingMode(rawRouting.mode)
        ? rawRouting.mode
        : 'suggest';
  return {
    ...rawRouting,
    activeProfile: activeId,
    mode: effectiveMode,
    candidates: Array.isArray(profile.candidates) ? profile.candidates : rawRouting.candidates,
    scenarios:
      profile.scenarios &&
      typeof profile.scenarios === 'object' &&
      !Array.isArray(profile.scenarios)
        ? profile.scenarios
        : rawRouting.scenarios,
    autoSafeScenarios: Array.isArray(profile.autoSafeScenarios)
      ? profile.autoSafeScenarios
      : rawRouting.autoSafeScenarios,
    maxAutoDelegatesPerSession:
      profile.maxAutoDelegatesPerSession ?? rawRouting.maxAutoDelegatesPerSession,
    cooldown:
      profile.cooldown && typeof profile.cooldown === 'object' && !Array.isArray(profile.cooldown)
        ? { ...(rawRouting.cooldown || {}), ...profile.cooldown }
        : rawRouting.cooldown,
    denyPaths: unionRoutingStringLists(rawRouting.denyPaths, profile.denyPaths),
    denyPatterns: unionRoutingStringLists(rawRouting.denyPatterns, profile.denyPatterns),
  };
}

// `send`/`stall` may be `none` (no wall clock / disabled); `ask` stays finite.
function validateTimeout(k, v) {
  try {
    return k === 'send' || k === 'stall'
      ? parseValidSendTimeout(v)
      : parseFiniteTimeout(v, undefined, { label: 'timeout' });
  } catch (err) {
    throw new Error(`invalid timeouts.${k} "${v}": ${err.message}`, { cause: err });
  }
}

export function normalizeDisplayOrder(ids, agents = false, routing = false) {
  if (!Array.isArray(ids) || !ids.length) return null;
  const order = new Set();
  for (const id of ids) {
    if (typeof id !== 'string' || !id.trim() || FORBIDDEN_MAP_KEYS.has(id.trim())) return null;
    if (agents && !CONFIG_AGENT_TARGETS.has(id)) return null;
    if (routing) order.add(id.trim());
    else if (id !== 'inherit') order.add(id);
  }
  return order.size ? [...order] : null;
}

function validateUiPref(k, v, previous) {
  if (k === 'agentOrder') {
    const order = normalizeDisplayOrder(v, true);
    if (!order) throw new Error('invalid ui.agentOrder (expected registered Agent IDs)');
    return order;
  }
  if (k === 'modelOrder') {
    if (
      !v ||
      typeof v !== 'object' ||
      Array.isArray(v) ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(v)) ||
      !Object.keys(v).length
    ) {
      throw new Error('invalid ui.modelOrder (expected orders by Agent)');
    }
    const orders =
      previous && typeof previous === 'object' && !Array.isArray(previous) ? { ...previous } : {};
    for (const [id, ids] of Object.entries(v)) {
      const order = normalizeDisplayOrder(ids);
      if (!CONFIG_AGENT_TARGETS.has(id) || !order) throw new Error(`invalid ui.modelOrder.${id}`);
      orders[id] = order;
    }
    return orders;
  }
  if (k === 'profileOrder') {
    const order = normalizeDisplayOrder(v, false, true);
    if (!order) {
      throw new Error('invalid ui.profileOrder (expected profile IDs)');
    }
    return order;
  }
  if (k === 'scenarioOrder') {
    if (
      !v ||
      typeof v !== 'object' ||
      Array.isArray(v) ||
      Object.getPrototypeOf(v) !== Object.prototype ||
      !Object.keys(v).length
    ) {
      throw new Error('invalid ui.scenarioOrder (expected grouped scenario IDs)');
    }
    const orders =
      previous && typeof previous === 'object' && !Array.isArray(previous) ? { ...previous } : {};
    for (const [group, ids] of Object.entries(v)) {
      const order = normalizeDisplayOrder(ids, false, true);
      if (!group.trim() || FORBIDDEN_MAP_KEYS.has(group.trim()) || !order) {
        throw new Error(`invalid ui.scenarioOrder.${group}`);
      }
      orders[group.trim()] = order;
    }
    return orders;
  }
  if (k === 'showSecondaryAgents' && typeof v !== 'boolean') {
    throw new Error('invalid ui.showSecondaryAgents (expected boolean)');
  }
  if (k === 'theme' && !['system', 'light', 'dark'].includes(v)) {
    throw new Error('invalid ui.theme (expected system|light|dark)');
  }
  if (k === 'responseLanguage') {
    if (!RESPONSE_LANGUAGES.has(v)) {
      throw new Error(`invalid ui.responseLanguage "${v}" (expected auto|zh|en|off)`);
    }
    return;
  }
  if (typeof v !== 'string' && typeof v !== 'boolean') {
    throw new Error(`invalid ui.${k} value`);
  }
}

// The global writer owns config.json.lock and has already checked the routing
// revision. Keep the raw draft: sorting routing/UI keys changes that revision.
export function publishConfigDraft(home, prepared) {
  return invokeNativeStateOp('config_patch', { home, prepared });
}

/** Validate and apply one `patchGlobalConfig` payload onto a parsed config object. */
export function applyConfigPatch(next, patch) {
  applyTopLevelScalars(next, patch);
  applyAgentsPatch(next, patch);
  applyFlatGroupPatch(next, 'timeouts', patch, TIMEOUT_KEYS, validateTimeout);
  applyFlatGroupPatch(next, 'ui', patch, UI_PREF_KEYS, validateUiPref);
  applyTargetGroupPatch(next, patch, 'defaults', CONFIG_SET_DEFAULT_KEYS);
  applyTargetGroupPatch(next, patch, 'mappings', null);
  applyCallbacksPatch(next, patch);
  applyRoutingPatch(next, patch);
  return next;
}
