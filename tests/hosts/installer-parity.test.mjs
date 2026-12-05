import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  installForAgyHost,
  installForClaudeHost,
  installForCodexHost,
  installForDshHost,
  installForGrokHost,
  installManifestPath,
  readInstallManifest,
  runInstall,
  runUninstall,
} from '../../src/installer.mjs';
import { PACKAGE_VERSION } from '../../src/update-check.mjs';
import { BRAID_BIN, FAKE_FILES, MCP_SERVER } from '../helpers/paths.mjs';

function makeEnvSandbox(prefix) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const home = path.join(tmp, 'braid-home');
  const agyPlugins = path.join(tmp, 'agy-plugins');
  const codexMarket = path.join(tmp, 'codex-market');
  return { tmp, home, agyPlugins, codexMarket };
}

test('install --dry-run has zero disk side effects across all 5 hosts', () => {
  const { tmp, home, agyPlugins, codexMarket } = makeEnvSandbox('braid-dryrun-');
  const saved = {
    home: process.env.BRAID_HOME,
    cfg: process.env.BRAID_CONFIG_DIR,
    agy: process.env.BRAID_AGY_PLUGINS_DIR,
    codex: process.env.BRAID_CODEX_MARKETPLACE_DIR,
  };
  process.env.BRAID_HOME = home;
  process.env.BRAID_CONFIG_DIR = home;
  process.env.BRAID_AGY_PLUGINS_DIR = agyPlugins;
  process.env.BRAID_CODEX_MARKETPLACE_DIR = codexMarket;
  try {
    const out = runInstall({ host: 'all', dryRun: true, registerWithCodexCli: false });
    assert.equal(out.dryRun, true);
    assert.deepEqual(
      out.results.map((r) => r.host),
      ['agy', 'codex', 'dsh', 'claude', 'grok']
    );
    assert.equal(fs.existsSync(home), false);
    assert.equal(fs.existsSync(agyPlugins), false);
    assert.equal(fs.existsSync(codexMarket), false);
  } finally {
    for (const [envKey, val] of [
      ['BRAID_HOME', saved.home],
      ['BRAID_CONFIG_DIR', saved.cfg],
      ['BRAID_AGY_PLUGINS_DIR', saved.agy],
      ['BRAID_CODEX_MARKETPLACE_DIR', saved.codex],
    ]) {
      if (val === undefined) delete process.env[envKey];
      else process.env[envKey] = val;
    }
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('dsh, claude, and grok installers sync manifests and respect dryRun', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'braid-hosts-'));
  try {
    const dryClaude = installForClaudeHost({ dryRun: true, packageRoot: tmp });
    const dryGrok = installForGrokHost({ dryRun: true, packageRoot: tmp });
    const dryDsh = installForDshHost({ dryRun: true, packageRoot: tmp });
    assert.equal(dryClaude.dryRun, true);
    assert.equal(dryGrok.dryRun, true);
    assert.equal(dryDsh.dryRun, true);
    assert.equal(fs.existsSync(path.join(tmp, '.claude-plugin')), false);
    assert.equal(fs.existsSync(path.join(tmp, '.grok-plugin')), false);

    installForClaudeHost({ dryRun: false, packageRoot: tmp });
    installForGrokHost({ dryRun: false, packageRoot: tmp });
    const claudePlugin = JSON.parse(
      fs.readFileSync(path.join(tmp, '.claude-plugin', 'plugin.json'), 'utf8')
    );
    const grokMarket = JSON.parse(
      fs.readFileSync(path.join(tmp, '.grok-plugin', 'marketplace.json'), 'utf8')
    );
    assert.equal(claudePlugin.version, PACKAGE_VERSION);
    assert.equal(claudePlugin.name, 'braid');
    assert.equal(grokMarket.plugins[0].source.url, 'https://github.com/RicardoZengg/braid.git');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('uninstall removes managed host bundles while preserving user config and trajectories', () => {
  const { tmp, home, agyPlugins, codexMarket } = makeEnvSandbox('braid-uninstall-');
  const saved = {
    home: process.env.BRAID_HOME,
    cfg: process.env.BRAID_CONFIG_DIR,
    agy: process.env.BRAID_AGY_PLUGINS_DIR,
    codex: process.env.BRAID_CODEX_MARKETPLACE_DIR,
  };
  process.env.BRAID_HOME = home;
  process.env.BRAID_CONFIG_DIR = home;
  process.env.BRAID_AGY_PLUGINS_DIR = agyPlugins;
  process.env.BRAID_CODEX_MARKETPLACE_DIR = codexMarket;
  try {
    fs.mkdirSync(path.join(home, 'trajectories', 'demo'), { recursive: true });
    fs.writeFileSync(path.join(home, 'config.json'), '{"ui":{"palette":"sage"}}\n');
    fs.writeFileSync(path.join(home, 'trajectories', 'demo', 'state.json'), '{"jobs":[]}\n');

    const fakePkg = path.join(tmp, 'pkg');
    fs.mkdirSync(path.join(fakePkg, 'src', 'mcp'), { recursive: true });
    fs.copyFileSync(MCP_SERVER, path.join(fakePkg, 'src', 'mcp', 'braid-mcp.mjs'));
    const discovered = {
      agy: { id: 'agy', installed: true, binary: FAKE_FILES.agy, version: '1.0', phase: 1 },
      codex: { id: 'codex', installed: true, binary: FAKE_FILES.codex, version: '1.0', phase: 1 },
    };
    const agyRes = installForAgyHost({ discovered, pluginsRoot: agyPlugins });
    const codexRes = installForCodexHost({
      discovered,
      registerWithCodexCli: false,
      packageRoot: fakePkg,
      marketplaceRoot: codexMarket,
    });
    assert.ok(fs.existsSync(agyRes.pluginDir));
    assert.ok(fs.existsSync(codexRes.marketplaceRoot));

    const dry = runUninstall({
      host: 'all',
      dryRun: true,
      registerWithCli: false,
      agyPluginsRoot: agyPlugins,
      codexMarketplaceRoot: codexMarket,
    });
    assert.equal(dry.dryRun, true);
    assert.ok(fs.existsSync(agyRes.pluginDir));
    assert.ok(fs.existsSync(codexRes.marketplaceRoot));

    const real = runUninstall({
      host: 'all',
      dryRun: false,
      registerWithCli: false,
      agyPluginsRoot: agyPlugins,
      codexMarketplaceRoot: codexMarket,
    });
    assert.equal(real.ok, true);
    assert.equal(fs.existsSync(agyRes.pluginDir), false);
    assert.equal(fs.existsSync(codexRes.marketplaceRoot), false);
    assert.ok(fs.existsSync(path.join(home, 'config.json')));
    assert.ok(fs.existsSync(path.join(home, 'trajectories', 'demo', 'state.json')));
    assert.deepEqual(readInstallManifest(installManifestPath()).hosts, {});
  } finally {
    for (const [envKey, val] of [
      ['BRAID_HOME', saved.home],
      ['BRAID_CONFIG_DIR', saved.cfg],
      ['BRAID_AGY_PLUGINS_DIR', saved.agy],
      ['BRAID_CODEX_MARKETPLACE_DIR', saved.codex],
    ]) {
      if (val === undefined) delete process.env[envKey];
      else process.env[envKey] = val;
    }
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('CLI install and uninstall accept all 5 hosts and --dry-run --json', () => {
  const { tmp, home, agyPlugins, codexMarket } = makeEnvSandbox('braid-cli-inst-');
  const env = {
    ...process.env,
    BRAID_HOME: home,
    BRAID_CONFIG_DIR: home,
    BRAID_AGY_PLUGINS_DIR: agyPlugins,
    BRAID_CODEX_MARKETPLACE_DIR: codexMarket,
  };
  try {
    const inst = spawnSync(
      process.execPath,
      [BRAID_BIN, 'install', '--host', 'dsh', '--dry-run', '--json'],
      { encoding: 'utf8', env, windowsHide: true }
    );
    assert.equal(inst.status, 0, inst.stderr);
    const instJson = JSON.parse(inst.stdout);
    assert.equal(instJson.dryRun, true);
    assert.equal(instJson.results[0].host, 'dsh');

    const uninst = spawnSync(
      process.execPath,
      [BRAID_BIN, 'uninstall', '--host', 'all', '--dry-run', '--no-codex-cli', '--json'],
      { encoding: 'utf8', env, windowsHide: true }
    );
    assert.equal(uninst.status, 0, uninst.stderr);
    const uninstJson = JSON.parse(uninst.stdout);
    assert.equal(uninstJson.ok, true);
    assert.equal(uninstJson.results.length, 5);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
