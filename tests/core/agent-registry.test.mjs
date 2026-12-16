import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AGENT_IDS, AGENT_SPECS, getAgentSpec } from '../../src/agent-registry.mjs';
import { DRIVER_CAPABILITIES, DRIVER_IDS } from '../../src/driver-capabilities.mjs';
import { DRIVERS } from '../../src/drivers/index.mjs';
import { BUILTIN_CONFIG, TARGET_MODEL_SHORTCUTS } from '../../src/config-defaults.mjs';
import { enabledAgentsMap, loadEffectiveConfig } from '../../src/config.mjs';
import { CONFIG_SET_TARGETS } from '../../src/config-patch.mjs';
import { CANDIDATE_SPECS } from '../../src/targets.mjs';
import { CLI_CONTRACT_SPECS } from '../../src/contract-check.mjs';
import { MODEL_TARGETS, TARGET_MODEL_PROBES } from '../../src/model-catalog.mjs';

test('all target-agent registries stay in lockstep with AGENT_IDS', () => {
  const expected = [...AGENT_IDS].sort();
  assert.ok(expected.length >= 5);
  assert.deepEqual([...DRIVER_IDS].sort(), expected);
  assert.deepEqual(Object.keys(AGENT_SPECS).sort(), expected);
  assert.deepEqual(Object.keys(DRIVERS).sort(), expected);
  assert.deepEqual(Object.keys(DRIVER_CAPABILITIES).sort(), expected);
  assert.deepEqual(Object.keys(CANDIDATE_SPECS).sort(), expected);
  assert.deepEqual(Object.keys(CLI_CONTRACT_SPECS).sort(), expected);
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
