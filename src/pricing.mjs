// Approximate API reference cost for a job's token usage. Never a billed amount: a harness's
// native cost always wins, and an unknown model yields `null` instead of a fabricated guess.
import { getAgentSpec } from './agent-registry.mjs';

const DEEPSEEK = { uncachedIn: 0.27, cacheRead: 0.07, out: 1.1 };
const DEEPSEEK_PRO = { uncachedIn: 0.55, cacheRead: 0.14, out: 2.19 };
const GEMINI = { uncachedIn: 1.25, cacheRead: 0.31, out: 10.0 };
const GEMINI_FLASH = { uncachedIn: 0.3, cacheRead: 0.075, out: 2.5 };
const CLAUDE_OPUS = { uncachedIn: 15.0, cacheRead: 1.5, out: 75.0 };
const CLAUDE_SONNET = { uncachedIn: 3.0, cacheRead: 0.3, out: 15.0 };
const CLAUDE_HAIKU = { uncachedIn: 0.8, cacheRead: 0.08, out: 4.0 };
const OPENAI = { uncachedIn: 2.5, cacheRead: 0.625, out: 10.0 };
const OPENAI_SMALL = { uncachedIn: 0.4, cacheRead: 0.1, out: 1.6 };
const GROK = { uncachedIn: 3.0, cacheRead: 0.75, out: 15.0 };
const GROK_SMALL = { uncachedIn: 0.3, cacheRead: 0.075, out: 0.5 };

const INPUT_KEYS = ['input_tokens', 'inputTokens', 'prompt_tokens', 'input'];
const CACHED_KEYS = [
  'cache_read_input_tokens',
  'cacheReadInputTokens',
  'cached_input_tokens',
  'cached_tokens',
  'cachedTokens',
  'cacheReadTokens',
];
const CACHE_WRITE_KEYS = ['cache_creation_input_tokens', 'cacheCreationInputTokens'];
const OUTPUT_KEYS = ['output_tokens', 'outputTokens', 'completion_tokens', 'output'];

function firstNumber(source, keys) {
  if (!source || typeof source !== 'object') return undefined;
  for (const key of keys) {
    const value = source[key];
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return value;
  }
  return undefined;
}

function claudeRates(name) {
  if (name.includes('opus')) return CLAUDE_OPUS;
  if (name.includes('haiku')) return CLAUDE_HAIKU;
  if (name.includes('sonnet')) return CLAUDE_SONNET;
  return null;
}

function geminiRates(name) {
  if (/hydrogen|flash/u.test(name)) return GEMINI_FLASH;
  if (/neon|carbon|argon|pro|3\.|2\.5/u.test(name)) return GEMINI;
  return null;
}

function openAiRates(name) {
  if (name.includes('gpt') || name.includes('codex') || /\b(?:o3|o4)\b/u.test(name)) {
    return /mini|nano|luna/u.test(name) ? OPENAI_SMALL : OPENAI;
  }
  if (name.includes('astra') || name.includes('sol') || name.includes('terra')) return OPENAI;
  if (name.includes('luna')) return OPENAI_SMALL;
  return null;
}

function deepSeekRates(name) {
  return /pro|r1|reasoner/u.test(name) ? DEEPSEEK_PRO : DEEPSEEK;
}

function xaiRates(name) {
  if (!/grok|build|fast|mini/u.test(name)) return null;
  return /fast|mini/u.test(name) ? GROK_SMALL : GROK;
}

const FAMILY_RATE_RESOLVERS = {
  anthropic: claudeRates,
  gemini: geminiRates,
  openai: openAiRates,
  deepseek: deepSeekRates,
  xai: xaiRates,
};

function pickRates(target, model) {
  const name = String(model || '').toLowerCase();
  const kind = String(target || '').toLowerCase();
  if (name.includes('claude')) return claudeRates(name);
  if (name.includes('gemini')) return geminiRates(name);
  const openAi = openAiRates(name);
  if (openAi) return openAi;
  if (name.includes('grok')) return xaiRates(name);
  if (name.includes('deepseek') || /v4|v3|flash|chat|r1|reasoner/u.test(name)) {
    return deepSeekRates(name);
  }
  const family = getAgentSpec(kind)?.pricingFamily || (kind === 'openai' ? 'openai' : null);
  const resolver = family ? FAMILY_RATE_RESOLVERS[family] : null;
  return resolver ? resolver(name) : null;
}

function includesCachedInput(target, usage) {
  if (typeof usage?.input_includes_cache === 'boolean') return usage.input_includes_cache;
  if (typeof usage?.cached_input_tokens === 'number') return true;
  const kind = String(target || '').toLowerCase();
  const accounting = getAgentSpec(kind)?.usageAccounting;
  if (accounting) return accounting.mode === 'inclusive_cached';
  return kind === 'openai';
}

function costFor(usage, rates, includes) {
  const input = firstNumber(usage, INPUT_KEYS) || 0;
  const cached = firstNumber(usage, CACHED_KEYS) || 0;
  const cacheWrite = firstNumber(usage, CACHE_WRITE_KEYS) || 0;
  const output = firstNumber(usage, OUTPUT_KEYS) || 0;
  if (input === 0 && cached === 0 && cacheWrite === 0 && output === 0) return null;
  const uncached = includes ? Math.max(0, input - cached) : input + cacheWrite;
  const cost =
    (uncached * rates.uncachedIn + cached * rates.cacheRead + output * rates.out) / 1_000_000;
  return Number(cost.toFixed(6));
}

export function estimateUsageCostUsd({ target, model, usage, nativeCostUsd } = {}) {
  if (typeof nativeCostUsd === 'number' && Number.isFinite(nativeCostUsd) && nativeCostUsd > 0) {
    return { cost_usd: nativeCostUsd, cost_kind: 'native' };
  }
  const rates = pickRates(target, model);
  if (!rates) return { cost_usd: null, cost_kind: null };
  const cost = costFor(usage, rates, includesCachedInput(target, usage));
  if (cost === null) return { cost_usd: null, cost_kind: null };
  return { cost_usd: cost, cost_kind: 'estimated' };
}
