import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { stripVTControlCharacters } from 'node:util';
import { BUILTIN_CONFIG, braidHomeDir } from './config.mjs';
import { DRIVER_CAPABILITIES } from './driver-capabilities.mjs';
import { isAgyEffortFamily } from './drivers/agy-protocol.mjs';
import { buildSpawnCommand, resolveTargetBinary, runSpawnCommandAsync } from './targets.mjs';

export const MODEL_TARGETS = ['agy', 'codex', 'dsh', 'claude', 'grok'];
export const MODELS_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
export const MODELS_DEGRADED_CACHE_TTL_MS = 60 * 1000;
export const MODELS_PROBE_TIMEOUT_MS = 20 * 1000;
export const MODELS_CACHE_VERSION = 2;

const EFFORT_SUFFIX_RE = /^(.*)-(low|medium|high|xhigh)$/i;
const EFFORT_ORDER = ['off', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
const AGY_EFFORTS = DRIVER_CAPABILITIES.agy.efforts;
const AGY_STANDARD_EFFORTS = AGY_EFFORTS.filter((effort) => effort !== 'xhigh');
const CODEX_EFFORTS = DRIVER_CAPABILITIES.codex.efforts;
const CLAUDE_EFFORTS = DRIVER_CAPABILITIES.claude.efforts;
const DSH_FALLBACK_EFFORTS = DRIVER_CAPABILITIES.dsh.efforts;
const GROK_EFFORTS = DRIVER_CAPABILITIES.grok.efforts;
// Where a target's model list comes from decides whether it may be cached: a network probe
// costs seconds, while local config is cheap to re-read and the owning app can rewrite it
// under us (magpie regenerates the codex catalog in place), so those are always read live.
const MODEL_SOURCES = {
  agy: 'probe',
  codex: 'files',
  dsh: 'files',
  claude: 'files',
  grok: 'files',
};
const inFlightProbes = new Map();

export function modelsCachePath() {
  return path.join(braidHomeDir(), 'models-cache.json');
}

function sortEfforts(list) {
  const unique = [...new Set((list || []).filter(Boolean).map((e) => String(e).toLowerCase()))];
  return unique.sort((a, b) => EFFORT_ORDER.indexOf(a) - EFFORT_ORDER.indexOf(b));
}

function cleanScalar(raw) {
  return String(raw || '')
    .replace(/\s+#.*$/u, '')
    .trim()
    .replace(/^["']|["']$/gu, '');
}

// `agy models` prints one line per model/effort pair: `<id>\t<label>` (or multi-space columns).
// Group the effort variants back into one picker entry per family.
export function parseAgyModels(stdout) {
  const grouped = new Map();
  for (const line of stripVTControlCharacters(String(stdout || '')).split(/\r?\n/u)) {
    const [rawId, ...labels] = line.trim().split(/\t| {2,}/u);
    if (!rawId || !labels.length || /\s/u.test(rawId)) continue;
    const labelText = labels.join(' ').trim();
    const match = EFFORT_SUFFIX_RE.exec(rawId);
    const family = match ? match[1] : rawId;
    const label = labelText || family;
    if (!grouped.has(family)) {
      grouped.set(family, {
        id: family,
        label: label.replace(/\s*\((?:low|medium|high|xhigh)\)$/iu, '') || family,
        efforts: [],
      });
    }
    if (match) grouped.get(family).efforts.push(match[2].toLowerCase());
  }
  return [...grouped.values()].map((m) => ({
    ...m,
    efforts: m.efforts.length
      ? sortEfforts(m.efforts)
      : isAgyEffortFamily(m.id)
        ? effortsForTarget('agy', m.id)
        : [],
  }));
}

export function parseCodexModelsCache(raw) {
  let parsed;
  try {
    parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
  } catch {
    return [];
  }
  const list = Array.isArray(parsed?.models) ? parsed.models : [];
  return list
    .filter((m) => m?.visibility !== 'hide')
    .map((m) => ({
      id: String(m?.slug || '').trim(),
      label: String(m?.display_name || m?.slug || '').trim(),
      efforts: CODEX_EFFORTS,
    }))
    .filter((m) => m.id);
}

// Profile patch layer shape:
//   models:
//     - id: group/deepseek-v4.1-flash
//       name: DeepSeek-V4.1-Flash · routing group
//       reasoningEfforts:
//         low: low
//         high: high
function createDshScanState() {
  return {
    models: [],
    defaultProvider: null,
    providersIndent: -1,
    currentProvider: null,
    entryProvider: null,
    modelsIndent: -1,
    effortIndent: -1,
    entry: null,
  };
}

function handleDshProviderLine(state, body, indent) {
  const defaultMatch = /^provider:\s*(.+)$/u.exec(body);
  if (defaultMatch) {
    if (!state.defaultProvider) state.defaultProvider = cleanScalar(defaultMatch[1]);
    return true;
  }
  if (/^providers:\s*$/u.test(body)) {
    state.providersIndent = indent;
    state.currentProvider = null;
    return true;
  }
  // Leaving the providers block must not leak the last provider into later models.
  if (state.providersIndent >= 0 && indent <= state.providersIndent) {
    state.providersIndent = -1;
    state.currentProvider = null;
    return false;
  }
  if (state.providersIndent >= 0 && indent === state.providersIndent + 2) {
    const keyMatch = /^(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9._-]+)):\s*$/u.exec(body);
    if (keyMatch) {
      state.currentProvider = keyMatch[1] || keyMatch[2] || keyMatch[3];
      return true;
    }
  }
  return false;
}

function handleDshModelLine(state, body, indent) {
  if (/^models:\s*$/u.test(body)) {
    state.modelsIndent = indent;
    state.entryProvider = state.currentProvider || state.defaultProvider;
    state.effortIndent = -1;
    state.entry = null;
    return;
  }
  if (state.modelsIndent < 0) return;
  if (indent <= state.modelsIndent) {
    state.modelsIndent = -1;
    state.effortIndent = -1;
    state.entry = null;
    return;
  }
  const idMatch = /^-\s*id:\s*(.+)$/u.exec(body);
  if (idMatch) {
    state.entry = {
      id: cleanScalar(idMatch[1]),
      label: cleanScalar(idMatch[1]),
      efforts: [],
      provider: state.entryProvider,
    };
    state.models.push(state.entry);
    state.effortIndent = -1;
    return;
  }
  if (!state.entry) return;
  if (state.effortIndent >= 0) {
    if (indent > state.effortIndent) {
      const effortMatch = /^([A-Za-z0-9_-]+):/u.exec(body);
      if (effortMatch) state.entry.efforts.push(effortMatch[1]);
      return;
    }
    // Dedented out of `reasoningEfforts:`: keep parsing this same line (e.g. `name:`).
    state.effortIndent = -1;
  }
  const nameMatch = /^name:\s*(.+)$/u.exec(body);
  if (nameMatch) {
    state.entry.label = cleanScalar(nameMatch[1]) || state.entry.id;
    return;
  }
  if (/^reasoningEfforts:\s*$/u.test(body)) state.effortIndent = indent;
}

export function parseDshProfileModels(yamlText) {
  const state = createDshScanState();
  for (const raw of String(yamlText || '').split(/\r?\n/u)) {
    const body = raw.trim();
    if (!body || body.startsWith('#')) continue;
    const indent = raw.length - raw.trimStart().length;
    if (handleDshProviderLine(state, body, indent)) continue;
    handleDshModelLine(state, body, indent);
  }
  const qualified = state.models.map((model) => {
    const prefix = model.provider || state.defaultProvider;
    return {
      id: prefix && !model.id.startsWith(`${prefix}/`) ? `${prefix}/${model.id}` : model.id,
      label: model.label,
      efforts: sortEfforts(model.efforts.length ? model.efforts : DSH_FALLBACK_EFFORTS),
    };
  });
  return { provider: state.defaultProvider, models: qualified };
}

export function effortsForTarget(target, modelId) {
  if (target === 'agy') {
    const raw = String(modelId || '').trim();
    const agyMap = BUILTIN_CONFIG.mappings?.agy || {};
    const mapped = agyMap[raw] || agyMap[raw.toLowerCase()] || raw;
    const match = EFFORT_SUFFIX_RE.exec(mapped);
    const family = match ? match[1] : mapped;
    return /^gemini-4-(neon|hydrogen)$/iu.test(family)
      ? [...AGY_EFFORTS]
      : [...AGY_STANDARD_EFFORTS];
  }
  if (target === 'codex') return [...CODEX_EFFORTS];
  if (target === 'claude') return [...CLAUDE_EFFORTS];
  if (target === 'dsh') return [...DSH_FALLBACK_EFFORTS];
  if (target === 'grok') return [...GROK_EFFORTS];
  return [];
}

function defaultRun(bin, args) {
  const spawnCmd = buildSpawnCommand(bin, args);
  const res = spawnSync(spawnCmd.cmd, spawnCmd.args, {
    encoding: 'utf8',
    timeout: MODELS_PROBE_TIMEOUT_MS,
    windowsHide: true,
    windowsVerbatimArguments: Boolean(spawnCmd.windowsVerbatimArguments),
  });
  return { status: res.status, stdout: res.stdout || '', stderr: res.stderr || '' };
}

function defaultRunAsync(bin, args) {
  return runSpawnCommandAsync(bin, args, MODELS_PROBE_TIMEOUT_MS);
}

function dshHomeDir(home) {
  return process.env.DSH_HOME || path.join(home, '.dsh');
}

// Every place DSH keeps a provider catalog: the root patch plus each profile patch.
function dshConfigCandidates(home, readdir) {
  const root = dshHomeDir(home);
  const files = [path.join(root, 'cordis.patch.yml')];
  let profiles = [];
  try {
    profiles = readdir(path.join(root, 'profiles'), { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && entry.name !== 'node_modules')
      .map((entry) => entry.name)
      .sort();
  } catch {}
  for (const name of profiles) files.push(path.join(root, 'profiles', name, 'cordis.patch.yml'));
  return files;
}

function mergeModelLists(lists) {
  const byId = new Map();
  for (const list of lists) {
    for (const model of list) {
      const existing = byId.get(model.id);
      if (!existing) {
        byId.set(model.id, { ...model, efforts: [...model.efforts] });
        continue;
      }
      existing.efforts = sortEfforts([...existing.efforts, ...model.efforts]);
    }
  }
  return [...byId.values()];
}

// DSH ships provider catalogs (deepseek-official and friends) inside the app bundle rather
// than in user config, so mirror the ids braid itself already maps for this target.
function builtinDshModels() {
  const provider = BUILTIN_CONFIG.defaults?.dsh?.provider || 'deepseek-official';
  const models = [];
  for (const id of new Set(Object.values(BUILTIN_CONFIG.mappings?.dsh || {}))) {
    if (!id || id.includes('/')) continue;
    models.push({ id: `${provider}/${id}`, label: id, efforts: [...DSH_FALLBACK_EFFORTS] });
  }
  return models;
}

function probeDshModels(deps, readFile) {
  const found = [];
  const used = [];
  for (const file of dshConfigCandidates(deps.home, deps.readdir)) {
    try {
      const parsed = parseDshProfileModels(readFile(file));
      if (!parsed.models.length) continue;
      found.push(parsed.models);
      used.push(file);
    } catch {}
  }
  // Builtin providers live in the app bundle, so keep them even when config declares others.
  const models = mergeModelLists([...found, builtinDshModels()]);
  if (!models.length) {
    return {
      source: 'missing',
      models: [],
      warning: 'no dsh profile models found; using shortcuts',
    };
  }
  if (!found.length) {
    return {
      source: 'dsh builtin defaults',
      models,
      warning: 'no dsh profile models found; using builtin provider defaults',
    };
  }
  const source = used.length === 1 ? used[0] : `dsh profiles (${used.length} files)`;
  return { source, models };
}

function resolveCodexCatalogFile(codexHome, readFile) {
  try {
    const toml = readFile(path.join(codexHome, 'config.toml'));
    const match = /^\s*model_catalog_json\s*=\s*"([^"]+)"/mu.exec(toml);
    if (!match) return null;
    const raw = match[1].trim();
    return path.isAbsolute(raw) ? raw : path.join(codexHome, raw);
  } catch {
    return null;
  }
}

function claudeManagedSettingsPath(platform = process.platform) {
  if (platform === 'win32') {
    const base = process.env.ProgramData || 'C:\\ProgramData';
    return path.join(base, 'ClaudeCode', 'managed-settings.json');
  }
  if (platform === 'darwin') return '/Library/Application Support/ClaudeCode/managed-settings.json';
  return '/etc/claude-code/managed-settings.json';
}

function builtinMappedModels(target, efforts) {
  const models = [];
  for (const id of new Set(Object.values(BUILTIN_CONFIG.mappings?.[target] || {}))) {
    if (id) models.push({ id, label: id, efforts: [...efforts] });
  }
  return models;
}

function probeJsonSettingsModels(files, efforts, builtin, labelPrefix, readFile) {
  const declared = [];
  let current = null;
  for (const file of files) {
    try {
      const settings = JSON.parse(readFile(file));
      if (Array.isArray(settings?.availableModels)) declared.push(...settings.availableModels);
      if (!current && typeof settings?.model === 'string' && settings.model.trim()) {
        current = settings.model.trim();
      }
    } catch {}
  }
  const fromSettings = declared
    .filter((id) => typeof id === 'string' && id.trim())
    .map((id) => ({ id: id.trim(), label: id.trim(), efforts: [...efforts] }));
  if (current) fromSettings.push({ id: current, label: current, efforts: [...efforts] });
  const models = mergeModelLists([fromSettings, builtin]);
  return {
    source: fromSettings.length ? `${labelPrefix} settings` : `${labelPrefix} aliases`,
    models,
  };
}

// Claude Code ships no model listing command: it takes aliases plus whatever
// `availableModels` permits in settings, so read those and keep the known aliases.
function probeClaudeModels(deps, readFile) {
  const files = [claudeManagedSettingsPath(), path.join(deps.home, '.claude', 'settings.json')];
  return probeJsonSettingsModels(
    files,
    CLAUDE_EFFORTS,
    builtinMappedModels('claude', CLAUDE_EFFORTS),
    'claude',
    readFile
  );
}

function builtinGrokModels() {
  return builtinMappedModels('grok', GROK_EFFORTS);
}

function probeGrokModels(deps, readFile) {
  const files = [
    path.join(deps.home, '.grok', 'settings.json'),
    path.join(deps.home, '.grok', 'config.json'),
  ];
  return probeJsonSettingsModels(files, GROK_EFFORTS, builtinGrokModels(), 'grok', readFile);
}

// agy lists every variant it can run; when the probe cannot reach the service keep the
// families braid already aliases so the picker still offers something usable.
function builtinAgyModels() {
  const seen = new Set();
  const models = [];
  for (const id of Object.values(BUILTIN_CONFIG.mappings?.agy || {})) {
    const family = String(id).replace(EFFORT_SUFFIX_RE, '$1');
    if (seen.has(family)) continue;
    seen.add(family);
    models.push({ id: family, label: family, efforts: effortsForTarget('agy', family) });
  }
  return models;
}

// Codex has no model listing command: it runs whatever `model` in config.toml names, and
// keeps the official catalog cache only while no custom catalog is configured.
function readCodexConfiguredModel(codexHome, readFile) {
  try {
    const toml = readFile(path.join(codexHome, 'config.toml'));
    const match = /^\s*model\s*=\s*"([^"]+)"/mu.exec(toml);
    return match ? match[1].trim() : null;
  } catch {
    return null;
  }
}

function parseAgyProbeResult(res) {
  const live = res?.status === 0 ? parseAgyModels(res.stdout) : [];
  if (!live.length) {
    return { source: 'agy aliases', models: builtinAgyModels(), warning: 'agy models failed' };
  }
  // The probe is authoritative: merging braid's alias families back in keeps
  // advertising families agy has already retired, which is exactly the drift the
  // picker must not show. The alias list is only a fallback for an unreachable probe.
  return { source: 'agy models', models: live };
}

function probeCodexModels(home, readFile) {
  const codexHome = path.join(home, '.codex');
  const configured = readCodexConfiguredModel(codexHome, readFile);
  const current = configured
    ? [{ id: configured, label: configured, efforts: [...CODEX_EFFORTS] }]
    : [];
  const candidates = [
    resolveCodexCatalogFile(codexHome, readFile),
    path.join(codexHome, 'models_cache.json'),
  ].filter(Boolean);
  for (const file of candidates) {
    try {
      const models = parseCodexModelsCache(readFile(file));
      if (!models.length) continue;
      return { source: file, models: mergeModelLists([models, current]) };
    } catch {}
  }
  const builtin = builtinMappedModels('codex', CODEX_EFFORTS);
  if (builtin.length) {
    return {
      source: 'codex aliases',
      models: mergeModelLists([current, builtin]),
      warning: 'no codex model catalog found',
    };
  }
  return { source: 'missing', models: current, warning: 'no codex model catalog found' };
}

function probeTarget(target, deps) {
  const { home, resolveBinary, run, readFile } = deps;
  if (target === 'agy') {
    const binary = resolveBinary(target);
    if (!binary) {
      return { source: 'agy aliases', models: builtinAgyModels(), warning: 'agy binary not found' };
    }
    return parseAgyProbeResult(run(binary, ['models']));
  }
  if (target === 'codex') return probeCodexModels(home, readFile);
  if (target === 'dsh') return probeDshModels(deps, readFile);
  if (target === 'claude') return probeClaudeModels(deps, readFile);
  if (target === 'grok') return probeGrokModels(deps, readFile);
  return { source: 'unknown', models: [], warning: `unknown target "${target}"` };
}

async function probeTargetAsync(target, deps) {
  if (target !== 'agy') return probeTarget(target, deps);
  const binary = deps.resolveBinary(target);
  if (!binary) {
    return { source: 'agy aliases', models: builtinAgyModels(), warning: 'agy binary not found' };
  }
  let res;
  try {
    res = await deps.runAsync(binary, ['models']);
  } catch {
    res = { status: 1, stdout: '', stderr: '' };
  }
  return parseAgyProbeResult(res);
}

function readCacheFile(cachePath, readFile) {
  try {
    const parsed = JSON.parse(readFile(cachePath));
    // A cache written by an older braid can hold families the probe has since dropped.
    return parsed?.version === MODELS_CACHE_VERSION ? parsed : null;
  } catch {
    return null;
  }
}

function isCacheHitFresh(hit, now) {
  if (!hit) return false;
  const ttl = hit.warning ? MODELS_DEGRADED_CACHE_TTL_MS : MODELS_CACHE_TTL_MS;
  return now - Number(hit.fetched_at || 0) < ttl;
}

function writeProbeCache(cachePath, cached, target, result, now) {
  // Drop entries a previous version may have cached for file-based targets.
  const kept = Object.fromEntries(
    Object.entries(cached?.targets || {}).filter(([id]) => MODEL_SOURCES[id] === 'probe')
  );
  const next = {
    version: MODELS_CACHE_VERSION,
    updated_at: new Date(now).toISOString(),
    targets: { ...kept, [target]: result },
  };
  try {
    fs.mkdirSync(path.dirname(cachePath), { recursive: true });
    fs.writeFileSync(cachePath, JSON.stringify(next, null, 2) + '\n');
  } catch {}
}

function resolveDeps(deps) {
  return {
    home: deps.home || os.homedir(),
    resolveBinary: deps.resolveBinary || resolveTargetBinary,
    run: deps.run || defaultRun,
    runAsync:
      deps.runAsync ||
      (deps.run ? (bin, args) => Promise.resolve(deps.run(bin, args)) : defaultRunAsync),
    readFile: deps.readFile || ((p) => fs.readFileSync(p, 'utf8')),
    readdir: deps.readdir || ((p, o) => fs.readdirSync(p, o)),
  };
}

function resolveDiscoveryContext(target, options = {}) {
  const {
    refresh = false,
    fast = false,
    cachePath = modelsCachePath(),
    writeCache = true,
    deps = {},
  } = options;
  const hasExplicitNow = options.now !== undefined;
  const now = hasExplicitNow ? options.now : Date.now();
  const resolved = resolveDeps(deps);
  const useCache = MODEL_SOURCES[target] === 'probe';
  const cached = useCache ? readCacheFile(cachePath, resolved.readFile) : null;
  const hit = cached?.targets?.[target];
  return {
    refresh,
    fast,
    cachePath,
    writeCache,
    hasExplicitNow,
    now,
    resolved,
    useCache,
    cached,
    hit,
  };
}

export function discoverTargetModels(target, options = {}) {
  const ctx = resolveDiscoveryContext(target, options);
  if (!ctx.refresh && isCacheHitFresh(ctx.hit, ctx.now)) {
    return { target, ...ctx.hit, cached: true };
  }
  const probed = probeTarget(target, ctx.resolved);
  const result = { target, ...probed, fetched_at: ctx.now, cached: false };
  if (ctx.writeCache && ctx.useCache) {
    writeProbeCache(ctx.cachePath, ctx.cached, target, result, ctx.now);
  }
  return result;
}

export function discoverAllModels(options = {}) {
  const targets = options.targets || MODEL_TARGETS;
  const discovered = {};
  for (const target of targets) discovered[target] = discoverTargetModels(target, options);
  return { ok: true, generatedAt: new Date().toISOString(), targets: discovered };
}

function startProbeFlight(target, ctx) {
  const flightKey = `${ctx.cachePath}::${target}`;
  const existing = inFlightProbes.get(flightKey);
  if (existing) return existing;
  const promise = (async () => {
    const probed = await probeTargetAsync(target, ctx.resolved);
    const fetchedAt = ctx.hasExplicitNow ? ctx.now : Date.now();
    const result = { target, ...probed, fetched_at: fetchedAt, cached: false };
    if (ctx.writeCache) {
      const latestCached = readCacheFile(ctx.cachePath, ctx.resolved.readFile);
      writeProbeCache(ctx.cachePath, latestCached, target, result, fetchedAt);
    }
    return result;
  })().finally(() => {
    if (inFlightProbes.get(flightKey) === promise) inFlightProbes.delete(flightKey);
  });
  inFlightProbes.set(flightKey, promise);
  return promise;
}

export async function discoverTargetModelsAsync(target, options = {}) {
  const ctx = resolveDiscoveryContext(target, options);
  if (!ctx.refresh && isCacheHitFresh(ctx.hit, ctx.now)) {
    return { target, ...ctx.hit, cached: true };
  }
  if (ctx.useCache) {
    const flight = startProbeFlight(target, ctx);
    if (ctx.fast && !ctx.refresh) {
      flight.catch(() => {});
      return {
        target,
        ...(ctx.hit || { source: 'agy aliases', models: builtinAgyModels() }),
        cached: Boolean(ctx.hit),
        pending_probe: true,
      };
    }
    return flight;
  }
  const probed = await probeTargetAsync(target, ctx.resolved);
  return { target, ...probed, fetched_at: ctx.now, cached: false };
}

export async function discoverAllModelsAsync(options = {}) {
  const targets = options.targets || MODEL_TARGETS;
  const entries = await Promise.all(
    targets.map(async (target) => [target, await discoverTargetModelsAsync(target, options)])
  );
  return { ok: true, generatedAt: new Date().toISOString(), targets: Object.fromEntries(entries) };
}
