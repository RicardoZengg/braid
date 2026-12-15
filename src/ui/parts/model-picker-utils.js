const ADAPTER_MODELS_CACHE = new WeakMap();
const MODELS_CLIENT_CACHE_TTL_MS = 5 * 60 * 1000;

function cloneModelDefaults(defaults) {
  const out = {};
  for (const [k, v] of Object.entries(defaults || {})) {
    out[k] = v && typeof v === 'object' ? { ...v } : v;
  }
  return out;
}

const AGY_EFFORT_RE = /^(.*)-(low|medium|high|xhigh)$/iu;

function stripAgyEffortSuffix(modelId) {
  return String(modelId || '').replace(AGY_EFFORT_RE, '$1');
}

function agyModelMeta(modelId, mappings) {
  const raw = String(modelId || '').trim();
  const suffix = AGY_EFFORT_RE.exec(raw);
  const base = suffix ? suffix[1] : raw;
  const mapped = mappings?.[base] || mappings?.[base.toLowerCase()];
  const family = stripAgyEffortSuffix(typeof mapped === 'string' ? mapped : base);
  const supportsEffort =
    /^gemini-\d|^claude-(?:opus|sonnet|haiku)-|^(neon|hydrogen|carbon|opus|sonnet)$/iu.test(family);
  const efforts = supportsEffort ? ['low', 'medium', 'high'] : [];
  if (/^(?:gemini-4-)?(?:neon|hydrogen)$/iu.test(family)) efforts.push('xhigh');
  return { family, effort: supportsEffort && suffix ? suffix[2].toLowerCase() : null, efforts };
}

function matchModelChoice(targetId, choices, rawModel, targetMappings) {
  const raw = String(rawModel || '').trim();
  if (!raw || raw === 'inherit') return choices[0];
  const findExact = (id) =>
    id ? choices.find((c) => !c.isInherit && c.value === id) || null : null;
  const findByBase = (id) => {
    if (!id || id.includes('/')) return null;
    const suffix = `/${id}`;
    const hits = choices.filter((c) => !c.isInherit && c.value.endsWith(suffix));
    return hits.length === 1 ? hits[0] : null;
  };
  const matchCandidate = (id) => {
    const exact = findExact(id);
    if (exact) return exact;
    if (targetId === 'agy') {
      const family = stripAgyEffortSuffix(id).toLowerCase();
      const match = choices.find(
        (choice) => !choice.isInherit && stripAgyEffortSuffix(choice.value).toLowerCase() === family
      );
      if (match) return match;
    }
    return findByBase(id);
  };
  const direct = matchCandidate(raw);
  if (direct) return direct;
  if (targetMappings && typeof targetMappings === 'object') {
    const mapped = targetMappings[raw] || targetMappings[raw.toLowerCase()];
    if (typeof mapped === 'string' && mapped.trim()) {
      const mappedHit = matchCandidate(mapped.trim());
      if (mappedHit) return mappedHit;
    }
  }
  return null;
}

function writeAdapterModelsCache(adapter, payload) {
  if (!adapter || typeof adapter !== 'object' || !payload) return;
  ADAPTER_MODELS_CACHE.set(adapter, {
    targets: { ...(payload.targets || {}) },
    defaults: cloneModelDefaults(payload.defaults),
    mappings: payload.mappings ? { ...payload.mappings } : {},
    effective: { ...payload.effective },
    ts: Date.now(),
  });
}

function seedConfirmedDefaults(confirmedModelDefaults, defaults) {
  confirmedModelDefaults.clear();
  const map = defaults || {};
  for (const targetId of Object.keys(map)) {
    const entry = map[targetId];
    if (!entry || typeof entry !== 'object') continue;
    for (const key of ['model', 'effort', 'askModel', 'askEffort']) {
      if (Object.prototype.hasOwnProperty.call(entry, key)) {
        confirmedModelDefaults.set(`${targetId}:${key}`, { has: true, value: entry[key] });
      }
    }
  }
}

function hasTargetOverride(targetDefaults) {
  if (!targetDefaults) return false;
  return ['model', 'effort', 'askModel', 'askEffort'].some(
    (k) => targetDefaults[k] && targetDefaults[k] !== 'inherit'
  );
}
