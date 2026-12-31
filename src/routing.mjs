import fs from 'node:fs';
import path from 'node:path';
import { AGENT_SPECS } from './agent-registry.mjs';
import { MAX_INLINE_BYTES } from './cli-args.mjs';
import {
  isRoutingMode,
  isValidAutoSafeDelegateLimit,
  normalizeRoutingStringList,
  resolveEffectiveRouting,
} from './config-patch.mjs';
import { isAgentEnabled, loadEffectiveConfig } from './config.mjs';
import {
  effortsForAgyModel,
  extractAgyEffortSuffix,
  resolveAgyModel,
} from './drivers/agy-protocol.mjs';
import { detectSensitiveMatches, redactSensitiveText } from './guardrails.mjs';
import { invokeNativeReadonlyQuery, resolveCoreBackend } from './native-core.mjs';
import {
  readRoutingState,
  releaseSessionAutoDelegate,
  reserveSessionAutoDelegate,
  resolveEffectiveRoutingDepth,
  resolveRoutingSession,
  routingChannelKey,
} from './routing-state.mjs';
import { isExecutableFile, resolveTargetBinary } from './targets.mjs';

export { resolveEffectiveRouting, resolveEffectiveRoutingDepth };

export const SECONDARY_AGENT_IDS = new Set(['claude', 'grok']);
const ISOLATION_MODES = new Set(['none', 'readonly', 'worktree', 'any']);
const WINDOWS_DRIVE_RE = /^[A-Za-z]:\//u;
// PATH-resolution dominates Windows route cost (dozens of statSync per target), so keep a
// short TTL cache: stale by at most BINARY_CACHE_TTL_MS after installing a new harness.
const BINARY_CACHE_TTL_MS = 30_000;
const BINARY_CACHE_MAX_ENTRIES = 64;
const binaryCache = new Map();

function binaryCacheKey(id) {
  return [
    id,
    process.env.PATH || '',
    process.env.BRAID_HOME || '',
    process.env.BRAID_CONFIG_DIR || '',
    process.env.USERPROFILE || '',
    process.env.APPDATA || '',
    process.env.LOCALAPPDATA || '',
  ].join('\0');
}

function cachedResolveBinary(id) {
  const envVar = AGENT_SPECS[id]?.binary?.envVar;
  if (envVar && process.env[envVar]) {
    const binary = resolveTargetBinary(id);
    return path.isAbsolute(binary) && !isExecutableFile(binary) ? null : binary;
  }
  const key = binaryCacheKey(id);
  const cached = binaryCache.get(key);
  if (
    cached &&
    Date.now() - cached.at < BINARY_CACHE_TTL_MS &&
    (!cached.value || isExecutableFile(cached.value))
  ) {
    return cached.value;
  }
  const value = resolveTargetBinary(id);
  if (binaryCache.size >= BINARY_CACHE_MAX_ENTRIES) binaryCache.clear();
  binaryCache.set(key, { value, at: Date.now() });
  return value;
}

function isAbsolutePathLike(value) {
  return value.startsWith('/') || WINDOWS_DRIVE_RE.test(value);
}

function normalizePathText(raw) {
  const slashed = String(raw ?? '')
    .trim()
    .replace(/\\/gu, '/');
  if (!slashed) return '';
  const isUnc = slashed.startsWith('//');
  const text = isUnc
    ? `//${slashed.slice(2).replace(/\/{2,}/gu, '/')}`
    : slashed.replace(/\/{2,}/gu, '/');
  const isAbsolute = text.startsWith('/');
  const parts = [];
  for (const segment of text.split('/')) {
    if (!segment || segment === '.') continue;
    if (segment === '..') {
      if (parts.length && parts[parts.length - 1] !== '..') parts.pop();
      else if (!isAbsolute) parts.push('..');
    } else {
      parts.push(segment);
    }
  }
  const prefix = isUnc ? '//' : isAbsolute ? '/' : '';
  let out = prefix + parts.join('/');
  if (!out && isAbsolute) out = '/';
  if (out.length > prefix.length && out.endsWith('/')) out = out.slice(0, -1);
  const hasDrive = WINDOWS_DRIVE_RE.test(`${out}/`) || /^[A-Za-z]:$/u.test(parts[0] || '');
  return process.platform === 'win32' || hasDrive || isUnc ? out.toLowerCase() : out;
}

function resolveRouteCwd(rawCwd) {
  const raw = String(rawCwd ?? '').trim() || process.cwd();
  const slashed = raw.replace(/\\/gu, '/');
  if (WINDOWS_DRIVE_RE.test(slashed) || slashed.startsWith('//')) {
    return normalizePathText(slashed);
  }
  return normalizePathText(path.resolve(raw));
}

function resolveRoutePath(raw, baseDir = null) {
  const rawText = String(raw ?? '').trim();
  if (!rawText) return '';
  const slashed = rawText.replace(/\\/gu, '/');
  if (!isAbsolutePathLike(slashed)) {
    const base = baseDir || resolveRouteCwd(process.cwd());
    return normalizePathText(`${String(base).replace(/\/$/u, '')}/${slashed}`);
  }
  return normalizePathText(slashed);
}

function pathHitsRule(target, rule) {
  if (!target || !rule) return false;
  if (rule === '/') return target.startsWith('/');
  return target === rule || target.startsWith(`${rule}/`);
}

/** Lightweight `.git` ancestor walk: pure fs, no external git spawn. */
export function isGitWorkspace(cwd) {
  if (!cwd) return false;
  let current;
  try {
    current = path.resolve(String(cwd));
    if (!fs.statSync(current).isDirectory()) return false;
  } catch {
    return false;
  }
  for (let depth = 0; depth < 64; depth += 1) {
    if (
      fs.existsSync(path.join(current, '.git')) ||
      (fs.existsSync(path.join(current, 'HEAD')) &&
        fs.existsSync(path.join(current, 'objects')) &&
        fs.existsSync(path.join(current, 'refs')))
    ) {
      return true;
    }
    const parent = path.dirname(current);
    if (parent === current) return false;
    current = parent;
  }
  return false;
}

function normalizeIsolation(value) {
  if (typeof value !== 'string') return null;
  const mode = value.trim().toLowerCase();
  return ISOLATION_MODES.has(mode) ? mode : null;
}

function resolveNow(deps) {
  const value = typeof deps.now === 'function' ? deps.now() : deps.now;
  return Number.isFinite(Number(value)) ? Number(value) : Date.now();
}

function chooseAutoSafeIsolation(candidate, isolationReq, request) {
  const options = Array.isArray(candidate.isolation_options) ? candidate.isolation_options : [];
  const wantsWorktree = Boolean(request.worktree) || isolationReq.worktree;
  if (wantsWorktree) return options.includes('worktree') ? 'worktree' : null;
  if (isolationReq.readonly) return options.includes('readonly') ? 'readonly' : null;
  if (options.includes('readonly')) return 'readonly';
  return options.includes('worktree') ? 'worktree' : null;
}

function collectIsolationRequirement(request, scenarioCfg) {
  const requirement = {
    readonly: Boolean(request.requireReadonly),
    worktree: Boolean(request.requireWorktree),
    any: false,
  };
  for (const raw of [request.isolation, scenarioCfg.requireIsolation]) {
    const mode = normalizeIsolation(raw);
    if (mode === 'readonly') requirement.readonly = true;
    else if (mode === 'worktree') requirement.worktree = true;
    else if (mode === 'any') requirement.any = true;
  }
  return requirement;
}

function isolationLabel(requirement) {
  if (requirement.readonly && requirement.worktree) return 'readonly+worktree';
  if (requirement.readonly) return 'readonly';
  if (requirement.worktree) return 'worktree';
  if (requirement.any) return 'any';
  return 'none';
}

function normalizeTargetList(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const id = item.trim().toLowerCase();
    if (id && !out.includes(id)) out.push(id);
  }
  return out;
}

function buildCandidateChain(rawList, agentSpecs) {
  const chain = [];
  const seen = new Set();
  for (const item of rawList) {
    const target = String(item ?? '')
      .trim()
      .toLowerCase();
    if (!target || seen.has(target)) continue;
    seen.add(target);
    chain.push({ target, known: Object.hasOwn(agentSpecs, target) });
  }
  return chain;
}

// Match the model persisted by the worker, retaining shortcut and legacy base-model keys.
function resolveRouteChannel(id, model, effort, config, requiredEffort, reasons) {
  const mappings = config?.mappings?.[id];
  const mapped = mappings && Object.hasOwn(mappings, model) ? mappings[model] : model;
  const aliases = [mapped, model];
  if (id !== 'agy' || reasons.includes('unsupported_effort')) return aliases;
  const supported = effortsForAgyModel(model, config);
  if (requiredEffort && supported.length && !supported.includes(requiredEffort)) {
    reasons.push('unsupported_effort');
    return aliases;
  }
  try {
    const resolved = resolveAgyModel({ model, effort, config });
    // An override replaces the configured suffix. A different tier can still be healthy.
    if (resolved !== mapped && extractAgyEffortSuffix(mapped)) return [resolved];
    return [resolved, ...aliases];
  } catch {
    reasons.push('invalid_model_config');
    return aliases;
  }
}

function keepLocalResult({
  mode,
  scenario,
  callerHost,
  requiredIsolation,
  matchedRules,
  redaction,
  summary,
  routingDepth = 0,
  sessionBudget = null,
}) {
  return {
    decision: 'keep_local',
    mode,
    scenario,
    caller_host: callerHost,
    required_isolation: requiredIsolation,
    routing_depth: routingDepth,
    session_budget: sessionBudget,
    recommended: null,
    candidates: [],
    excluded: [],
    matched_rules: matchedRules,
    redaction,
    summary,
  };
}

/**
 * Deterministic routing evaluation (`off` / `suggest` / explicit `auto_safe`).
 * Never dispatches jobs and never persists health/statistics state.
 */
export function evaluateRoute(request = {}, deps = {}) {
  const req = request && typeof request === 'object' && !Array.isArray(request) ? request : {};
  const session = resolveRoutingSession(req, deps.env);
  const evaluation = evaluatePolicy(req, deps, session, resolveCoreBackend() !== 'js');
  return { ...evaluation, session_scope: session.scope };
}

function evaluateSessionRoute(req, deps, session) {
  const evaluation = evaluatePolicy(req, deps, session);
  return { ...evaluation, session_scope: session.scope };
}

function evaluatePolicy(req, deps, session, preview = false) {
  const workspaceRoot = req.cwd ? String(req.cwd) : process.cwd();
  const cwd = resolveRouteCwd(req.cwd);
  const config = deps.config ?? loadEffectiveConfig({ workspaceRoot }).config;
  const routing = resolveEffectiveRouting(config?.routing);
  const scenario = String(req.scenario ?? 'default').trim() || 'default';
  const scenarios =
    routing.scenarios && typeof routing.scenarios === 'object' && !Array.isArray(routing.scenarios)
      ? routing.scenarios
      : {};
  const scenarioCfg =
    Object.hasOwn(scenarios, scenario) &&
    scenarios[scenario] &&
    typeof scenarios[scenario] === 'object' &&
    !Array.isArray(scenarios[scenario])
      ? scenarios[scenario]
      : {};
  const globalMode = isRoutingMode(routing.mode) ? routing.mode : 'suggest';
  const scenarioMode = isRoutingMode(scenarioCfg.mode) ? scenarioCfg.mode : null;
  const effectiveMode =
    globalMode === 'off' || scenarioMode === 'off' ? 'off' : scenarioMode || globalMode;
  const effectiveDepth = resolveEffectiveRoutingDepth(req.depth, deps.env);
  const now = resolveNow(deps);
  const rawLimit = routing.maxAutoDelegatesPerSession;
  const limit =
    Number.isInteger(rawLimit) && rawLimit <= 0
      ? 0
      : isValidAutoSafeDelegateLimit(rawLimit)
        ? rawLimit
        : 3;
  let stateSnapshot = null;
  const routingState = () => {
    if (stateSnapshot) return stateSnapshot;
    if (deps.routingState && typeof deps.routingState === 'object') {
      stateSnapshot = deps.routingState;
    } else {
      try {
        stateSnapshot = readRoutingState({ now });
      } catch {
        stateSnapshot = { sessions: {}, cooldowns: {} };
      }
    }
    return stateSnapshot;
  };
  const sessions = routingState().sessions || {};
  const currentSession = sessions[session.key];
  const used =
    Number.isInteger(currentSession?.count) && currentSession.count > 0 ? currentSession.count : 0;
  const sessionBudget = { used, limit, remaining: Math.max(0, limit - used) };
  const prompt = typeof req.prompt === 'string' ? req.prompt : '';
  const redactedPrompt = redactSensitiveText(prompt);
  const detected = detectSensitiveMatches(prompt);
  const redaction = {
    detected_count: detected.count,
    types: detected.types,
    has_secrets: detected.count > 0 || redactedPrompt !== prompt,
  };
  const normalizedCallerHost = session.host;
  const isolationReq = collectIsolationRequirement(req, scenarioCfg);
  const requiredIsolation = isolationLabel(isolationReq);

  // Only previews use the bridge. Never forward process.env, binary paths or callback config.
  const nativePreview = (specs = {}, available = [], isGitRepo = false) => {
    if (!preview) return null;
    const { routing, defaults = {}, mappings = {}, agents = {}, ui = {} } = config;
    const agentSpecs = Object.fromEntries(
      Object.entries(specs).map(([id, spec]) => [
        id,
        {
          capabilities: spec?.capabilities ?? {},
          defaults: spec?.defaults ?? {},
        },
      ])
    );
    const request = Object.fromEntries(Object.entries(req).filter(([, v]) => v !== undefined));
    const facts = {
      cwd,
      now,
      agentSpecs,
      targetOrder: Object.keys(specs),
      available,
      isGitRepo,
      config: { routing: routing ?? {}, defaults, mappings, agents, ui },
      routingState: routingState(),
      workspaceKey: session.scope === 'host_workspace' ? session.key.split(':')[1] : '',
      env: {
        BRAID_ROUTING_DEPTH: effectiveDepth,
        BRAID_CALLER_HOST: session.host ?? null,
        BRAID_CALLER_SESSION_ID: session.id,
      },
    };
    const result = invokeNativeReadonlyQuery('policy.route', { request, facts });
    // A preview must never relax the host's sensitive-input boundary.
    if (result && redaction.has_secrets && !result.redaction.has_secrets) return null;
    return result;
  };

  if (effectiveMode === 'off') {
    return (
      nativePreview() ??
      keepLocalResult({
        mode: effectiveMode,
        scenario,
        callerHost: normalizedCallerHost,
        requiredIsolation,
        matchedRules: ['mode:off'],
        redaction,
        routingDepth: effectiveDepth,
        sessionBudget,
        summary: 'Routing is disabled (mode: off); keep work local.',
      })
    );
  }

  if (effectiveMode === 'auto_safe' && effectiveDepth >= 1) {
    return (
      nativePreview() ??
      keepLocalResult({
        mode: effectiveMode,
        scenario,
        callerHost: normalizedCallerHost,
        requiredIsolation,
        matchedRules: ['nested_depth_locked'],
        redaction,
        routingDepth: effectiveDepth,
        sessionBudget,
        summary:
          `Auto-safe dispatch is locked at nested routing depth ${effectiveDepth}; ` +
          'keep work local.',
      })
    );
  }

  const matchedRules = [];
  const denyTargets = [cwd];
  for (const rawFile of Array.isArray(req.files) ? req.files : []) {
    if (typeof rawFile !== 'string' || !rawFile.trim()) continue;
    denyTargets.push(resolveRoutePath(rawFile, cwd));
  }
  const denyPaths = normalizeRoutingStringList(routing.denyPaths) || [];
  for (const rawRule of denyPaths) {
    const normalizedRule = resolveRoutePath(rawRule, cwd);
    if (denyTargets.some((target) => pathHitsRule(target, normalizedRule))) {
      const label = `deny_path:${rawRule}`;
      if (!matchedRules.includes(label)) matchedRules.push(label);
    }
  }
  const promptLower = prompt.toLowerCase();
  const denyPatterns = normalizeRoutingStringList(routing.denyPatterns) || [];
  for (const rawRule of denyPatterns) {
    const needle = rawRule.toLowerCase();
    if (needle && promptLower.includes(needle)) {
      const label = `deny_pattern:${rawRule}`;
      if (!matchedRules.includes(label)) matchedRules.push(label);
    }
  }
  if (matchedRules.length > 0) {
    const native = nativePreview();
    if (
      native &&
      native.decision === 'keep_local' &&
      matchedRules.every((rule) => native.matched_rules.includes(rule))
    )
      return native;
    return keepLocalResult({
      mode: effectiveMode,
      scenario,
      callerHost: normalizedCallerHost,
      requiredIsolation,
      matchedRules,
      redaction,
      routingDepth: effectiveDepth,
      sessionBudget,
      summary: `Routing blocked by ${matchedRules.length} deny rule(s); keep work local.`,
    });
  }
  if (
    routing.activeProfile &&
    routing.profiles &&
    Object.hasOwn(routing.profiles, routing.activeProfile) &&
    routing.profiles[routing.activeProfile] &&
    typeof routing.profiles[routing.activeProfile] === 'object' &&
    !Array.isArray(routing.profiles[routing.activeProfile])
  ) {
    matchedRules.push(`profile:${routing.activeProfile}`);
  }

  const agentSpecs =
    deps.agentSpecs && typeof deps.agentSpecs === 'object' ? deps.agentSpecs : AGENT_SPECS;
  const resolveBinary =
    typeof deps.resolveBinary === 'function' ? deps.resolveBinary : cachedResolveBinary;
  const gitCheck =
    typeof deps.isGitRepo === 'function'
      ? deps.isGitRepo
      : deps.isGitRepo === null || deps.isGitRepo === undefined
        ? isGitWorkspace
        : () => Boolean(deps.isGitRepo);
  const gitRepo = Boolean(gitCheck(cwd));

  const scenarioCandidatesRaw = Array.isArray(scenarioCfg.candidates) ? scenarioCfg.candidates : [];
  const configCandidatesRaw = Array.isArray(routing.candidates) ? routing.candidates : [];
  const rawChain =
    scenarioCandidatesRaw.length > 0
      ? scenarioCandidatesRaw
      : configCandidatesRaw.length > 0
        ? configCandidatesRaw
        : Object.keys(agentSpecs);
  const chain = buildCandidateChain(rawChain, agentSpecs);
  const native = preview
    ? nativePreview(
        agentSpecs,
        chain
          .filter(({ target, known }) => known && resolveBinary(target))
          .map(({ target }) => target),
        gitRepo
      )
    : null;
  if (native && !deps.onCandidate) return native;
  const allowList = normalizeTargetList(scenarioCfg.allow);
  const denyList = normalizeTargetList(scenarioCfg.deny);
  const explicitNamed = new Set([
    ...normalizeTargetList(scenarioCandidatesRaw),
    ...normalizeTargetList(configCandidatesRaw),
    ...allowList,
  ]);
  const showSecondaryAgents = config?.ui?.showSecondaryAgents === true;
  const requestEffort =
    typeof req.effort === 'string' && req.effort.trim() ? req.effort.trim() : null;
  const scenarioEffort =
    typeof scenarioCfg.effort === 'string' && scenarioCfg.effort.trim()
      ? scenarioCfg.effort.trim()
      : null;
  const effectiveEffort = requestEffort || scenarioEffort;
  const cooldownEnabled =
    routing.cooldown && typeof routing.cooldown === 'object' && !Array.isArray(routing.cooldown)
      ? routing.cooldown.enabled !== false
      : true;

  const eligible = [];
  const excluded = [];
  let cooldownExcluded = false;
  for (const { target: id, known } of chain) {
    const reasons = [];
    if (denyList.includes(id)) reasons.push('scenario_denied');
    if (allowList.length > 0 && !allowList.includes(id)) reasons.push('scenario_not_allowed');
    if (!known) {
      deps.onCandidate?.({ target: id, model: null });
      reasons.push('unknown_target');
      excluded.push({ target: id, reasons });
      continue;
    }
    const spec = agentSpecs[id] || {};
    const caps =
      spec.capabilities && typeof spec.capabilities === 'object' ? spec.capabilities : {};
    const defaultEntry =
      config?.defaults?.[id] && typeof config.defaults[id] === 'object' ? config.defaults[id] : {};
    const specDefaults = spec.defaults && typeof spec.defaults === 'object' ? spec.defaults : {};
    const askModel = scenarioCfg.useAskModel === true ? defaultEntry.askModel : null;
    const rawModel = req.model || askModel || defaultEntry.model || specDefaults.model || null;
    const defaultEffort = defaultEntry.effort ?? specDefaults.effort ?? null;
    const effort = effectiveEffort || defaultEffort;
    if (effectiveEffort) {
      const efforts = Array.isArray(caps.efforts) ? caps.efforts : [];
      if (!efforts.includes(effectiveEffort)) reasons.push('unsupported_effort');
    }
    const channels = resolveRouteChannel(id, rawModel, effort, config, effectiveEffort, reasons);
    deps.onCandidate?.({ target: id, model: channels[0], effort });
    if (native) continue;
    let cooledUntil = null;
    if (cooldownEnabled) {
      const cooldownMap = routingState().cooldowns || {};
      const entry = channels
        .map((model) => cooldownMap[routingChannelKey(id, model)])
        .find((item) => Number.isFinite(item?.cooled_until) && item.cooled_until > now);
      if (entry) {
        reasons.push('channel_in_cooldown');
        cooledUntil = entry.cooled_until;
        cooldownExcluded = true;
      }
    }
    if (!isAgentEnabled(config, id)) reasons.push('agent_disabled');
    if (normalizedCallerHost && normalizedCallerHost === id) reasons.push('caller_host_self');
    if (SECONDARY_AGENT_IDS.has(id) && !showSecondaryAgents && !explicitNamed.has(id)) {
      reasons.push('secondary_agent_hidden');
    }
    if (!resolveBinary(id)) reasons.push('binary_unavailable');
    if (isolationReq.readonly && !caps.readonly) reasons.push('missing_readonly_capability');
    if (isolationReq.worktree && !gitRepo) reasons.push('worktree_requires_git_repo');
    if (isolationReq.any && !caps.readonly && !gitRepo) reasons.push('isolation_unavailable');
    if (reasons.length > 0) {
      excluded.push({ target: id, reasons, ...(cooledUntil ? { cooled_until: cooledUntil } : {}) });
      continue;
    }

    const isolationOptions = [];
    if (caps.readonly) isolationOptions.push('readonly');
    if (gitRepo) isolationOptions.push('worktree');
    const positiveReasons = [];
    if (scenarioCandidatesRaw.length > 0) positiveReasons.push('scenario_candidate');
    else if (configCandidatesRaw.length > 0) positiveReasons.push('configured_candidate');
    else positiveReasons.push('default_discovery');
    if (explicitNamed.has(id)) positiveReasons.push('explicitly_named');
    if (isolationReq.readonly && caps.readonly) positiveReasons.push('readonly_capable');
    if (isolationReq.worktree && gitRepo) positiveReasons.push('worktree_available');
    if (isolationReq.any) {
      positiveReasons.push(caps.readonly ? 'readonly_capable' : 'worktree_available');
    }
    if (effectiveEffort) positiveReasons.push('effort_supported');
    if (askModel && !req.model) positiveReasons.push('scenario_ask_model');
    eligible.push({
      target: id,
      model: rawModel,
      effort,
      isolation_options: isolationOptions,
      reasons: [...new Set(positiveReasons)],
    });
  }

  if (native) return native;
  const autoSafeWhitelisted =
    (normalizeRoutingStringList(routing.autoSafeScenarios) || []).includes(scenario) ||
    scenarioCfg.autoSafe === true ||
    (scenarioMode === 'auto_safe' && scenarioCfg.autoSafe !== false);
  const autoSafeRules = [];
  let decision = eligible.length > 0 ? 'suggest' : 'keep_local';
  let recommended = eligible[0] || null;
  let autoSafeIsolation = null;
  if (effectiveMode === 'auto_safe') {
    if (!autoSafeWhitelisted) autoSafeRules.push('auto_safe_not_whitelisted');
    if (redaction.has_secrets) autoSafeRules.push('secrets_detected_block_auto_safe');
    const strongCandidates = [];
    for (const candidate of eligible) {
      const isolation = chooseAutoSafeIsolation(candidate, isolationReq, req);
      if (isolation) strongCandidates.push({ candidate, isolation });
    }
    if (strongCandidates.length === 0) autoSafeRules.push('auto_safe_requires_isolation');
    if (sessionBudget.remaining <= 0) autoSafeRules.push('session_budget_exhausted');
    if (autoSafeRules.length === 0) {
      decision = 'auto_safe';
      recommended = strongCandidates[0].candidate;
      autoSafeIsolation = strongCandidates[0].isolation;
    }
  }
  if (cooldownExcluded && effectiveMode === 'auto_safe' && decision !== 'auto_safe') {
    autoSafeRules.push('channel_in_cooldown');
  }
  const rank = chain.findIndex(({ target }) => target === recommended?.target);
  const skipped = chain.slice(0, Math.max(0, rank)).map(
    ({ target }) =>
      excluded.find((item) => item.target === target) ?? {
        target,
        reasons: ['auto_safe_requires_isolation'],
      }
  );
  const isolationPart = requiredIsolation === 'none' ? '' : ` with isolation ${requiredIsolation}`;
  let summary;
  if (decision === 'auto_safe') {
    summary =
      `Auto-safe dispatch selected ${recommended.target} for scenario "${scenario}" ` +
      `with ${autoSafeIsolation} isolation; ${sessionBudget.remaining} session slot(s) left.`;
  } else if (decision === 'suggest') {
    summary =
      `Suggested ${recommended.target} for scenario "${scenario}"${isolationPart}; ` +
      `${excluded.length} candidate(s) excluded.`;
  } else {
    summary = `No eligible candidate for scenario "${scenario}"${isolationPart}; keep work local.`;
  }
  if (autoSafeRules.length > 0) {
    summary += ` Auto-safe unavailable: ${autoSafeRules.join(', ')}.`;
  }
  if (redaction.has_secrets) {
    summary += ` ${redaction.detected_count} potential secret(s) detected and redacted.`;
  }
  return {
    decision,
    mode: effectiveMode,
    scenario,
    caller_host: normalizedCallerHost,
    required_isolation: requiredIsolation,
    routing_depth: effectiveDepth,
    session_budget: sessionBudget,
    ...(autoSafeIsolation ? { auto_safe_isolation: autoSafeIsolation } : {}),
    recommended,
    ...(skipped.length && { fallback: { skipped, selected: recommended.target } }),
    candidates: eligible,
    excluded,
    matched_rules: [
      ...matchedRules,
      ...(effectiveMode === 'auto_safe'
        ? autoSafeRules
        : cooldownExcluded
          ? ['channel_in_cooldown']
          : []),
    ],
    redaction,
    summary,
  };
}

/**
 * Explicit auto-safe execution: evaluates first, atomically reserves one session slot, then
 * dispatches only inside real readonly/worktree isolation. A worktree failure rolls the slot back
 * and is returned as a failure — it never degrades to an unisolated writable dispatch.
 */
export async function dispatchAutoSafeRoute(request = {}, deps = {}) {
  const req = request && typeof request === 'object' && !Array.isArray(request) ? request : {};
  const session = resolveRoutingSession(req, deps.env);
  const evaluation = evaluateSessionRoute(req, deps, session);
  const prompt = typeof req.prompt === 'string' ? req.prompt : '';
  if (!prompt.trim() || Buffer.byteLength(prompt, 'utf8') > MAX_INLINE_BYTES) {
    const error = !prompt.trim()
      ? 'route --execute requires a non-empty task via --prompt, --prompt-file, or --stdin'
      : `task prompt exceeds ${MAX_INLINE_BYTES} bytes ceiling`;
    return { dispatched: false, reason: 'invalid_prompt', error, evaluation };
  }
  if (evaluation.decision !== 'auto_safe') {
    const reason = evaluation.matched_rules.includes('session_budget_exhausted')
      ? 'session_budget_exhausted'
      : 'policy_denied';
    return { ...evaluation, dispatched: false, reason };
  }
  const now = resolveNow(deps);
  const sessionKey = session.key;
  const reserved = reserveSessionAutoDelegate({
    sessionKey,
    maxPerSession: evaluation.session_budget?.limit ?? 3,
    now,
  });
  if (!reserved.ok) {
    return {
      dispatched: false,
      decision: 'auto_safe',
      reason: 'session_budget_exhausted',
      evaluation: {
        ...evaluation,
        session_budget: {
          used: reserved.count,
          limit: reserved.limit,
          remaining: 0,
        },
      },
    };
  }

  const isolation = evaluation.auto_safe_isolation;
  const target = evaluation.recommended.target;
  const options = {
    to: target,
    prompt,
    cwd: req.cwd || process.cwd(),
    explicitConfigPath: req.configPath || null,
    model: req.model || evaluation.recommended.model || undefined,
    effort: req.effort || evaluation.recommended.effort || undefined,
    callerHost: session.host,
    callerSessionId: session.id,
  };
  const requiresReadonly =
    req.requireReadonly === true ||
    String(req.isolation || '')
      .trim()
      .toLowerCase() === 'readonly' ||
    evaluation.required_isolation.includes('readonly');
  if (isolation === 'readonly' || requiresReadonly) options.readonly = true;
  if (isolation === 'worktree') {
    const wtName = typeof req.worktree === 'string' ? req.worktree.trim() : '';
    options.worktree = wtName && wtName.toLowerCase() !== 'auto' ? wtName : true;
  }

  try {
    const dispatchSend =
      typeof deps.dispatchSend === 'function'
        ? deps.dispatchSend
        : (await import('./dispatch-service.mjs')).dispatchSend;
    const sent = await dispatchSend(options);
    const job = sent?.record || sent;
    if (!job?.id) throw new Error('dispatch did not return a job');
    if (options.readonly && job.readonly !== true) {
      throw Object.assign(new Error('readonly isolation was not applied to the dispatched job'), {
        reason: 'isolation_failed',
      });
    }
    if (isolation === 'worktree' && !job.worktree_path) {
      throw Object.assign(new Error('worktree isolation was not created for the dispatched job'), {
        reason: 'isolation_failed',
      });
    }
    return { dispatched: true, decision: 'auto_safe', evaluation, job };
  } catch (error) {
    try {
      releaseSessionAutoDelegate({ sessionKey, now });
    } catch {}
    return {
      dispatched: false,
      decision: 'auto_safe',
      reason: error?.reason === 'isolation_failed' ? 'isolation_failed' : 'launch_failed',
      error: redactSensitiveText(error?.message || String(error)),
      evaluation,
    };
  }
}
