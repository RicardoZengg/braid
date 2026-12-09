import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import {
  BUILTIN_CONFIG,
  CONFIGURABLE_AGENT_IDS,
  TARGET_MODEL_SHORTCUTS,
} from './config-defaults.mjs';
import { replaceFile, withStateLock } from './state-lock.mjs';

export { BUILTIN_CONFIG, CONFIGURABLE_AGENT_IDS, TARGET_MODEL_SHORTCUTS };

const TIMEOUT_KEYS = new Set(['send', 'ask']);
const UI_PREF_KEYS = new Set([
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
]);
const RESPONSE_LANGUAGES = new Set(['auto', 'zh', 'en', 'off']);
const DURATION_RE = /^\d+(?:\.\d+)?\s*(?:ms|s|m|h)?$/iu;

export function braidHomeDir() {
  return (
    process.env.BRAID_HOME || process.env.BRAID_CONFIG_DIR || path.join(os.homedir(), '.braid')
  );
}

export const configDir = braidHomeDir;

export function targetsFilePath() {
  return path.join(braidHomeDir(), 'targets.json');
}

export function globalConfigFilePath() {
  return path.join(braidHomeDir(), 'config.json');
}

export function realpathNative(targetPath) {
  return (fs.realpathSync.native || fs.realpathSync)(targetPath);
}

// `~/.braid` may be a symlink (`/var` vs `/private/var`) and Windows drive letters drift in case,
// so compare canonical directories, never raw strings.
export function canonicalDirPath(targetPath) {
  const abs = path.resolve(String(targetPath || ''));
  try {
    return realpathNative(abs);
  } catch {
    return abs;
  }
}

export function isSameDirPath(a, b) {
  const left = canonicalDirPath(a);
  const right = canonicalDirPath(b);
  return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right;
}

export function workspaceTrajectoryDir(workspaceRoot) {
  let canonical = workspaceRoot || process.cwd();
  try {
    canonical = realpathNative(canonical);
  } catch {}
  const baseSlug =
    (path.basename(canonical) || 'workspace')
      .replace(/[^a-zA-Z0-9._-]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'workspace';
  const hash = createHash('sha256').update(canonical).digest('hex').slice(0, 16);
  return path.join(braidHomeDir(), 'trajectories', `${baseSlug}-${hash}`);
}

export function trajectoryConfigFilePath(workspaceRoot) {
  return path.join(workspaceTrajectoryDir(workspaceRoot), 'config.json');
}

export function workspaceConfigCandidates(workspaceRoot) {
  if (!workspaceRoot) return [];
  return [
    path.join(workspaceRoot, '.braid', 'config.json'),
    path.join(workspaceRoot, 'braid.config.json'),
  ];
}

function isPermissionMode(value) {
  return value === 'restricted' || value === 'unrestricted';
}

function isValidRetainedJobs(value) {
  return Number.isInteger(value) && value >= 1 && value <= 500;
}

// 0 is legal and means "never auto-purge by age".
function isValidRetainedDays(value) {
  return Number.isInteger(value) && value >= 0 && value <= 365;
}

export function isAgentEnabled(config, targetId) {
  const id = String(targetId || '')
    .trim()
    .toLowerCase();
  if (!id) return true;
  return config?.agents?.[id]?.enabled !== false;
}

export function assertAgentEnabled(config, targetId) {
  const id = String(targetId || '')
    .trim()
    .toLowerCase();
  if (isAgentEnabled(config, id)) return;
  throw new Error(
    `target "${id}" is disabled in Braid settings ` +
      `(re-enable in Braid settings or set agents.${id}.enabled=true)`
  );
}

export function enabledAgentsMap(config) {
  const out = {};
  for (const id of CONFIGURABLE_AGENT_IDS) out[id] = isAgentEnabled(config, id);
  return out;
}

function readJsonIfExists(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function mergeGroupWithProvenance({
  targetGroup,
  incomingGroup,
  prefix,
  filePath,
  scope,
  overrides,
  keys,
}) {
  if (!incomingGroup || typeof incomingGroup !== 'object') return;
  for (const [targetId, vals] of Object.entries(incomingGroup)) {
    if (!vals || typeof vals !== 'object' || Array.isArray(vals)) continue;
    targetGroup[targetId] = { ...(targetGroup[targetId] || {}), ...vals };
    for (const [k, v] of Object.entries(vals)) {
      const dotted = `${prefix}.${targetId}.${k}`;
      overrides[dotted] = { value: v, source: filePath, scope };
      keys.push(dotted);
    }
  }
}

function mergeFlatGroup(targetObj, incomingObj, prefix, allowedKeys, ctx) {
  if (!incomingObj || typeof incomingObj !== 'object' || Array.isArray(incomingObj)) return;
  for (const [k, v] of Object.entries(incomingObj)) {
    if (allowedKeys && !allowedKeys.has(k)) continue;
    targetObj[k] = v;
    const dotted = `${prefix}.${k}`;
    ctx.overrides[dotted] = { value: v, source: ctx.filePath, scope: ctx.scope };
    ctx.keys.push(dotted);
  }
}

function mergeConfigLayer(base, layer, { filePath, scope, overrides }) {
  if (!layer || typeof layer !== 'object') return { merged: base, keys: [] };
  const out = structuredClone(base);
  const keys = [];
  if (isPermissionMode(layer.permissions)) {
    out.permissions = layer.permissions;
    overrides.permissions = { value: layer.permissions, source: filePath, scope };
    keys.push('permissions');
  }
  if (typeof layer.defaultReadonly === 'boolean') {
    out.defaultReadonly = layer.defaultReadonly;
    overrides.defaultReadonly = { value: layer.defaultReadonly, source: filePath, scope };
    keys.push('defaultReadonly');
  }
  if (typeof layer.updateCheck === 'boolean') {
    out.updateCheck = layer.updateCheck;
    overrides.updateCheck = { value: layer.updateCheck, source: filePath, scope };
    keys.push('updateCheck');
  }
  if (isValidRetainedJobs(layer.maxRetainedJobs)) {
    out.maxRetainedJobs = layer.maxRetainedJobs;
    overrides.maxRetainedJobs = { value: layer.maxRetainedJobs, source: filePath, scope };
    keys.push('maxRetainedJobs');
  }
  if (isValidRetainedDays(layer.maxRetainedDays)) {
    out.maxRetainedDays = layer.maxRetainedDays;
    overrides.maxRetainedDays = { value: layer.maxRetainedDays, source: filePath, scope };
    keys.push('maxRetainedDays');
  }
  if (typeof layer.pruneDeletedHostSessions === 'boolean') {
    const value = layer.pruneDeletedHostSessions;
    out.pruneDeletedHostSessions = value;
    overrides.pruneDeletedHostSessions = { value, source: filePath, scope };
    keys.push('pruneDeletedHostSessions');
  }
  const common = { filePath, scope, overrides, keys };
  for (const key of ['agents', 'defaults', 'mappings']) {
    mergeGroupWithProvenance({
      targetGroup: out[key],
      incomingGroup: layer[key],
      prefix: key,
      ...common,
    });
  }
  mergeFlatGroup(out.timeouts, layer.timeouts, 'timeouts', TIMEOUT_KEYS, common);
  mergeFlatGroup(out.ui, layer.ui, 'ui', UI_PREF_KEYS, common);
  return { merged: out, keys };
}

function nonWorkspaceConfigCandidates(workspaceRoot) {
  const useLegacy = !process.env.BRAID_HOME && !process.env.BRAID_CONFIG_DIR;
  const legacyXdgPath = useLegacy
    ? path.join(os.homedir(), '.config', 'braid', 'config.json')
    : null;
  const trajPath = workspaceRoot ? trajectoryConfigFilePath(workspaceRoot) : null;
  return [
    legacyXdgPath ? { scope: 'legacy_global', path: legacyXdgPath } : null,
    { scope: 'global', path: globalConfigFilePath() },
    trajPath ? { scope: 'trajectory', path: trajPath } : null,
  ].filter(Boolean);
}

/**
 * Load effective configuration across:
 * built-in -> legacy global -> global -> trajectory -> workspace -> explicit `--config`.
 */
export function loadEffectiveConfig({
  workspaceRoot = process.cwd(),
  explicitConfigPath = null,
} = {}) {
  let merged = structuredClone(BUILTIN_CONFIG);
  const loadedFiles = [];
  const sources = [];
  const overrides = {};

  const applyLayer = (scope, filePath, data) => {
    const res = mergeConfigLayer(merged, data, { filePath, scope, overrides });
    merged = res.merged;
    loadedFiles.push(filePath);
    sources.push({ scope, path: filePath, keys: res.keys });
  };

  for (const candidate of nonWorkspaceConfigCandidates(workspaceRoot)) {
    const data = readJsonIfExists(candidate.path);
    if (data) applyLayer(candidate.scope, candidate.path, data);
  }

  for (const wsCandidate of workspaceConfigCandidates(workspaceRoot)) {
    const data = readJsonIfExists(wsCandidate);
    if (data) {
      applyLayer('workspace', wsCandidate, data);
      break;
    }
  }

  const explicit = explicitConfigPath || process.env.BRAID_CONFIG || null;
  if (explicit) {
    const resolved = path.resolve(explicit);
    const data = readJsonIfExists(resolved);
    if (!data) throw new Error(`cannot read or parse config file: ${resolved}`);
    applyLayer('explicit', resolved, data);
  }

  return { config: merged, loadedFiles, sources, overrides };
}

export function resolveEffectivePermissions(
  config,
  targetId,
  { restricted = false, unrestricted = false } = {}
) {
  if (restricted) return 'restricted';
  if (unrestricted) return 'unrestricted';
  const targetPerm = targetId ? config?.defaults?.[targetId]?.permissions : null;
  if (isPermissionMode(targetPerm)) return targetPerm;
  if (isPermissionMode(config?.permissions)) return config.permissions;
  return 'unrestricted';
}

export function ensureDefaultGlobalConfig() {
  const file = globalConfigFilePath();
  if (fs.existsSync(file)) return { path: file, created: false };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '{}\n');
  return { path: file, created: true };
}

export function writeConfigTemplate(targetFile) {
  fs.mkdirSync(path.dirname(targetFile), { recursive: true });
  fs.writeFileSync(targetFile, '{}\n');
  return targetFile;
}

const CONFIG_SET_TARGETS = new Set(['agy', 'codex', 'claude', 'dsh', 'grok']);
const CONFIG_AGENT_TARGETS = new Set(CONFIGURABLE_AGENT_IDS);
const CONFIG_SET_DEFAULT_KEYS = new Set([
  'model',
  'askModel',
  'effort',
  'askEffort',
  'provider',
  'permissions',
]);

function readGlobalConfigObject(file) {
  if (!fs.existsSync(file)) return {};
  const text = fs.readFileSync(file, 'utf8').trim();
  const parsed = text ? JSON.parse(text) : {};
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`config file at ${file} is not a JSON object`);
  }
  return parsed;
}

function writeGlobalConfigAtomic(file, next) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (fs.existsSync(file)) {
    try {
      fs.copyFileSync(file, `${file}.bak`);
    } catch {}
  }
  const tmp = `${file}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`;
  fs.writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n');
  replaceFile(tmp, file);
}

function parseAgentEnabledValue(rawValue) {
  if (rawValue === 'null') return null;
  if (rawValue === 'true') return true;
  if (rawValue === 'false') return false;
  throw new Error(
    `invalid boolean "${rawValue}" for agents.<target>.enabled (expected true|false)`
  );
}

// Sparse, atomic write of one `<group>.<target>.<key>=<value>` assignment into the
// global config. Unknown keys and sibling targets are preserved; `null` deletes.
function parseConfigAssignment(assignment) {
  const raw = String(assignment || '').trim();
  const eq = raw.indexOf('=');
  if (eq <= 0) {
    throw new Error(`invalid assignment "${raw}"; expected <group>.<target>.<key>=<value>`);
  }
  const dotted = raw.slice(0, eq).trim();
  const rawValue = raw.slice(eq + 1).trim();
  const parts = dotted.split('.');
  if (parts.length !== 3) {
    throw new Error(`invalid config key "${dotted}"; expected <group>.<target>.<key>`);
  }
  const [group, target, key] = parts;
  if (group !== 'defaults' && group !== 'mappings' && group !== 'agents') {
    throw new Error(
      `invalid config group "${group}"; expected "defaults", "mappings", or "agents"`
    );
  }
  const validTargets = group === 'agents' ? CONFIG_AGENT_TARGETS : CONFIG_SET_TARGETS;
  if (!validTargets.has(target)) {
    throw new Error(`unknown target "${target}"; expected ${[...validTargets].join(', ')}`);
  }
  if (!key) throw new Error('config key cannot be empty');
  if (group === 'agents') {
    if (key !== 'enabled') {
      throw new Error(`invalid agents key "${key}"; expected enabled`);
    }
    return { group, target, key, value: parseAgentEnabledValue(rawValue) };
  }
  if (group === 'defaults' && !CONFIG_SET_DEFAULT_KEYS.has(key)) {
    throw new Error(
      `invalid defaults key "${key}"; expected ${[...CONFIG_SET_DEFAULT_KEYS].join(', ')}`
    );
  }
  const value = rawValue === 'null' ? null : rawValue.replace(/^["']|["']$/gu, '') || rawValue;
  return { group, target, key, value };
}

function setSparseGroupKey(rootObj, group, target, key, value) {
  const groupObj = { ...(rootObj[group] || {}) };
  const targetObj = { ...(groupObj[target] || {}) };
  if (value === null) delete targetObj[key];
  else targetObj[key] = value;
  if (Object.keys(targetObj).length) groupObj[target] = targetObj;
  else delete groupObj[target];
  if (Object.keys(groupObj).length) rootObj[group] = groupObj;
  else delete rootObj[group];
}

// Sparse, atomic write of one `<group>.<target>.<key>=<value>` assignment into the
// global config. Unknown keys and sibling targets are preserved; `null` deletes.
export function setGlobalConfigValue(assignment) {
  const { group, target, key, value } = parseConfigAssignment(assignment);
  const file = globalConfigFilePath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  withStateLock(`${file}.lock`, () => {
    const next = { ...readGlobalConfigObject(file) };
    setSparseGroupKey(next, group, target, key, value);
    writeGlobalConfigAtomic(file, next);
  });
  return { path: file, group, target, key, value };
}

function applyTopLevelScalars(next, patch) {
  if (Object.hasOwn(patch, 'permissions')) {
    if (patch.permissions === null) delete next.permissions;
    else if (isPermissionMode(patch.permissions)) next.permissions = patch.permissions;
    else throw new Error('invalid permissions (expected "restricted" or "unrestricted")');
  }
  if (Object.hasOwn(patch, 'defaultReadonly')) {
    if (patch.defaultReadonly === null) delete next.defaultReadonly;
    else if (typeof patch.defaultReadonly === 'boolean') {
      next.defaultReadonly = patch.defaultReadonly;
    } else throw new Error('invalid defaultReadonly (expected boolean)');
  }
  if (Object.hasOwn(patch, 'updateCheck')) {
    if (patch.updateCheck === null) delete next.updateCheck;
    else if (typeof patch.updateCheck === 'boolean') next.updateCheck = patch.updateCheck;
    else throw new Error('invalid updateCheck (expected boolean)');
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
  if (Object.hasOwn(patch, 'pruneDeletedHostSessions')) {
    const v = patch.pruneDeletedHostSessions;
    if (v === null) delete next.pruneDeletedHostSessions;
    else if (typeof v === 'boolean') next.pruneDeletedHostSessions = v;
    else throw new Error('invalid pruneDeletedHostSessions (expected boolean)');
  }
}

function applyFlatGroupPatch(next, group, incoming, allowedKeys, validator) {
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
      validator(k, v);
      groupObj[k] = v;
    }
  }
  if (Object.keys(groupObj).length) next[group] = groupObj;
  else delete next[group];
}

function applyAgentsPatch(next, patch) {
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

function applyTargetGroupPatch(next, patch, group, allowedKeys) {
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
      setSparseGroupKey(next, group, target, k, v);
    }
  }
}

export function patchGlobalConfig(patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    throw new Error('config patch must be a JSON object');
  }
  const file = globalConfigFilePath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  let saved = null;
  withStateLock(`${file}.lock`, () => {
    const next = { ...readGlobalConfigObject(file) };
    applyTopLevelScalars(next, patch);
    applyAgentsPatch(next, patch);
    applyFlatGroupPatch(next, 'timeouts', patch, TIMEOUT_KEYS, (k, v) => {
      if (typeof v !== 'string' || !DURATION_RE.test(v.trim())) {
        throw new Error(`invalid timeouts.${k} "${v}"`);
      }
    });
    applyFlatGroupPatch(next, 'ui', patch, UI_PREF_KEYS, (k, v) => {
      if (k === 'responseLanguage') {
        if (!RESPONSE_LANGUAGES.has(v)) {
          throw new Error(`invalid ui.responseLanguage "${v}" (expected auto|zh|en|off)`);
        }
        return;
      }
      if (typeof v !== 'string' && typeof v !== 'boolean') {
        throw new Error(`invalid ui.${k} value`);
      }
    });
    applyTargetGroupPatch(next, patch, 'defaults', CONFIG_SET_DEFAULT_KEYS);
    applyTargetGroupPatch(next, patch, 'mappings', null);
    writeGlobalConfigAtomic(file, next);
    saved = next;
  });
  return { path: file, config: saved };
}

function resolvePriorEffortInput(driver, prior) {
  const priorEffortInherit = prior.effort_inherit ?? (driver.id !== 'agy' && prior.effort == null);
  if (priorEffortInherit) return 'inherit';
  return prior.effort || undefined;
}

export function resolveJobModelAndEffort({ driver, model, effort, config, prior = null }) {
  if (!prior) return driver.resolveConfig({ kind: 'send', model, effort, config });
  const hasModel = model !== undefined;
  const hasEffort = effort !== undefined;
  if (hasModel && hasEffort) return driver.resolveConfig({ kind: 'send', model, effort, config });
  if (!hasModel && !hasEffort) {
    return { model: prior.model ?? null, effort: prior.effort ?? null };
  }
  if (hasModel) {
    return driver.resolveConfig({
      kind: 'send',
      model,
      effort: resolvePriorEffortInput(driver, prior),
      config,
    });
  }
  const priorModelInherit = prior.model_inherit ?? prior.model == null;
  if (priorModelInherit) {
    const modelInput = driver.id === 'agy' ? undefined : 'inherit';
    return driver.resolveConfig({ kind: 'send', model: modelInput, effort, config });
  }
  if (driver.id === 'agy') {
    return driver.resolveConfig({ kind: 'send', model: prior.model, effort, config });
  }
  const effortOnly = driver.resolveConfig({ kind: 'send', model: 'inherit', effort, config });
  return { model: prior.model, effort: effortOnly.effort };
}
