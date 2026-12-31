import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import {
  BUILTIN_CONFIG,
  CONFIGURABLE_AGENT_IDS,
  TARGET_MODEL_SHORTCUTS,
} from './config-defaults.mjs';
import {
  applyConfigPatch,
  applyRoutingPatch,
  CONFIG_AGENT_TARGETS,
  CONFIG_SET_DEFAULT_KEYS,
  CONFIG_SET_TARGETS,
  isPermissionMode,
  isValidAutoSafeDelegateLimit,
  isRoutingIsolation,
  isRoutingMode,
  isValidRetainedDays,
  isValidRetainedJobs,
  normalizeDisplayOrder,
  normalizeRoutingCooldown,
  normalizeRoutingStringList,
  parseCallbackSetting,
  ROUTING_SCENARIO_KEYS,
  setSparseGroupKey,
  TIMEOUT_KEYS,
  UI_PREF_KEYS,
} from './config-patch.mjs';
import { replaceFile, withStateLock } from './state-lock.mjs';
import { invokeNativeRuntimeOp, resolveCoreBackend } from './native-core.mjs';

export { BUILTIN_CONFIG, CONFIGURABLE_AGENT_IDS, TARGET_MODEL_SHORTCUTS };
export const CONFIG_OVERRIDES_SYMBOL = Symbol('braid.configOverrides');

/** The fixed order in which config layers win: later layers override earlier ones. */
export const CONFIG_PROVENANCE = Object.freeze({
  BUILTIN: 'builtin',
  GLOBAL: 'global',
  TRAJECTORY: 'trajectory',
  WORKSPACE: 'workspace',
  EXPLICIT: 'explicit',
});

export const CONFIG_PROVENANCE_ORDER = Object.freeze(Object.values(CONFIG_PROVENANCE));

/** `legacy_global` is the old XDG file: it still belongs to the global provenance layer. */
export function configProvenanceForScope(scope) {
  return scope === 'legacy_global' ? CONFIG_PROVENANCE.GLOBAL : scope;
}

/** Layer-by-layer provenance for `braid config --json`, doctor, and settings reuse. */
export function describeConfigProvenance(sources) {
  return [
    {
      provenance: CONFIG_PROVENANCE.BUILTIN,
      path: null,
      keys: Object.keys(BUILTIN_CONFIG),
    },
    ...(sources || []).map((source) => ({
      provenance: configProvenanceForScope(source.scope),
      scope: source.scope,
      path: source.path,
      keys: source.keys,
    })),
  ];
}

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

function readJsonIfExists(filePath, strict = false) {
  if (!filePath || !fs.existsSync(filePath)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    if (strict) throw new Error('expected a JSON object');
    return null;
  } catch (err) {
    if (strict) throw new Error(`cannot read or parse config file: ${filePath}`, { cause: err });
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
    // 忽略旧版配置残留的已移除开关（例如历史 `agents.flow`），避免升级后污染有效配置。
    if (prefix === 'agents' && !CONFIG_AGENT_TARGETS.has(targetId)) continue;
    // 在当前层归一旧键，避免内置 model / effort 抢先于旧版的 send 配置。
    const entry = { ...vals };
    if (prefix === 'defaults') {
      if (vals.sendModel && !Object.hasOwn(vals, 'model')) entry.model = vals.sendModel;
      if (vals.sendEffort && !Object.hasOwn(vals, 'effort')) entry.effort = vals.sendEffort;
    }
    targetGroup[targetId] = { ...(targetGroup[targetId] || {}), ...entry };
    for (const [k, v] of Object.entries(entry)) {
      const dotted = `${prefix}.${targetId}.${k}`;
      overrides[dotted] = { value: v, source: filePath, scope };
      keys.push(dotted);
    }
  }
}

function mergeFlatGroup(targetObj, incomingObj, prefix, allowedKeys, ctx) {
  if (!incomingObj || typeof incomingObj !== 'object' || Array.isArray(incomingObj)) return;
  for (const [k, value] of Object.entries(incomingObj)) {
    if (allowedKeys && !allowedKeys.has(k)) continue;
    if (k === 'modelOrder') {
      if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
      for (const [id, ids] of Object.entries(value)) {
        if (!CONFIG_AGENT_TARGETS.has(id)) continue;
        const order = normalizeDisplayOrder(ids);
        if (!order) continue;
        targetObj.modelOrder ??= {};
        targetObj.modelOrder[id] = order;
        const key = `${prefix}.modelOrder.${id}`;
        ctx.overrides[key] = { value: order, source: ctx.filePath, scope: ctx.scope };
        ctx.keys.push(key);
      }
      continue;
    }
    if (k === 'scenarioOrder') {
      if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
      for (const [group, ids] of Object.entries(value)) {
        if (!isSafeMapKey(group.trim())) continue;
        const order = normalizeDisplayOrder(ids, false, true);
        if (!order) continue;
        targetObj.scenarioOrder ??= {};
        targetObj.scenarioOrder[group.trim()] = order;
        const key = `${prefix}.scenarioOrder.${group.trim()}`;
        ctx.overrides[key] = { value: order, source: ctx.filePath, scope: ctx.scope };
        ctx.keys.push(key);
      }
      continue;
    }
    const v =
      k === 'agentOrder'
        ? normalizeDisplayOrder(value, true)
        : k === 'profileOrder'
          ? normalizeDisplayOrder(value, false, true)
          : value;
    if ((k === 'agentOrder' || k === 'profileOrder') && !v) continue;
    targetObj[k] = v;
    const dotted = `${prefix}.${k}`;
    ctx.overrides[dotted] = { value: v, source: ctx.filePath, scope: ctx.scope };
    ctx.keys.push(dotted);
  }
}

function mergeCallbacksLayer(out, layer, common) {
  const incoming = layer.callbacks;
  if (!incoming || typeof incoming !== 'object' || Array.isArray(incoming)) return;
  const merged = { ...out.callbacks };
  // 接收端变更时，上一层对原地址的幂等保证随之失效。
  if (Object.hasOwn(incoming, 'webhookUrl') && incoming.webhookUrl !== merged.webhookUrl) {
    delete merged.webhookIdempotent;
    delete common.overrides['callbacks.webhookIdempotent'];
  }
  for (const [key, value] of Object.entries(incoming)) {
    const parsed = parseCallbackSetting(key, value);
    if (!parsed.ok) continue;
    merged[key] = parsed.value;
    common.overrides[`callbacks.${key}`] = {
      value: parsed.value,
      source: common.filePath,
      scope: common.scope,
    };
    common.keys.push(`callbacks.${key}`);
  }
  out.callbacks = merged;
}

function mergeRoutingScenarioFields(scenarioName, incoming, targetScenario, common) {
  if (!incoming || typeof incoming !== 'object' || Array.isArray(incoming)) return;
  for (const [field, rawValue] of Object.entries(incoming)) {
    if (!ROUTING_SCENARIO_KEYS.has(field)) continue;
    let value;
    if (field === 'mode') {
      if (!isRoutingMode(rawValue)) continue;
      value = rawValue;
    } else if (field === 'requireIsolation') {
      if (!isRoutingIsolation(rawValue)) continue;
      value = rawValue;
    } else if (field === 'effort') {
      if (typeof rawValue !== 'string' || !rawValue.trim()) continue;
      value = rawValue.trim();
    } else if (field === 'autoSafe' || field === 'useAskModel') {
      if (typeof rawValue !== 'boolean') continue;
      value = rawValue;
    } else {
      const list = normalizeRoutingStringList(rawValue);
      if (!list) continue;
      value = list;
    }
    targetScenario[field] = value;
    const dotted = `routing.scenarios.${scenarioName}.${field}`;
    common.overrides[dotted] = { value, source: common.filePath, scope: common.scope };
    common.keys.push(dotted);
  }
}

const FORBIDDEN_MAP_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function isSafeMapKey(key) {
  return typeof key === 'string' && key.length > 0 && !FORBIDDEN_MAP_KEYS.has(key);
}

function mergeRoutingProfileEntry(current, incoming, common, profileId) {
  const merged = {
    ...(current && typeof current === 'object' ? current : {}),
    denyPaths: [...(current?.denyPaths || [])],
    denyPatterns: [...(current?.denyPatterns || [])],
  };
  if (
    current?.scenarios &&
    typeof current.scenarios === 'object' &&
    !Array.isArray(current.scenarios)
  ) {
    merged.scenarios = { ...current.scenarios };
  }
  if (typeof incoming.label === 'string' && incoming.label.trim()) {
    merged.label = incoming.label.trim().slice(0, 64);
  }
  if (isRoutingMode(incoming.mode)) merged.mode = incoming.mode;
  const candidates = normalizeRoutingStringList(incoming.candidates);
  if (candidates) merged.candidates = candidates;
  const autoSafeScenarios = normalizeRoutingStringList(incoming.autoSafeScenarios);
  if (autoSafeScenarios) merged.autoSafeScenarios = autoSafeScenarios;
  const rawLimit = incoming.maxAutoDelegatesPerSession;
  if (isValidAutoSafeDelegateLimit(rawLimit) || (Number.isInteger(rawLimit) && rawLimit <= 0)) {
    merged.maxAutoDelegatesPerSession = rawLimit <= 0 ? 0 : rawLimit;
  }
  const cooldown = normalizeRoutingCooldown(incoming.cooldown, merged.cooldown);
  if (cooldown) merged.cooldown = cooldown;
  if (
    incoming.scenarios &&
    typeof incoming.scenarios === 'object' &&
    !Array.isArray(incoming.scenarios)
  ) {
    merged.scenarios = { ...(merged.scenarios || {}) };
    for (const [rawName, entry] of Object.entries(incoming.scenarios)) {
      const name = String(rawName || '').trim();
      if (!isSafeMapKey(name) || !entry || typeof entry !== 'object' || Array.isArray(entry)) {
        continue;
      }
      const existing = Object.hasOwn(merged.scenarios, name) ? merged.scenarios[name] : {};
      const targetScenario = { ...existing };
      mergeRoutingScenarioFields(`${profileId}.${name}`, entry, targetScenario, {
        ...common,
        overrides: {},
        keys: [],
      });
      merged.scenarios[name] = targetScenario;
    }
  }
  for (const field of ['denyPaths', 'denyPatterns']) {
    const incomingList = normalizeRoutingStringList(incoming[field]);
    if (!incomingList || incomingList.length === 0) continue;
    const union = [...merged[field]];
    for (const item of incomingList) {
      if (!union.includes(item)) union.push(item);
    }
    merged[field] = union;
  }
  return merged;
}

function mergeRoutingLayer(out, layer, common) {
  const incoming = layer.routing;
  if (!incoming || typeof incoming !== 'object' || Array.isArray(incoming)) return;
  const current = out.routing && typeof out.routing === 'object' ? out.routing : {};
  const merged = {
    ...current,
    profiles: { ...(current.profiles || {}) },
    scenarios: { ...(current.scenarios || {}) },
    denyPaths: [...(current.denyPaths || [])],
    denyPatterns: [...(current.denyPatterns || [])],
  };
  // 高层顶级策略先覆盖继承的方案字段，同层方案随后生效。拒绝列表仍由最终解析统一求并集。
  if (common.scope !== 'global') {
    const fields = { ...incoming, label: undefined, denyPaths: undefined, denyPatterns: undefined };
    for (const [id, profile] of Object.entries(merged.profiles)) {
      merged.profiles[id] = mergeRoutingProfileEntry(profile, fields, common, id);
    }
  }
  if (
    incoming.activeProfile === null ||
    (typeof incoming.activeProfile === 'string' && !incoming.activeProfile.trim())
  ) {
    merged.activeProfile = null;
    common.overrides['routing.activeProfile'] = {
      value: null,
      source: common.filePath,
      scope: common.scope,
    };
    common.keys.push('routing.activeProfile');
  } else if (typeof incoming.activeProfile === 'string') {
    const id = incoming.activeProfile.trim().slice(0, 64);
    if (isSafeMapKey(id)) {
      merged.activeProfile = id;
      common.overrides['routing.activeProfile'] = {
        value: id,
        source: common.filePath,
        scope: common.scope,
      };
      common.keys.push('routing.activeProfile');
    }
  }
  if (
    incoming.profiles &&
    typeof incoming.profiles === 'object' &&
    !Array.isArray(incoming.profiles)
  ) {
    for (const [rawId, entry] of Object.entries(incoming.profiles)) {
      const id = String(rawId || '')
        .trim()
        .slice(0, 64);
      if (!isSafeMapKey(id) || !entry || typeof entry !== 'object' || Array.isArray(entry)) {
        continue;
      }
      const existing = Object.hasOwn(merged.profiles, id) ? merged.profiles[id] : undefined;
      merged.profiles[id] = mergeRoutingProfileEntry(existing, entry, common, id);
    }
    common.overrides['routing.profiles'] = {
      value: Object.keys(merged.profiles),
      source: common.filePath,
      scope: common.scope,
    };
    common.keys.push('routing.profiles');
  }
  if (isRoutingMode(incoming.mode)) {
    merged.mode = incoming.mode;
    common.overrides['routing.mode'] = {
      value: incoming.mode,
      source: common.filePath,
      scope: common.scope,
    };
    common.keys.push('routing.mode');
  }
  const candidates = normalizeRoutingStringList(incoming.candidates);
  if (candidates) {
    merged.candidates = candidates;
    common.overrides['routing.candidates'] = {
      value: candidates,
      source: common.filePath,
      scope: common.scope,
    };
    common.keys.push('routing.candidates');
  }
  const autoSafeScenarios = normalizeRoutingStringList(incoming.autoSafeScenarios);
  if (autoSafeScenarios) {
    merged.autoSafeScenarios = autoSafeScenarios;
    common.overrides['routing.autoSafeScenarios'] = {
      value: autoSafeScenarios,
      source: common.filePath,
      scope: common.scope,
    };
    common.keys.push('routing.autoSafeScenarios');
  }
  const rawLimit = incoming.maxAutoDelegatesPerSession;
  if (isValidAutoSafeDelegateLimit(rawLimit) || (Number.isInteger(rawLimit) && rawLimit <= 0)) {
    const limit = rawLimit <= 0 ? 0 : rawLimit;
    merged.maxAutoDelegatesPerSession = limit;
    common.overrides['routing.maxAutoDelegatesPerSession'] = {
      value: limit,
      source: common.filePath,
      scope: common.scope,
    };
    common.keys.push('routing.maxAutoDelegatesPerSession');
  }
  const cooldown = normalizeRoutingCooldown(incoming.cooldown, merged.cooldown);
  if (cooldown) {
    merged.cooldown = cooldown;
    common.overrides['routing.cooldown'] = {
      value: cooldown,
      source: common.filePath,
      scope: common.scope,
    };
    common.keys.push('routing.cooldown');
  }
  if (
    incoming.scenarios &&
    typeof incoming.scenarios === 'object' &&
    !Array.isArray(incoming.scenarios)
  ) {
    for (const [rawName, entry] of Object.entries(incoming.scenarios)) {
      const name = String(rawName || '').trim();
      if (!isSafeMapKey(name) || !entry || typeof entry !== 'object' || Array.isArray(entry)) {
        continue;
      }
      const existing = Object.hasOwn(merged.scenarios, name) ? merged.scenarios[name] : {};
      const targetScenario = { ...existing };
      mergeRoutingScenarioFields(name, entry, targetScenario, common);
      merged.scenarios[name] = targetScenario;
    }
  }
  for (const field of ['denyPaths', 'denyPatterns']) {
    const incomingList = normalizeRoutingStringList(incoming[field]);
    if (!incomingList || incomingList.length === 0) continue;
    // Project layers may only tighten deny boundaries; union preserves global boundaries.
    const union = [...merged[field]];
    for (const item of incomingList) {
      if (!union.includes(item)) union.push(item);
    }
    merged[field] = union;
    common.overrides[`routing.${field}`] = {
      value: union,
      source: common.filePath,
      scope: common.scope,
    };
    common.keys.push(`routing.${field}`);
  }
  out.routing = merged;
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
  if (typeof layer.dshReportReinject === 'boolean') {
    const value = layer.dshReportReinject;
    out.dshReportReinject = value;
    overrides.dshReportReinject = { value, source: filePath, scope };
    keys.push('dshReportReinject');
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
  mergeCallbacksLayer(out, layer, common);
  mergeRoutingLayer(out, layer, common);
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
  includeRoutingLayers = false,
  routingDraft = undefined,
} = {}) {
  const explicit = explicitConfigPath || process.env.BRAID_CONFIG || null;
  const home = braidHomeDir();
  if (
    resolveCoreBackend() !== 'js' &&
    path.isAbsolute(home) &&
    (!workspaceRoot || path.isAbsolute(workspaceRoot))
  ) {
    const paths = { home, includeRoutingLayers };
    if (workspaceRoot) paths.root = workspaceRoot;
    if (!process.env.BRAID_HOME && !process.env.BRAID_CONFIG_DIR) {
      paths.legacy = path.join(os.homedir(), '.config', 'braid', 'config.json');
    }
    if (explicit) paths.explicit = path.resolve(explicit);
    if (routingDraft !== undefined) paths.draft = JSON.stringify(routingDraft);
    try {
      const result = invokeNativeRuntimeOp('config_load', paths);
      if (result) {
        if (Array.isArray(result.routingLayersJson) && Array.isArray(result.routingLayers)) {
          for (let i = 0; i < result.routingLayers.length; i++) {
            if (typeof result.routingLayersJson[i] === 'string') {
              result.routingLayers[i].routing = JSON.parse(result.routingLayersJson[i]);
            }
          }
          delete result.routingLayersJson;
        }
        if (typeof result.globalRoutingUiJson === 'string') {
          result.globalRoutingUi = JSON.parse(result.globalRoutingUiJson);
          delete result.globalRoutingUiJson;
        }
        Object.defineProperty(result.config, CONFIG_OVERRIDES_SYMBOL, { value: result.overrides });
        return result;
      }
    } catch (err) {
      // Replay read-only validation for the public filename and routing diagnostics.
      if (!['invalid_input', 'unauthorized', 'execution_failed'].includes(err.category)) throw err;
    }
  }
  let merged = structuredClone(BUILTIN_CONFIG);
  const loadedFiles = [];
  const sources = [];
  const overrides = {};
  const routingLayers = [];
  let globalRoutingUi = {};

  const applyLayer = (scope, filePath, data) => {
    if (includeRoutingLayers && data.routing !== undefined) {
      if (!data.routing || typeof data.routing !== 'object' || Array.isArray(data.routing)) {
        throw new Error(`invalid routing configuration in ${filePath}`);
      }
      routingLayers.push({ scope, path: filePath, routing: data.routing });
    }
    const res = mergeConfigLayer(merged, data, { filePath, scope, overrides });
    merged = res.merged;
    loadedFiles.push(filePath);
    sources.push({ scope, path: filePath, keys: res.keys });
  };

  for (const candidate of nonWorkspaceConfigCandidates(workspaceRoot)) {
    const data = readJsonIfExists(candidate.path, includeRoutingLayers);
    if (candidate.scope === 'global') {
      if (includeRoutingLayers) globalRoutingUi = routingUiPreferences(data?.ui);
      if (routingDraft !== undefined) {
        // 与保存共用稀疏补丁语义。首次配置也在全局层合并，随后仍由项目覆盖。
        const draft = { ...data };
        applyRoutingPatch(draft, { routing: routingDraft });
        applyLayer(candidate.scope, candidate.path, draft);
        continue;
      }
    }
    if (data) applyLayer(candidate.scope, candidate.path, data);
  }

  for (const wsCandidate of workspaceConfigCandidates(workspaceRoot)) {
    const data = readJsonIfExists(wsCandidate, includeRoutingLayers);
    if (data) {
      applyLayer('workspace', wsCandidate, data);
      break;
    }
  }

  if (explicit) {
    const resolved = path.resolve(explicit);
    const data = readJsonIfExists(resolved);
    if (!data) throw new Error(`cannot read or parse config file: ${resolved}`);
    applyLayer('explicit', resolved, data);
  }

  // 驱动需要区分用户显式保存的值和内置默认值，配置序列化时省略来源信息。
  Object.defineProperty(merged, CONFIG_OVERRIDES_SYMBOL, {
    value: overrides,
    enumerable: false,
  });

  return {
    config: merged,
    ...(includeRoutingLayers ? { routingLayers, globalRoutingUi } : {}),
    loadedFiles,
    sources,
    overrides,
    provenance: describeConfigProvenance(sources),
  };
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

function routingUiPreferences(ui) {
  const result = {};
  mergeFlatGroup(result, ui, 'ui', new Set(['profileOrder', 'scenarioOrder']), {
    keys: [],
    overrides: {},
  });
  return result;
}

export function routingRevision(routing, ui) {
  const order = routingUiPreferences(ui);
  return createHash('sha256')
    .update(JSON.stringify(Object.keys(order).length ? [routing ?? {}, order] : (routing ?? {})))
    .digest('hex');
}

export function patchGlobalConfig(patch, { expectedRoutingRevision } = {}) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    throw new Error('config patch must be a JSON object');
  }
  const file = globalConfigFilePath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  let saved = null;
  withStateLock(`${file}.lock`, () => {
    const latest = readGlobalConfigObject(file);
    if (
      expectedRoutingRevision !== undefined &&
      expectedRoutingRevision !== routingRevision(latest.routing, latest.ui)
    ) {
      const err = new Error('Routing configuration changed. Reload and review your changes.');
      err.code = 'ROUTING_CONFLICT';
      throw err;
    }
    const next = applyConfigPatch(latest, patch);
    writeGlobalConfigAtomic(file, next);
    saved = next;
  });
  return { path: file, config: saved };
}

function resolvePriorEffortInput(driver, prior) {
  const priorEffortInherit =
    prior.effort_inherit ?? (!driver.capabilities?.effortEncodedInModel && prior.effort == null);
  if (priorEffortInherit) return 'inherit';
  return prior.effort || undefined;
}

export function resolveJobModelAndEffort({ driver, model, effort, config, prior = null }) {
  if (!prior) return driver.resolveConfig({ kind: 'send', model, effort, config });
  if (typeof driver.resolveFollowupConfig === 'function') {
    return driver.resolveFollowupConfig({ prior, model, effort, config });
  }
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
    return driver.resolveConfig({ kind: 'send', model: 'inherit', effort, config });
  }
  const effortOnly = driver.resolveConfig({ kind: 'send', model: 'inherit', effort, config });
  return { model: prior.model, effort: effortOnly.effort };
}
