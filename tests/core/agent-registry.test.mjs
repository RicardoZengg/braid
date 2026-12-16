import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { AGENT_IDS, AGENT_SPECS, getAgentSpec } from '../../src/agent-registry.mjs';
import { DRIVER_CAPABILITIES, DRIVER_IDS } from '../../src/driver-capabilities.mjs';
import { DRIVERS } from '../../src/drivers/index.mjs';
import { BUILTIN_CONFIG, TARGET_MODEL_SHORTCUTS } from '../../src/config-defaults.mjs';
import { enabledAgentsMap, loadEffectiveConfig } from '../../src/config.mjs';
import { CONFIG_SET_TARGETS } from '../../src/config-patch.mjs';
import { CANDIDATE_SPECS } from '../../src/targets.mjs';
import { CLI_CONTRACT_SPECS } from '../../src/contract-check.mjs';
import { MODEL_TARGETS, TARGET_MODEL_PROBES } from '../../src/model-catalog.mjs';
import { computeUsageCacheStats } from '../../src/context-window.mjs';
import { estimateUsageCostUsd } from '../../src/pricing.mjs';
import { normalizeJobUsage } from '../../src/usage-ledger.mjs';
import { renderCodexDrawReference } from '../../src/codex-draw-reference.mjs';
import {
  TARGET_DOCS,
  renderCodexHostTargetSkill,
  renderGrokSearchReference,
  renderTargetReferenceDocs,
} from '../../src/installer-templates.mjs';
import { ROOT_DIR } from '../helpers/paths.mjs';

const VALID_USAGE_MODES = new Set(['inclusive_cached', 'additive']);
const VALID_PRICING_FAMILIES = new Set(['gemini', 'openai', 'anthropic', 'deepseek', 'xai']);

function loadUiTargetPixelSvgs() {
  const iconsPath = path.join(ROOT_DIR, 'src', 'ui', 'parts', 'icons.js');
  const source = fs.readFileSync(iconsPath, 'utf8');
  return vm.runInNewContext(`${source}\n;TARGET_PIXEL_SVGS`, {});
}

function assertValidAgentDeclarativeFields(spec, id, uiTargetSvgs) {
  assert.ok(Object.isFrozen(spec));
  assert.ok(Object.isFrozen(spec.usageAccounting));
  assert.ok(VALID_USAGE_MODES.has(spec.usageAccounting.mode));
  assert.equal(typeof spec.usageAccounting.rejectCumulativeContext, 'boolean');
  assert.equal(typeof spec.usageAccounting.hasCacheWriteTokens, 'boolean');
  assert.ok(VALID_PRICING_FAMILIES.has(spec.pricingFamily));
  assert.ok(Number.isInteger(spec.helpProbeTimeoutMs) && spec.helpProbeTimeoutMs >= 1000);
  assert.equal(typeof spec.iconFamily, 'string');
  assert.ok(spec.iconFamily.length > 0);
  assert.ok(Object.isFrozen(spec.skill));
  assert.strictEqual(TARGET_DOCS[id], spec.skill);
  for (const key of ['title', 'defaultNote', 'effortsNote', 'strengths']) {
    assert.equal(typeof spec.skill[key], 'string', `${id}.skill.${key} must be a string`);
    assert.ok(spec.skill[key].length > 0, `${id}.skill.${key} must be non-empty`);
  }
  for (const optKey of ['agySelfNote', 'codexSelfNote', 'agyExtraSection', 'codexExtraSection']) {
    if (spec.skill[optKey] !== undefined) {
      assert.equal(typeof spec.skill[optKey], 'string');
      assert.ok(spec.skill[optKey].length > 0);
    }
  }
  if (spec.skill.referenceDocs !== undefined) {
    assert.ok(Object.isFrozen(spec.skill.referenceDocs));
    assert.ok(Array.isArray(spec.skill.referenceDocs) && spec.skill.referenceDocs.length > 0);
  }
  assert.equal(typeof uiTargetSvgs[id], 'string');
  assert.ok(uiTargetSvgs[id].includes('<svg'));
}

test('all target-agent registries stay in lockstep with AGENT_IDS', () => {
  const expected = [...AGENT_IDS].sort();
  const uiTargetSvgs = loadUiTargetPixelSvgs();
  assert.ok(expected.length >= 5);
  assert.deepEqual([...DRIVER_IDS].sort(), expected);
  assert.deepEqual(Object.keys(AGENT_SPECS).sort(), expected);
  assert.deepEqual(Object.keys(DRIVERS).sort(), expected);
  assert.deepEqual(Object.keys(DRIVER_CAPABILITIES).sort(), expected);
  assert.deepEqual(Object.keys(CANDIDATE_SPECS).sort(), expected);
  assert.deepEqual(Object.keys(CLI_CONTRACT_SPECS).sort(), expected);
  assert.deepEqual(Object.keys(TARGET_DOCS).sort(), expected);
  assert.deepEqual(Object.keys(uiTargetSvgs).sort(), expected);
  assert.deepEqual(Object.keys(TARGET_MODEL_SHORTCUTS).sort(), expected);
  assert.deepEqual(Object.keys(BUILTIN_CONFIG.defaults).sort(), expected);
  assert.deepEqual(Object.keys(BUILTIN_CONFIG.mappings).sort(), expected);
  assert.deepEqual([...CONFIG_SET_TARGETS].sort(), expected);
  assert.deepEqual([...MODEL_TARGETS].sort(), expected);
  assert.deepEqual(Object.keys(TARGET_MODEL_PROBES).sort(), expected);

  for (const id of AGENT_IDS) {
    const spec = getAgentSpec(id);
    const driver = DRIVERS[id];
    assert.equal(spec.id, id);
    assert.equal(driver.id, id);
    assert.equal(driver.displayName, spec.displayName);
    assert.equal(driver.installHint, spec.installHint);
    assert.strictEqual(driver.capabilities, spec.capabilities);
    assert.equal(typeof spec.capabilities.effortEncodedInModel, 'boolean');
    assert.ok(Array.isArray(spec.contract) && spec.contract.length > 0);
    assertValidAgentDeclarativeFields(spec, id, uiTargetSvgs);
  }
});

test('AGENT_SPECS drives usage accounting, pricing families, timeouts, and reference docs', () => {
  assert.deepEqual(getAgentSpec('codex').usageAccounting, {
    mode: 'inclusive_cached',
    rejectCumulativeContext: true,
    hasCacheWriteTokens: false,
  });
  assert.deepEqual(getAgentSpec('claude').usageAccounting, {
    mode: 'additive',
    rejectCumulativeContext: false,
    hasCacheWriteTokens: true,
  });
  for (const id of ['agy', 'dsh', 'grok']) {
    assert.deepEqual(getAgentSpec(id).usageAccounting, {
      mode: 'additive',
      rejectCumulativeContext: false,
      hasCacheWriteTokens: false,
    });
  }
  assert.equal(getAgentSpec('dsh').helpProbeTimeoutMs, 15000);
  for (const id of ['agy', 'codex', 'claude', 'grok']) {
    assert.equal(getAgentSpec(id).helpProbeTimeoutMs, 5000);
  }
  assert.deepEqual(
    Object.fromEntries(AGENT_IDS.map((id) => [id, getAgentSpec(id).pricingFamily])),
    { agy: 'gemini', codex: 'openai', claude: 'anthropic', dsh: 'deepseek', grok: 'xai' }
  );
  assert.deepEqual(Object.fromEntries(AGENT_IDS.map((id) => [id, getAgentSpec(id).iconFamily])), {
    agy: 'google',
    codex: 'openai',
    claude: 'claude',
    dsh: 'deepseek',
    grok: 'grok',
  });

  // Explicit model prefix beats target pricingFamily, while short aliases fall back to it.
  const agyClaude = estimateUsageCostUsd({
    target: 'agy',
    model: 'claude-opus-5-5-medium',
    usage: { input_tokens: 1_000_000 },
  });
  assert.equal(agyClaude.cost_usd, 15);
  assert.equal(
    estimateUsageCostUsd({
      target: 'claude',
      model: 'sonnet',
      usage: { input_tokens: 1_000_000 },
    }).cost_usd,
    3
  );
  assert.equal(
    estimateUsageCostUsd({
      target: 'grok',
      model: 'fast',
      usage: { input_tokens: 1_000_000 },
    }).cost_usd,
    0.3
  );
  // Preserve `'openai'` alias compatibility in context-window and pricing.
  assert.equal(
    computeUsageCacheStats({ target: 'openai', usage: { input_tokens: 1000, cached_tokens: 400 } })
      .input_includes_cache,
    true
  );
  assert.equal(
    estimateUsageCostUsd({
      target: 'openai',
      model: 'gpt-5',
      usage: { input_tokens: 1_000_000, cached_tokens: 400_000 },
    }).cost_usd,
    1.75
  );
  assert.equal(
    normalizeJobUsage({
      target: 'grok',
      usage: { input_tokens: 100, cached_tokens: 900, output_tokens: 10 },
    }).total_tokens,
    1010
  );
});

test('installer-templates skill output and reference docs stay lockstep with snapshots', () => {
  for (const id of AGENT_IDS) {
    const disk = fs
      .readFileSync(path.join(ROOT_DIR, 'skills', id, 'SKILL.md'), 'utf8')
      .replace(/\r\n/g, '\n');
    const rendered = renderCodexHostTargetSkill({
      targetId: id,
      braidBin: '<skill-dir>/../../bin/braid.mjs',
    });
    assert.equal(rendered, disk, `skills/${id}/SKILL.md drifted from AGENT_SPECS`);
  }
  const codexWin = renderTargetReferenceDocs('codex', 'agy', '/b/braid.mjs', 'win32');
  assert.equal(codexWin.length, 1);
  assert.equal(codexWin[0].fileName, 'draw.md');
  assert.equal(
    codexWin[0].content,
    renderCodexDrawReference({ hostMode: 'agy', braidBin: '/b/braid.mjs', platform: 'win32' })
  );
  const codexMcp = renderTargetReferenceDocs('codex', 'mcp', '<skill-dir>/../../bin/braid.mjs');
  assert.equal(codexMcp.length, 1);
  assert.equal(codexMcp[0].fileName, 'draw.md');
  assert.equal(
    codexMcp[0].content,
    renderCodexDrawReference({ hostMode: 'mcp', braidBin: '<skill-dir>/../../bin/braid.mjs' })
  );
  const grokRefs = renderTargetReferenceDocs('grok', 'agy', '/b/braid.mjs', 'darwin');
  assert.deepEqual(grokRefs, [
    { fileName: 'live-search.md', content: renderGrokSearchReference() },
  ]);
  for (const id of ['agy', 'claude', 'dsh', 'unknown']) {
    assert.deepEqual(renderTargetReferenceDocs(id, 'agy', '/b/braid.mjs', 'win32'), []);
  }
});

test('legacy agents.flow config loads cleanly without exposing flow in plugin agents', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'braid-legacy-flow-cfg-'));
  try {
    const cfgPath = path.join(tmp, 'config.json');
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({ agents: { flow: { enabled: false }, codex: { enabled: false } } })
    );
    const { config } = loadEffectiveConfig({ explicitConfigPath: cfgPath });
    const enabled = enabledAgentsMap(config);
    assert.equal(Object.hasOwn(enabled, 'flow'), false);
    assert.equal(enabled.codex, false);
    assert.equal(enabled.agy, true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
