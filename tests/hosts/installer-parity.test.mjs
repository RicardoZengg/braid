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
import { renderCodexFlowSkill } from '../../src/flow/skill-template.mjs';
import { guardPackageRootWrite } from '../../src/installer-hosts.mjs';
import { BRAID_BIN, FAKE_FILES, MCP_SERVER, ROOT_DIR } from '../helpers/paths.mjs';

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

test('installForAgyHost updates sidecar and skills in place while pruning stale entries', () => {
  const { tmp, home, agyPlugins } = makeEnvSandbox('braid-agy-inplace-');
  const savedCfgDir = process.env.BRAID_CONFIG_DIR;
  process.env.BRAID_CONFIG_DIR = home;
  try {
    const discovered = {
      agy: { id: 'agy', installed: true, binary: FAKE_FILES.agy, version: '1.0', phase: 1 },
      codex: { id: 'codex', installed: true, binary: FAKE_FILES.codex, version: '1.0', phase: 1 },
      grok: { id: 'grok', installed: true, binary: FAKE_FILES.grok, version: '1.0', phase: 1 },
    };
    const first = installForAgyHost({ discovered, pluginsRoot: agyPlugins });
    const sidecarsRoot = path.join(first.pluginDir, 'sidecars');
    const braidBoardDir = path.join(sidecarsRoot, 'braid_board');
    const skillsRoot = path.join(first.pluginDir, 'skills');

    fs.writeFileSync(path.join(braidBoardDir, 'sidecar.json'), '{"stale":true}\n');
    fs.writeFileSync(path.join(braidBoardDir, 'stale.txt'), 'remove-me\n');
    fs.mkdirSync(path.join(sidecarsRoot, 'old_sidecar'), { recursive: true });
    fs.writeFileSync(path.join(sidecarsRoot, 'old_sidecar', 'sidecar.json'), '{}');

    fs.mkdirSync(path.join(skillsRoot, 'braid-stale'), { recursive: true });
    fs.writeFileSync(path.join(skillsRoot, 'braid-stale', 'SKILL.md'), 'stale');
    fs.writeFileSync(path.join(skillsRoot, 'braid-codex', 'references', 'stale.md'), 'stale');
    fs.writeFileSync(path.join(skillsRoot, 'braid-grok', 'references', 'stale.md'), 'stale');
    fs.mkdirSync(path.join(skillsRoot, 'braid-agy', 'references'), { recursive: true });
    fs.writeFileSync(path.join(skillsRoot, 'braid-agy', 'references', 'stale.md'), 'stale');

    const beforeBoardStat = fs.statSync(braidBoardDir);
    const beforeSkillsStat = fs.statSync(skillsRoot);

    installForAgyHost({ discovered, pluginsRoot: agyPlugins });

    const afterBoardStat = fs.statSync(braidBoardDir);
    const afterSkillsStat = fs.statSync(skillsRoot);
    if (beforeBoardStat.ino) assert.equal(afterBoardStat.ino, beforeBoardStat.ino);
    if (beforeSkillsStat.ino) assert.equal(afterSkillsStat.ino, beforeSkillsStat.ino);

    const sidecarManifest = JSON.parse(
      fs.readFileSync(path.join(braidBoardDir, 'sidecar.json'), 'utf8')
    );
    assert.equal(sidecarManifest.stale, undefined);
    assert.ok(sidecarManifest.name || sidecarManifest.command);
    assert.equal(fs.existsSync(path.join(braidBoardDir, 'stale.txt')), false);
    assert.equal(fs.existsSync(path.join(sidecarsRoot, 'old_sidecar')), false);

    assert.equal(fs.existsSync(path.join(skillsRoot, 'braid-stale')), false);
    assert.equal(
      fs.existsSync(path.join(skillsRoot, 'braid-codex', 'references', 'stale.md')),
      false
    );
    assert.equal(
      fs.existsSync(path.join(skillsRoot, 'braid-codex', 'references', 'draw.md')),
      true
    );
    assert.equal(
      fs.existsSync(path.join(skillsRoot, 'braid-grok', 'references', 'stale.md')),
      false
    );
    assert.equal(
      fs.existsSync(path.join(skillsRoot, 'braid-grok', 'references', 'live-search.md')),
      true
    );
    assert.equal(fs.existsSync(path.join(skillsRoot, 'braid-agy', 'references')), false);
  } finally {
    if (savedCfgDir === undefined) delete process.env.BRAID_CONFIG_DIR;
    else process.env.BRAID_CONFIG_DIR = savedCfgDir;
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('skills/flow/SKILL.md matches its template and read-only package roots are skipped', () => {
  const skillPath = path.join(ROOT_DIR, 'skills', 'flow', 'SKILL.md');
  const expected = renderCodexFlowSkill({ braidBin: '<skill-dir>/../../bin/braid.mjs' });
  assert.equal(fs.readFileSync(skillPath, 'utf8'), expected);
  assert.match(expected, /resumable via `braid flow resume <flow-id>`/u);
  assert.match(expected, /structured JSON outputs \(`schema`\)/u);
  assert.doesNotMatch(expected, /resultSchema|braid flow --resume/u);

  for (const code of ['EACCES', 'EPERM', 'EROFS']) {
    assert.equal(
      guardPackageRootWrite(() => {
        throw Object.assign(new Error(code), { code });
      }, 'test bundle'),
      null,
      `${code} must be skipped`
    );
  }
  assert.throws(
    () =>
      guardPackageRootWrite(() => {
        throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
      }, 'test bundle'),
    /disk full/u
  );
  assert.equal(
    guardPackageRootWrite(() => 42, 'test bundle'),
    42
  );
});

function setupFakeDshSandbox(prefix) {
  const { tmp, home } = makeEnvSandbox(prefix);
  const dshHome = path.join(tmp, 'dsh-home');
  const desktopPkgPath = path.join(dshHome, 'profiles', 'desktop', 'package.json');
  const fakePkg = path.join(tmp, 'pkg');
  const logFile = path.join(tmp, 'dsh-calls.jsonl');
  const fakeDsh = path.join(tmp, 'fake-dsh.mjs');
  fs.mkdirSync(fakePkg, { recursive: true });
  fs.writeFileSync(
    path.join(fakePkg, 'package.json'),
    JSON.stringify({ name: '@ricardozengg/braid' }) + '\n'
  );
  const logJson = JSON.stringify(logFile);
  fs.writeFileSync(
    fakeDsh,
    [
      "import fs from 'node:fs';",
      `fs.appendFileSync(${logJson}, JSON.stringify(process.argv.slice(2)) + '\\n');`,
      'process.exit(0);',
    ].join('\n')
  );
  const readCalls = () =>
    fs.existsSync(logFile)
      ? fs
          .readFileSync(logFile, 'utf8')
          .trim()
          .split('\n')
          .filter(Boolean)
          .map((line) => JSON.parse(line))
      : [];
  const writeDeps = (dependencies) => {
    fs.mkdirSync(path.dirname(desktopPkgPath), { recursive: true });
    fs.writeFileSync(desktopPkgPath, JSON.stringify({ dependencies }) + '\n');
  };
  return { tmp, home, dshHome, desktopPkgPath, fakePkg, logFile, fakeDsh, readCalls, writeDeps };
}

test('DSH installer migrates legacy braid package and uninstalls @ricardozengg/braid', () => {
  const sb = setupFakeDshSandbox('braid-dsh-migrate-');
  const saved = {
    home: process.env.BRAID_HOME,
    cfg: process.env.BRAID_CONFIG_DIR,
    dsh: process.env.DSH_HOME,
  };
  process.env.BRAID_HOME = sb.home;
  process.env.BRAID_CONFIG_DIR = sb.home;
  process.env.DSH_HOME = sb.dshHome;
  try {
    const dryUninst = runUninstall({ host: 'dsh', dryRun: true, registerWithCli: false });
    assert.equal(
      dryUninst.results[0].manualCommand,
      'dsh plugin --profile desktop remove @ricardozengg/braid'
    );

    sb.writeDeps({ braid: 'file:/legacy/braid' });
    const migrated = installForDshHost({
      discovered: { dsh: { binary: sb.fakeDsh } },
      dryRun: false,
      registerWithDshCli: true,
      packageRoot: sb.fakePkg,
    });
    assert.equal(migrated.registration.attempted, true);
    assert.equal(migrated.registration.ok, true);
    assert.deepEqual(
      migrated.registration.details.map((d) => d.step),
      ['dsh_plugin_migrate_remove_legacy', 'dsh_plugin_add']
    );
    assert.deepEqual(sb.readCalls(), [
      ['plugin', '--profile', 'desktop', 'remove', 'braid'],
      ['plugin', '--profile', 'desktop', 'add', sb.fakePkg],
    ]);

    fs.rmSync(sb.logFile, { force: true });
    sb.writeDeps({
      '@ricardozengg/braid': 'file:/new/braid',
      braid: 'file:/legacy/braid',
    });
    const realUninst = runUninstall({
      host: 'dsh',
      dryRun: false,
      registerWithCli: true,
      discovered: { dsh: { binary: sb.fakeDsh } },
    });
    assert.equal(realUninst.results[0].removed, true);
    assert.equal(realUninst.results[0].cli.ok, true);
    assert.deepEqual(sb.readCalls(), [
      ['plugin', '--profile', 'desktop', 'remove', '@ricardozengg/braid'],
      ['plugin', '--profile', 'desktop', 'remove', 'braid'],
    ]);

    fs.rmSync(sb.logFile, { force: true });
    fs.rmSync(sb.desktopPkgPath, { force: true });
    const cleanInstall = installForDshHost({
      discovered: { dsh: { binary: sb.fakeDsh } },
      dryRun: false,
      registerWithDshCli: true,
      packageRoot: sb.fakePkg,
    });
    assert.deepEqual(
      cleanInstall.registration.details.map((d) => d.step),
      ['dsh_plugin_add']
    );
    const fallbackUninst = runUninstall({
      host: 'dsh',
      dryRun: false,
      registerWithCli: true,
      discovered: { dsh: { binary: sb.fakeDsh } },
    });
    assert.equal(fallbackUninst.results[0].removed, true);
    assert.deepEqual(sb.readCalls(), [
      ['plugin', '--profile', 'desktop', 'add', sb.fakePkg],
      ['plugin', '--profile', 'desktop', 'remove', '@ricardozengg/braid'],
    ]);
  } finally {
    for (const [envKey, val] of [
      ['BRAID_HOME', saved.home],
      ['BRAID_CONFIG_DIR', saved.cfg],
      ['DSH_HOME', saved.dsh],
    ]) {
      if (val === undefined) delete process.env[envKey];
      else process.env[envKey] = val;
    }
    fs.rmSync(sb.tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
