import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  DRIVER_CAPABILITIES,
  DRIVER_IDS,
  effortsForDriver,
  getDriverCapabilities,
} from '../../src/driver-capabilities.mjs';
import {
  effortsForTarget,
  parseCodexModelsCache,
  parseDshProfileModels,
} from '../../src/model-catalog.mjs';
import {
  CONFIG_PROVENANCE,
  CONFIG_PROVENANCE_ORDER,
  configProvenanceForScope,
  describeConfigProvenance,
} from '../../src/config.mjs';
import { DRIVERS } from '../../src/drivers/index.mjs';
import { runBraidInHome, withTempWorkspace } from '../helpers/sidebar.mjs';

const EXPECTED_CAPABILITIES = {
  agy: {
    efforts: ['low', 'medium', 'high', 'xhigh'],
    supportsResume: true,
    nativeSteer: false,
    supportsSandbox: true,
    readonly: true,
    defaultContextLimit: 1_000_000,
    supportsContextSuffix: false,
    effortEncodedInModel: true,
  },
  codex: {
    efforts: ['none', 'minimal', 'low', 'medium', 'high', 'xhigh'],
    supportsResume: true,
    nativeSteer: false,
    supportsSandbox: true,
    readonly: true,
    defaultContextLimit: 400_000,
    supportsContextSuffix: false,
    effortEncodedInModel: false,
  },
  claude: {
    efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    supportsResume: true,
    nativeSteer: false,
    supportsSandbox: true,
    readonly: true,
    defaultContextLimit: 200_000,
    supportsContextSuffix: true,
    effortEncodedInModel: false,
  },
  dsh: {
    efforts: ['off', 'low', 'high', 'max'],
    supportsResume: true,
    nativeSteer: false,
    supportsSandbox: true,
    readonly: true,
    defaultContextLimit: 1_048_576,
    supportsContextSuffix: false,
    effortEncodedInModel: false,
  },
  grok: {
    efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    supportsResume: true,
    nativeSteer: false,
    supportsSandbox: true,
    readonly: true,
    defaultContextLimit: 256_000,
    supportsContextSuffix: false,
    effortEncodedInModel: false,
  },
};

const DSH_PLAIN_YAML = ['provider: demo', 'models:', '  - id: plain-model'].join('\n');

test('five-driver capability table matches the spec contract', () => {
  assert.deepEqual([...DRIVER_IDS], ['agy', 'codex', 'claude', 'dsh', 'grok']);
  for (const id of DRIVER_IDS) {
    assert.deepEqual(DRIVER_CAPABILITIES[id], EXPECTED_CAPABILITIES[id], id);
    assert.deepEqual(getDriverCapabilities(id), DRIVER_CAPABILITIES[id]);
    assert.deepEqual(effortsForDriver(id), EXPECTED_CAPABILITIES[id].efforts);
  }
  assert.equal(getDriverCapabilities('unknown'), null);
  assert.deepEqual(effortsForDriver('unknown'), []);
});

test('every driver exposes the shared capability record by reference', () => {
  assert.deepEqual(Object.keys(DRIVERS).sort(), [...DRIVER_IDS].sort());
  for (const id of DRIVER_IDS) {
    assert.equal(DRIVERS[id].capabilities, DRIVER_CAPABILITIES[id], id);
  }
});

test('model-catalog effort lists derive from the capability table', () => {
  for (const id of DRIVER_IDS) {
    if (id === 'agy') continue; // agy is family-dependent; covered below.
    assert.deepEqual(effortsForTarget(id), [...EXPECTED_CAPABILITIES[id].efforts], id);
  }

  // agy narrows the contract set for non-Neon/Hydrogen families.
  assert.deepEqual(effortsForTarget('agy', 'gemini-4-neon-high'), [
    ...EXPECTED_CAPABILITIES.agy.efforts,
  ]);
  assert.deepEqual(
    effortsForTarget('agy', 'gemini-4-carbon-high'),
    EXPECTED_CAPABILITIES.agy.efforts.filter((effort) => effort !== 'xhigh')
  );

  // The parsed model catalogs carry the same sets, so discovery cannot drift from the contract.
  const codex = parseCodexModelsCache(JSON.stringify({ models: [{ slug: 'gpt-6.2-sol' }] }));
  assert.deepEqual(codex[0].efforts, [...EXPECTED_CAPABILITIES.codex.efforts]);
  const dsh = parseDshProfileModels(DSH_PLAIN_YAML);
  assert.deepEqual(dsh.models[0].efforts, [...EXPECTED_CAPABILITIES.dsh.efforts]);
});

test('config provenance exports the fixed layered vocabulary', () => {
  assert.deepEqual(CONFIG_PROVENANCE_ORDER, [
    'builtin',
    'global',
    'trajectory',
    'workspace',
    'explicit',
  ]);
  assert.deepEqual(Object.values(CONFIG_PROVENANCE), [...CONFIG_PROVENANCE_ORDER]);
  assert.equal(configProvenanceForScope('legacy_global'), 'global');
  assert.equal(configProvenanceForScope('workspace'), 'workspace');
  const builtin = describeConfigProvenance([]);
  assert.equal(builtin.length, 1);
  assert.equal(builtin[0].provenance, 'builtin');
  assert.equal(builtin[0].path, null);
});

test(
  'config --json exposes builtin/global/trajectory/workspace/explicit provenance',
  { timeout: 60_000 },
  async () => {
    await withTempWorkspace(async ({ repo, home }) => {
      const initGlobal = runBraidInHome(['config', '--init', '--global', '--json'], {
        cwd: repo,
        home,
      });
      assert.equal(initGlobal.code, 0, initGlobal.stderr);
      const globalPath = JSON.parse(initGlobal.stdout).initialized;

      const initTrajectory = runBraidInHome(['config', '--init', '--trajectory', '--json'], {
        cwd: repo,
        home,
      });
      assert.equal(initTrajectory.code, 0, initTrajectory.stderr);
      const trajectoryPath = JSON.parse(initTrajectory.stdout).initialized;

      const initWorkspace = runBraidInHome(['config', '--init', '--workspace', '--json'], {
        cwd: repo,
        home,
      });
      assert.equal(initWorkspace.code, 0, initWorkspace.stderr);
      const workspacePath = JSON.parse(initWorkspace.stdout).initialized;

      fs.writeFileSync(globalPath, JSON.stringify({ updateCheck: false }));
      fs.writeFileSync(trajectoryPath, JSON.stringify({ defaults: { agy: { model: 'carbon' } } }));
      fs.writeFileSync(workspacePath, JSON.stringify({ defaults: { agy: { model: 'hydrogen' } } }));
      const explicitPath = path.join(repo, 'explicit-config.json');
      fs.writeFileSync(explicitPath, JSON.stringify({ defaults: { codex: { model: 'terra' } } }));

      const cfg = runBraidInHome(['config', '--json', '--config', explicitPath], {
        cwd: repo,
        home,
      });
      assert.equal(cfg.code, 0, cfg.stderr);
      const parsed = JSON.parse(cfg.stdout);

      assert.deepEqual(
        parsed.sources.map((source) => source.scope),
        ['global', 'trajectory', 'workspace', 'explicit']
      );
      assert.deepEqual(
        parsed.provenance.map((layer) => layer.provenance),
        ['builtin', 'global', 'trajectory', 'workspace', 'explicit']
      );
      assert.deepEqual(
        parsed.provenance.slice(1).map((layer) => layer.path),
        [globalPath, trajectoryPath, workspacePath, explicitPath]
      );
      // Existing config --json fields keep their shape.
      assert.deepEqual(parsed.loaded_files, [
        globalPath,
        trajectoryPath,
        workspacePath,
        explicitPath,
      ]);
      assert.deepEqual(parsed.overrides['defaults.agy.model'], {
        value: 'hydrogen',
        source: workspacePath,
        scope: 'workspace',
      });
      assert.deepEqual(parsed.overrides['defaults.codex.model'], {
        value: 'terra',
        source: explicitPath,
        scope: 'explicit',
      });
    });
  }
);
