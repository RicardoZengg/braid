import { AGENT_IDS } from './agent-registry.mjs';
import { parseFiniteTimeout, parseValidSendTimeout } from './cli-args.mjs';
import { CONFIGURABLE_AGENT_IDS } from './config-defaults.mjs';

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
]);
export const CALLBACK_EVENT_NAMES = [
  'done',
  'error',
  'crashed',
  'canceled',
  'attention',
  'waiting_approval',
];

const RESPONSE_LANGUAGES = new Set(['auto', 'zh', 'en', 'off']);
const CALLBACK_EVENT_SET = new Set(CALLBACK_EVENT_NAMES);
const CALLBACK_MIN_TIMEOUT_MS = 500;
const CALLBACK_MAX_TIMEOUT_MS = 30_000;

export function isPermissionMode(value) {
  return value === 'restricted' || value === 'unrestricted';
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
    if (v === null) delete groupObj[k];
    else {
      const normalized = validator(k, v);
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

function validateUiPref(k, v) {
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

/** Validate and apply one `patchGlobalConfig` payload onto a parsed config object. */
export function applyConfigPatch(next, patch) {
  applyTopLevelScalars(next, patch);
  applyAgentsPatch(next, patch);
  applyFlatGroupPatch(next, 'timeouts', patch, TIMEOUT_KEYS, validateTimeout);
  applyFlatGroupPatch(next, 'ui', patch, UI_PREF_KEYS, validateUiPref);
  applyTargetGroupPatch(next, patch, 'defaults', CONFIG_SET_DEFAULT_KEYS);
  applyTargetGroupPatch(next, patch, 'mappings', null);
  applyCallbacksPatch(next, patch);
  return next;
}
