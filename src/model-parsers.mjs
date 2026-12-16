import { stripVTControlCharacters } from 'node:util';
import { DRIVER_CAPABILITIES, effortsForDriver } from './driver-capabilities.mjs';
import { effortsForAgyModel, isAgyEffortFamily } from './drivers/agy-protocol.mjs';

export const EFFORT_SUFFIX_RE = /^(.*)-(low|medium|high|xhigh)$/i;
const EFFORT_ORDER = ['off', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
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
