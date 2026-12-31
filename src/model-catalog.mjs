import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { AGENT_IDS } from './agent-registry.mjs';
import { BUILTIN_CONFIG, braidHomeDir } from './config.mjs';
import { replaceFile, withStateLock } from './state-lock.mjs';
import { invokeNativeRuntimeOp } from './native-core.mjs';
import {
  CLAUDE_EFFORTS,
  CODEX_EFFORTS,
  DSH_FALLBACK_EFFORTS,
  EFFORT_SUFFIX_RE,
  GROK_EFFORTS,
  cleanScalar,
  effortsForTarget,
  mergeModelLists,
  parseAgyModels,
  parseClaudeModelCapabilities,
  parseClaudeSettingsModels,
  parseCodexModelsCache,
  parseDshProfileModels,
  parseGrokConfigToml,
  parseGrokModelsOutput,
  sortEfforts,
} from './model-parsers.mjs';
import { buildSpawnCommand, resolveTargetBinary, runSpawnCommandAsync } from './targets.mjs';

export {
  cleanScalar,
  effortsForTarget,
  mergeModelLists,
  parseAgyModels,
  parseClaudeModelCapabilities,
  parseClaudeSettingsModels,
  parseCodexModelsCache,
  parseDshProfileModels,
  parseGrokConfigToml,
  parseGrokModelsOutput,
  sortEfforts,
};

export const MODEL_TARGETS = [...AGENT_IDS];
export const MODELS_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
export const MODELS_DEGRADED_CACHE_TTL_MS = 60 * 1000;
export const MODELS_PROBE_TIMEOUT_MS = 20 * 1000;
export const MODELS_CACHE_VERSION = 3;

// Where a target's model list comes from decides whether it may be cached: a network probe
// costs seconds, while local config is cheap to re-read and the owning app can rewrite it
// under us (magpie regenerates the codex catalog in place), so those are always read live.
const MODEL_SOURCES = {
  agy: 'probe',
  codex: 'files',
  dsh: 'files',
  claude: 'files',
  grok: 'probe',
};
const inFlightProbes = new Map();
const latestProbeGen = new Map();
let probeGenCounter = 0;

export function modelsCachePath() {
  return path.join(braidHomeDir(), 'models-cache.json');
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

function claudeHomeDir(home) {
  return home === os.homedir() && process.env.CLAUDE_CONFIG_DIR
    ? process.env.CLAUDE_CONFIG_DIR
    : path.join(home, '.claude');
}

function grokHomeDir(home) {
  return home === os.homedir() && process.env.GROK_HOME
    ? process.env.GROK_HOME
    : path.join(home, '.grok');
}

function readJsonFiles(files, readFile) {
  const parsed = [];
  for (const file of files) {
    try {
      const obj = JSON.parse(readFile(file));
      if (obj && typeof obj === 'object') parsed.push(obj);
    } catch {}
  }
  return parsed;
}

// Claude Code ships no model listing command: it takes `modelPicker.options`, `availableModels`,
// configured `model` / `ANTHROPIC_*_MODEL` env vars, plus known aliases unless replaced.
function probeClaudeModels(deps, readFile) {
  const claudeHome = claudeHomeDir(deps.home);
  const files = [
    ...(deps.home === os.homedir() ? [claudeManagedSettingsPath()] : []),
    path.join(claudeHome, 'settings.local.json'),
    path.join(claudeHome, 'settings.json'),
  ];
  const { hasSettingsModels, models } = parseClaudeSettingsModels(
    readJsonFiles(files, readFile),
    builtinMappedModels('claude', CLAUDE_EFFORTS)
  );
  return {
    source: hasSettingsModels ? 'claude settings' : 'claude aliases',
    models,
  };
}

function builtinGrokModels() {
  return builtinMappedModels('grok', GROK_EFFORTS);
}

function readGrokFileModels(deps) {
  const grokHome = grokHomeDir(deps.home);
  const tomlFiles = [
    path.join(grokHome, 'config.toml'),
    path.join(grokHome, 'managed_config.toml'),
    ...(deps.home === os.homedir() && process.platform !== 'win32'
      ? ['/etc/grok/managed_config.toml']
      : []),
  ];
  const byId = new Map();
  let defaultModel = null;
  let hasToml = false;
  for (const file of tomlFiles) {
    try {
      const parsed = parseGrokConfigToml(deps.readFile(file));
      if (!defaultModel && parsed.defaultModel) defaultModel = parsed.defaultModel;
      if (parsed.defaultModel || parsed.models.length) hasToml = true;
      for (const entry of parsed.models) {
        const existing = byId.get(entry.id);
        if (!existing) {
          byId.set(entry.id, { ...entry, efforts: entry.efforts ? [...entry.efforts] : null });
        } else {
          if (existing.label === existing.id && entry.label !== entry.id) {
            existing.label = entry.label;
          }
          if (!existing.efforts && entry.efforts) existing.efforts = [...entry.efforts];
        }
      }
    } catch {}
  }

  let hasLegacyJson = false;
  const legacyFiles = [path.join(grokHome, 'settings.json'), path.join(grokHome, 'config.json')];
  for (const settings of readJsonFiles(legacyFiles, deps.readFile)) {
    const ids = [];
    if (Array.isArray(settings.availableModels)) ids.push(...settings.availableModels);
    if (typeof settings.model === 'string' && settings.model.trim()) {
      ids.push(settings.model.trim());
      if (!defaultModel) defaultModel = settings.model.trim();
    }
    for (const rawId of ids) {
      const id = typeof rawId === 'string' ? rawId.trim() : '';
      if (!id) continue;
      hasLegacyJson = true;
      if (!byId.has(id)) byId.set(id, { id, label: id, efforts: null });
    }
  }

  const ordered = [];
  if (defaultModel) {
    const hit = byId.get(defaultModel) || { id: defaultModel, label: defaultModel, efforts: null };
    ordered.push(hit);
    byId.delete(defaultModel);
  }
  ordered.push(...byId.values());
  return { defaultModel, models: ordered, hasToml, hasLegacyJson };
}

function grokFileSource(fileInfo) {
  if (fileInfo.hasToml) return 'grok config';
  if (fileInfo.hasLegacyJson) return 'grok settings';
  return 'grok aliases';
}

function mergeGrokEntries(fileInfo, extraEntries) {
  const byId = new Map();
  for (const entry of fileInfo.models) {
    byId.set(entry.id, {
      id: entry.id,
      label: entry.label || entry.id,
      efforts: entry.efforts?.length ? [...entry.efforts] : [...GROK_EFFORTS],
    });
  }
  for (const entry of extraEntries) {
    if (!entry?.id || byId.has(entry.id)) continue;
    byId.set(entry.id, {
      id: entry.id,
      label: entry.label || entry.id,
      efforts: entry.efforts?.length ? [...entry.efforts] : [...GROK_EFFORTS],
    });
  }
  return [...byId.values()];
}

function buildGrokFallback(deps, warning) {
  const fileInfo = readGrokFileModels(deps);
  return {
    source: grokFileSource(fileInfo),
    models: mergeGrokEntries(fileInfo, builtinGrokModels()),
    ...(warning ? { warning } : {}),
  };
}

function parseGrokProbeResult(res, deps) {
  const fileInfo = readGrokFileModels(deps);
  const parsed = res?.status === 0 ? parseGrokModelsOutput(res.stdout) : { models: [] };
  if (!parsed.models.length) {
    return {
      source: grokFileSource(fileInfo),
      models: mergeGrokEntries(fileInfo, builtinGrokModels()),
      warning: 'grok models failed',
      retryable: true,
    };
  }
  const orderedIds = parsed.defaultModel
    ? [parsed.defaultModel, ...parsed.models.filter((id) => id !== parsed.defaultModel)]
    : parsed.models;
  const cliEntries = orderedIds.map((id) => ({ id, label: id, efforts: [...GROK_EFFORTS] }));
  return {
    source: 'grok models',
    models: mergeGrokEntries(fileInfo, cliEntries),
    config_model_ids: fileInfo.models.map((m) => m.id),
  };
}

function hydrateCachedGrok(hit, deps) {
  if (hit.source !== 'grok models') {
    const rebuilt = buildGrokFallback(deps, hit.warning);
    return { ...hit, ...rebuilt };
  }
  const fileInfo = readGrokFileModels(deps);
  const liveIds = new Set(fileInfo.models.map((m) => m.id));
  const prevConfigIds = Array.isArray(hit.config_model_ids) ? hit.config_model_ids : [];
  if (prevConfigIds.some((id) => !liveIds.has(id))) return null;
  if (!fileInfo.models.length) return hit;
  return { ...hit, models: mergeGrokEntries(fileInfo, hit.models || []) };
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
    return {
      source: 'agy aliases',
      models: builtinAgyModels(),
      warning: 'agy models failed',
      retryable: true,
    };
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

export const TARGET_MODEL_PROBES = {
  agy: {
    fastFallback: () => ({ source: 'agy aliases', models: builtinAgyModels() }),
    probeSync(deps) {
      const binary = deps.resolveBinary('agy');
      if (!binary) {
        return {
          source: 'agy aliases',
          models: builtinAgyModels(),
          warning: 'agy binary not found',
        };
      }
      return parseAgyProbeResult(deps.run(binary, ['models']));
    },
    async probeAsync(deps) {
      const binary = deps.resolveBinary('agy');
      if (!binary) {
        return {
          source: 'agy aliases',
          models: builtinAgyModels(),
          warning: 'agy binary not found',
        };
      }
      let res;
      try {
        res = await deps.runAsync(binary, ['models']);
      } catch {
        res = { status: 1, stdout: '', stderr: '' };
      }
      return parseAgyProbeResult(res);
    },
  },
  codex: { probeSync: (deps) => probeCodexModels(deps.home, deps.readFile) },
  dsh: { probeSync: (deps) => probeDshModels(deps, deps.readFile) },
  claude: { probeSync: (deps) => probeClaudeModels(deps, deps.readFile) },
  grok: {
    fastFallback: (deps) => buildGrokFallback(deps),
    hydrateCached: (hit, deps) => hydrateCachedGrok(hit, deps),
    probeSync(deps) {
      const binary = deps.resolveBinary('grok');
      if (!binary) return buildGrokFallback(deps, 'grok binary not found');
      return parseGrokProbeResult(deps.run(binary, ['models']), deps);
    },
    async probeAsync(deps) {
      const binary = deps.resolveBinary('grok');
      if (!binary) return buildGrokFallback(deps, 'grok binary not found');
      let res;
      try {
        res = await deps.runAsync(binary, ['models']);
      } catch {
        res = { status: 1, stdout: '', stderr: '' };
      }
      return parseGrokProbeResult(res, deps);
    },
  },
};

function probeTarget(target, deps) {
  const probe = TARGET_MODEL_PROBES[target];
  if (!probe) return { source: 'unknown', models: [], warning: `unknown target "${target}"` };
  return probe.probeSync(deps);
}

async function probeTargetAsync(target, deps) {
  const probe = TARGET_MODEL_PROBES[target];
  if (!probe) return { source: 'unknown', models: [], warning: `unknown target "${target}"` };
  return probe.probeAsync ? probe.probeAsync(deps) : probe.probeSync(deps);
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
  try {
    const dir = path.dirname(cachePath);
    fs.mkdirSync(dir, { recursive: true });
    withStateLock(`${cachePath}.lock`, () => {
      const latest = readCacheFile(cachePath, (p) => fs.readFileSync(p, 'utf8')) || cached;
      const prior = latest?.targets?.[target];
      if (result.warning && !prior?.warning && isCacheHitFresh(prior, now)) return;
      // Never let a slower, older probe overwrite a fresher result already committed on disk.
      if (prior && Number(prior.fetched_at || 0) > Number(result.fetched_at || 0)) {
        return;
      }
      // Drop entries a previous version may have cached for file-based targets.
      const kept = Object.fromEntries(
        Object.entries(latest?.targets || {}).filter(([id]) => MODEL_SOURCES[id] === 'probe')
      );
      const next = {
        version: MODELS_CACHE_VERSION,
        updated_at: new Date(now).toISOString(),
        targets: { ...kept, [target]: result },
      };
      const data = JSON.stringify(next, null, 2) + '\n';
      if (invokeNativeRuntimeOp('probe_cache_write', { path: path.resolve(cachePath), data }))
        return;
      const suffix = `${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
      const tmp = `${cachePath}.tmp-${suffix}`;
      try {
        fs.writeFileSync(tmp, data);
        replaceFile(tmp, cachePath);
      } finally {
        try {
          fs.rmSync(tmp, { force: true });
        } catch {}
      }
    });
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
  const probe = TARGET_MODEL_PROBES[target];
  if (!ctx.refresh && isCacheHitFresh(ctx.hit, ctx.now)) {
    const hit = probe?.hydrateCached ? probe.hydrateCached(ctx.hit, ctx.resolved) : ctx.hit;
    if (hit) return { target, ...hit, cached: true };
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
  if (existing && (!ctx.refresh || ctx.now <= existing.startedAt)) {
    return existing.promise;
  }
  const gen = ++probeGenCounter;
  latestProbeGen.set(flightKey, gen);
  const entry = { startedAt: ctx.now, gen, promise: null };
  const promise = (async () => {
    let probed;
    try {
      probed = await probeTargetAsync(target, ctx.resolved);
    } catch (err) {
      probed = {
        source: 'error',
        models: [],
        warning: (err && err.message) || 'probe failed',
        retryable: true,
      };
    }
    const fetchedAt = ctx.hasExplicitNow ? ctx.now : Date.now();
    const result = { target, ...probed, fetched_at: fetchedAt, cached: false };
    if (ctx.writeCache && probed.source !== 'error' && latestProbeGen.get(flightKey) === gen) {
      writeProbeCache(ctx.cachePath, ctx.cached, target, result, fetchedAt);
    }
    return result;
  })().finally(() => {
    if (inFlightProbes.get(flightKey) === entry) inFlightProbes.delete(flightKey);
  });
  entry.promise = promise;
  inFlightProbes.set(flightKey, entry);
  return promise;
}

export async function discoverTargetModelsAsync(target, options = {}) {
  const ctx = resolveDiscoveryContext(target, options);
  const probe = TARGET_MODEL_PROBES[target];
  if (!ctx.refresh && isCacheHitFresh(ctx.hit, ctx.now)) {
    const hit = probe?.hydrateCached ? probe.hydrateCached(ctx.hit, ctx.resolved) : ctx.hit;
    if (hit) return { target, ...hit, cached: true };
  }
  if (ctx.useCache) {
    if (options.deferProbe && !ctx.refresh) {
      const hydrated = ctx.hit
        ? probe?.hydrateCached
          ? probe.hydrateCached(ctx.hit, ctx.resolved)
          : ctx.hit
        : null;
      const fallback =
        hydrated ||
        (probe?.fastFallback
          ? probe.fastFallback(ctx.resolved)
          : { source: 'unknown', models: [] });
      return {
        target,
        ...fallback,
        cached: Boolean(hydrated),
        deferred: true,
      };
    }
    const flight = startProbeFlight(target, ctx);
    if (ctx.fast && !ctx.refresh) {
      flight.catch(() => {});
      const hydrated = ctx.hit
        ? probe?.hydrateCached
          ? probe.hydrateCached(ctx.hit, ctx.resolved)
          : ctx.hit
        : null;
      const fallback =
        hydrated ||
        (probe?.fastFallback
          ? probe.fastFallback(ctx.resolved)
          : { source: 'unknown', models: [] });
      return {
        target,
        ...fallback,
        cached: Boolean(hydrated),
        pending_probe: true,
      };
    }
    return flight;
  }
  try {
    const probed = await probeTargetAsync(target, ctx.resolved);
    return { target, ...probed, fetched_at: ctx.now, cached: false };
  } catch (err) {
    return {
      target,
      source: 'error',
      models: [],
      warning: (err && err.message) || 'probe failed',
      retryable: true,
      fetched_at: ctx.now,
      cached: false,
    };
  }
}

export async function discoverAllModelsAsync(options = {}) {
  const targets = options.targets || MODEL_TARGETS;
  const deferTargets = options.deferTargets;
  const entries = await Promise.all(
    targets.map(async (target) => [
      target,
      await discoverTargetModelsAsync(target, {
        ...options,
        deferProbe: Boolean(
          options.deferProbe ||
          (deferTargets &&
            (typeof deferTargets.has === 'function'
              ? deferTargets.has(target)
              : Array.isArray(deferTargets) && deferTargets.includes(target)))
        ),
      }),
    ])
  );
  return { ok: true, generatedAt: new Date().toISOString(), targets: Object.fromEntries(entries) };
}
