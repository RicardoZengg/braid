import { stripVTControlCharacters } from 'node:util';
import { DRIVER_CAPABILITIES, effortsForDriver } from './driver-capabilities.mjs';
import { effortsForAgyModel, isAgyEffortFamily } from './drivers/agy-protocol.mjs';

export const EFFORT_SUFFIX_RE = /^(.*)-(low|medium|high|xhigh)$/i;
const CLAUDE_CONTEXT_SUFFIX_RE = /\[\d+[mk]\]$/iu;
const CLAUDE_ALIAS_ENV_KEYS = {
  opus: 'ANTHROPIC_DEFAULT_OPUS_MODEL',
  sonnet: 'ANTHROPIC_DEFAULT_SONNET_MODEL',
  haiku: 'ANTHROPIC_DEFAULT_HAIKU_MODEL',
  fable: 'ANTHROPIC_DEFAULT_FABLE_MODEL',
};
const CLAUDE_ENV_MODEL_KEYS = [
  'ANTHROPIC_MODEL',
  'ANTHROPIC_DEFAULT_OPUS_MODEL',
  'ANTHROPIC_DEFAULT_SONNET_MODEL',
  'ANTHROPIC_DEFAULT_HAIKU_MODEL',
  'ANTHROPIC_DEFAULT_FABLE_MODEL',
  'ANTHROPIC_SMALL_FAST_MODEL',
];
const EFFORT_ORDER = ['off', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
const KNOWN_EFFORTS = new Set(EFFORT_ORDER);
export const CODEX_EFFORTS = DRIVER_CAPABILITIES.codex.efforts;
export const CLAUDE_EFFORTS = DRIVER_CAPABILITIES.claude.efforts;
export const DSH_FALLBACK_EFFORTS = DRIVER_CAPABILITIES.dsh.efforts;
export const GROK_EFFORTS = DRIVER_CAPABILITIES.grok.efforts;
const TARGET_EFFORT_RESOLVERS = { agy: effortsForAgyModel };

export function effortsForTarget(target, modelId) {
  const resolver = TARGET_EFFORT_RESOLVERS[target];
  return resolver ? resolver(modelId) : effortsForDriver(target);
}

export function sortEfforts(list) {
  const unique = [...new Set((list || []).filter(Boolean).map((e) => String(e).toLowerCase()))];
  return unique.sort((a, b) => EFFORT_ORDER.indexOf(a) - EFFORT_ORDER.indexOf(b));
}

export function cleanScalar(raw) {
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

export function mergeModelLists(lists) {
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

export function parseClaudeModelCapabilities(raw) {
  const map = new Map();
  for (const part of String(raw || '').split(';')) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const key = part.slice(0, eq).trim().toLowerCase();
    const tokens = new Set(
      part
        .slice(eq + 1)
        .split(',')
        .map((t) => t.trim().toLowerCase())
        .filter(Boolean)
    );
    if (!key || !tokens.size) continue;
    const hasEffort =
      tokens.has('effort') || tokens.has('xhigh_effort') || tokens.has('max_effort');
    if (!hasEffort) continue;
    const efforts = ['low', 'medium', 'high'];
    if (tokens.has('xhigh_effort')) efforts.push('xhigh');
    if (tokens.has('max_effort')) efforts.push('max');
    map.set(key, sortEfforts(efforts));
  }
  return map;
}

function lookupClaudeEfforts(id, env, capabilities) {
  if (!capabilities.size) return [...CLAUDE_EFFORTS];
  const tryLookup = (candidate) => {
    const norm = String(candidate || '')
      .trim()
      .toLowerCase();
    if (!norm) return null;
    const direct = capabilities.get(norm);
    if (direct) return [...direct];
    const stripped = norm.replace(CLAUDE_CONTEXT_SUFFIX_RE, '');
    if (stripped !== norm && capabilities.has(stripped)) return [...capabilities.get(stripped)];
    return null;
  };
  const own = tryLookup(id);
  if (own) return own;
  const bareAlias = String(id || '')
    .trim()
    .toLowerCase()
    .replace(CLAUDE_CONTEXT_SUFFIX_RE, '');
  const aliasEnvKey = CLAUDE_ALIAS_ENV_KEYS[bareAlias];
  if (aliasEnvKey && env[aliasEnvKey]) {
    const aliased = tryLookup(env[aliasEnvKey]);
    if (aliased) return aliased;
  }
  return [...CLAUDE_EFFORTS];
}

function collectClaudeSettingsEntries(settingsList) {
  const env = {};
  const declared = [];
  let hasPickerOptions = false;
  let replaceBuiltInOptions = null;
  const pushEntry = (rawId, rawLabel) => {
    const id = typeof rawId === 'string' ? rawId.trim() : '';
    if (!id) return;
    const label = typeof rawLabel === 'string' && rawLabel.trim() ? rawLabel.trim() : id;
    declared.push({ id, label });
  };
  for (const settings of settingsList || []) {
    if (!settings || typeof settings !== 'object') continue;
    if (settings.env && typeof settings.env === 'object') {
      for (const [k, v] of Object.entries(settings.env)) {
        if (!Object.hasOwn(env, k) && typeof v === 'string' && v.trim()) env[k] = v.trim();
      }
    }
    const picker = settings.modelPicker;
    if (Array.isArray(picker?.options) && picker.options.length) {
      hasPickerOptions = true;
      if (replaceBuiltInOptions === null && typeof picker.replaceBuiltInOptions === 'boolean') {
        replaceBuiltInOptions = picker.replaceBuiltInOptions;
      }
      for (const opt of picker.options) {
        if (typeof opt === 'string') pushEntry(opt, opt);
        else if (opt && typeof opt === 'object') pushEntry(opt.model || opt.id, opt.label);
      }
    }
    if (Array.isArray(settings.availableModels)) {
      for (const item of settings.availableModels) {
        if (typeof item === 'string') pushEntry(item, item);
        else if (item && typeof item === 'object') pushEntry(item.model || item.id, item.label);
      }
    }
    if (typeof settings.model === 'string') pushEntry(settings.model, settings.model);
  }
  for (const key of CLAUDE_ENV_MODEL_KEYS) {
    if (env[key]) pushEntry(env[key], env[key]);
  }
  return { env, declared, hasPickerOptions, replaceBuiltInOptions: replaceBuiltInOptions === true };
}

export function parseClaudeSettingsModels(settingsList, builtinModels = []) {
  const { env, declared, hasPickerOptions, replaceBuiltInOptions } =
    collectClaudeSettingsEntries(settingsList);
  const capabilities = parseClaudeModelCapabilities(env.CLAUDE_CODE_MODEL_CAPABILITIES);
  const byId = new Map();
  const add = (id, label) => {
    if (!id) return;
    const existing = byId.get(id);
    if (existing) {
      if (existing.label === existing.id && label && label !== id) existing.label = label;
      return;
    }
    byId.set(id, { id, label: label || id, efforts: lookupClaudeEfforts(id, env, capabilities) });
  };
  for (const entry of declared) add(entry.id, entry.label);
  if (!(replaceBuiltInOptions && hasPickerOptions)) {
    for (const model of builtinModels) add(model.id, model.label);
  }
  return { hasSettingsModels: declared.length > 0, models: [...byId.values()] };
}

function stripTomlComment(line) {
  let quote = null;
  let escaped = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quote === '"') {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') quote = null;
    } else if (quote === "'") {
      if (ch === "'") quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '#') {
      return line.slice(0, i);
    }
  }
  return line;
}

function decodeTomlString(raw) {
  const text = String(raw || '').trim();
  if (!text) return '';
  if (text.startsWith('"') && text.endsWith('"') && text.length >= 2) {
    return text.slice(1, -1).replace(/\\(["\\])/gu, '$1');
  }
  if (text.startsWith("'") && text.endsWith("'") && text.length >= 2) {
    return text.slice(1, -1);
  }
  return text;
}

function parseTomlStringArray(raw) {
  const values = [];
  const tokenRe = /"((?:[^"\\]|\\.)*)"|'([^']*)'/gu;
  let match;
  while ((match = tokenRe.exec(raw)) !== null) {
    const val = match[1] !== undefined ? match[1].replace(/\\(["\\])/gu, '$1') : match[2];
    if (val.trim()) values.push(val.trim());
  }
  return values;
}

function matchGrokModelHeader(body) {
  const quoted = /^\[model\."((?:[^"\\]|\\.)+)"\]$/u.exec(body);
  if (quoted) return quoted[1].replace(/\\(["\\])/gu, '$1').trim();
  const literal = /^\[model\.'([^']+)'\]$/u.exec(body);
  if (literal) return literal[1].trim();
  const bare = /^\[model\.([A-Za-z0-9_-]+)\]$/u.exec(body);
  if (bare) return bare[1].trim();
  return null;
}

function parseValidGrokEfforts(raw) {
  const known = parseTomlStringArray(raw)
    .map((e) => e.toLowerCase())
    .filter((e) => KNOWN_EFFORTS.has(e));
  return sortEfforts(known);
}

function applyGrokModelField(entry, key, val) {
  if (key === 'name') {
    const label = decodeTomlString(val);
    if (label) entry.label = label;
    return null;
  }
  if (key !== 'reasoning_efforts' || !val.startsWith('[')) return null;
  if (val.includes(']')) {
    const efforts = parseValidGrokEfforts(val);
    if (efforts.length) entry.efforts = efforts;
    return null;
  }
  return val;
}

export function parseGrokConfigToml(tomlText) {
  let section = null;
  let defaultModel = null;
  let pendingArray = null;
  const byId = new Map();

  for (const rawLine of String(tomlText || '').split(/\r?\n/u)) {
    const body = stripTomlComment(rawLine).trim();
    if (!body) continue;
    if (pendingArray !== null && section?.kind === 'model' && !body.startsWith('[')) {
      pendingArray += ` ${body}`;
      if (body.includes(']')) {
        const efforts = parseValidGrokEfforts(pendingArray);
        if (efforts.length) section.entry.efforts = efforts;
        pendingArray = null;
      }
      continue;
    }
    if (body.startsWith('[') && body.endsWith(']')) {
      pendingArray = null;
      if (body === '[models]') {
        section = { kind: 'models' };
      } else {
        const id = matchGrokModelHeader(body);
        if (id) {
          if (!byId.has(id)) byId.set(id, { id, label: id, efforts: null });
          section = { kind: 'model', entry: byId.get(id) };
        } else {
          section = null;
        }
      }
      continue;
    }
    const eq = body.indexOf('=');
    if (eq <= 0 || !section) continue;
    const key = body.slice(0, eq).trim();
    const val = body.slice(eq + 1).trim();
    if (section.kind === 'models' && key === 'default') {
      const parsed = decodeTomlString(val);
      if (parsed) defaultModel = parsed;
    } else if (section.kind === 'model') {
      pendingArray = applyGrokModelField(section.entry, key, val);
    }
  }

  return { defaultModel, models: [...byId.values()] };
}

export function parseGrokModelsOutput(stdout) {
  let defaultModel = null;
  let inAvailable = false;
  const models = [];
  const seen = new Set();
  for (const rawLine of stripVTControlCharacters(String(stdout || '')).split(/\r?\n/u)) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    const defaultMatch = /^Default model:\s*(\S+)/iu.exec(trimmed);
    if (defaultMatch) {
      defaultModel = defaultMatch[1].trim();
      continue;
    }
    if (/^Available models:\s*$/iu.test(trimmed)) {
      inAvailable = true;
      continue;
    }
    if (!inAvailable) continue;
    const itemMatch = /^[-*]\s+(\S+)(?:\s+\([^)]*\))*$/iu.exec(trimmed);
    if (!itemMatch) continue;
    const id = itemMatch[1].trim();
    if (id && !seen.has(id)) {
      seen.add(id);
      models.push(id);
    }
  }
  return { defaultModel, models };
}
