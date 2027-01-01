import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { BRAID_BIN, ROOT_DIR } from '../helpers/paths.mjs';
import { resolveNativeBraidBin } from '../../src/native-bin.mjs';

const HOSTS = ['agy', 'codex', 'dsh', 'claude', 'grok'];

// Every installer path below writes only under these overrides, so a developer's real
// ~/.braid, ~/.dsh, ~/.gemini and host plugin bundles are never touched by this suite.
function makeSandbox(prefix, { bins = {} } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const dirs = {
    home: path.join(tmp, 'braid-home'),
    agyPlugins: path.join(tmp, 'agy-plugins'),
    codexMarket: path.join(tmp, 'codex-market'),
    claude: path.join(tmp, 'claude-plugin'),
    grok: path.join(tmp, 'grok-plugin'),
    dshPlugin: path.join(tmp, 'dsh-plugin'),
    dshHome: path.join(tmp, 'dsh-home'),
  };
  const missing = path.join(tmp, 'missing-bin');
  const env = {
    ...process.env,
    BRAID_NO_UPDATE_CHECK: '1',
    BRAID_HOME: dirs.home,
    BRAID_CONFIG_DIR: dirs.home,
    BRAID_AGY_PLUGINS_DIR: dirs.agyPlugins,
    BRAID_CODEX_MARKETPLACE_DIR: dirs.codexMarket,
    BRAID_CLAUDE_PLUGIN_DIR: dirs.claude,
    BRAID_GROK_PLUGIN_DIR: dirs.grok,
    BRAID_DSH_PLUGIN_DIR: dirs.dshPlugin,
    DSH_HOME: dirs.dshHome,
  };
  for (const id of HOSTS) {
    env[`${id.toUpperCase()}_BIN`] = bins[id] ?? missing;
  }
  return { tmp, dirs, env };
}

function runInstaller(args, env) {
  return spawnSync(process.execPath, [BRAID_BIN, ...args], {
    encoding: 'utf8',
    env,
    windowsHide: true,
    timeout: 60_000,
  });
}

test('install --dry-run has zero disk side effects across all 5 hosts', () => {
  const sb = makeSandbox('braid-dryrun-');
  try {
    const out = runInstaller(['install', '--host', 'all', '--dry-run', '--json'], sb.env);
    assert.equal(out.status, 0, out.stderr);
    const payload = JSON.parse(out.stdout);
    assert.equal(payload.dryRun, true);
    assert.deepEqual(
      payload.results.map((r) => r.host),
      HOSTS
    );
    for (const result of payload.results) {
      assert.equal(result.registration_status, 'prepared', `${result.host} must be prepared`);
      assert.equal(result.next_command, undefined, `${result.host} dry-run needs no command`);
    }
    for (const dir of Object.values(sb.dirs)) {
      assert.equal(fs.existsSync(dir), false, `${dir} must not exist after dry-run`);
    }
  } finally {
    fs.rmSync(sb.tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('install writes 5 host manifests, skills and native MCP entries', () => {
  const sb = makeSandbox('braid-manifests-');
  try {
    fs.mkdirSync(sb.dirs.home, { recursive: true });
    fs.writeFileSync(path.join(sb.dirs.home, 'config.json'), '{"ui":{"palette":"sage"}}\n');
    const out = runInstaller(['install', '--host', 'all', '--no-codex-cli', '--json'], sb.env);
    assert.equal(out.status, 0, out.stderr);
    const payload = JSON.parse(out.stdout);
    assert.equal(payload.dryRun, false);
    assert.deepEqual(
      payload.results.map((r) => r.host),
      HOSTS
    );
    assert.equal(payload.configFile.created, false, 'existing config.json must be preserved');

    const nativeBin = resolveNativeBraidBin({ env: sb.env });
    const roots = {
      agy: path.join(sb.dirs.agyPlugins, 'braid'),
      codex: path.join(sb.dirs.codexMarket, 'plugins', 'braid'),
      dsh: sb.dirs.dshPlugin,
      claude: sb.dirs.claude,
      grok: sb.dirs.grok,
    };
    for (const [host, root] of Object.entries(roots)) {
      assert.ok(fs.existsSync(root), `${host} root must be installed`);
      if (host !== 'dsh') {
        for (const id of HOSTS) {
          const skillFile = path.join(root, 'skills', `braid-${id}`, 'SKILL.md');
          assert.ok(fs.existsSync(skillFile), `${host} must ship braid-${id}`);
        }
        assert.ok(fs.existsSync(path.join(root, 'skills', 'braid-jobs', 'SKILL.md')));
        assert.equal(fs.existsSync(path.join(root, 'skills', 'braid-flow')), false);
        const mcp = JSON.parse(fs.readFileSync(path.join(root, '.mcp.json'), 'utf8'));
        assert.equal(mcp.mcpServers.braid.command, nativeBin);
        assert.deepEqual(mcp.mcpServers.braid.args, ['mcp']);
      }
    }

    const agyManifest = JSON.parse(fs.readFileSync(path.join(roots.agy, 'plugin.json'), 'utf8'));
    assert.equal(agyManifest.name, 'braid');
    assert.equal(agyManifest.repository, 'https://github.com/RicardoZengg/braid');
    const sidecar = JSON.parse(
      fs.readFileSync(path.join(roots.agy, 'sidecars', 'braid_board', 'sidecar.json'), 'utf8')
    );
    assert.equal(sidecar.command, nativeBin);
    assert.deepEqual(sidecar.args, ['sidecar']);

    const codexPlugin = JSON.parse(
      fs.readFileSync(path.join(roots.codex, '.codex-plugin', 'plugin.json'), 'utf8')
    );
    assert.equal(codexPlugin.name, 'braid');
    assert.equal(codexPlugin.skills, './skills/');
    assert.equal(codexPlugin.mcpServers, './.mcp.json');

    const dshPkg = JSON.parse(fs.readFileSync(path.join(roots.dsh, 'package.json'), 'utf8'));
    assert.equal(dshPkg.name, '@ricardozengg/braid');
    assert.equal(dshPkg['x-braid-managed'], true);
    assert.ok(fs.existsSync(path.join(roots.dsh, 'cordis.patch.yml')));
    assert.ok(fs.existsSync(path.join(roots.dsh, 'index.mjs')));

    for (const host of ['claude', 'grok']) {
      const manifest = JSON.parse(fs.readFileSync(path.join(roots[host], 'plugin.json'), 'utf8'));
      assert.equal(manifest.name, 'braid');
      assert.equal(manifest.repository, 'https://github.com/RicardoZengg/braid');
      assert.equal(manifest['x-braid-managed'], true);
    }
    assert.equal(fs.existsSync(path.join(ROOT_DIR, 'skills', 'flow', 'SKILL.md')), false);
  } finally {
    fs.rmSync(sb.tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('uninstall removes managed host bundles while preserving user config and trajectories', () => {
  const sb = makeSandbox('braid-uninstall-');
  try {
    fs.mkdirSync(sb.dirs.home, { recursive: true });
    fs.writeFileSync(path.join(sb.dirs.home, 'config.json'), '{"ui":{"palette":"sage"}}\n');
    const installed = runInstaller(
      ['install', '--host', 'all', '--no-codex-cli', '--json'],
      sb.env
    );
    assert.equal(installed.status, 0, installed.stderr);
    const agyRoot = path.join(sb.dirs.agyPlugins, 'braid');
    const codexRoot = path.join(sb.dirs.codexMarket, 'plugins', 'braid');
    const claudeRoot = sb.dirs.claude;
    const grokRoot = sb.dirs.grok;
    const dshRoot = sb.dirs.dshPlugin;

    fs.mkdirSync(path.join(sb.dirs.home, 'trajectories', 'demo'), { recursive: true });
    fs.writeFileSync(
      path.join(sb.dirs.home, 'trajectories', 'demo', 'state.json'),
      '{"jobs":[]}\n'
    );

    const dry = runInstaller(['uninstall', '--host', 'all', '--dry-run', '--json'], sb.env);
    assert.equal(dry.status, 0, dry.stderr);
    const dryJson = JSON.parse(dry.stdout);
    assert.equal(dryJson.dryRun, true);
    assert.equal(dryJson.results.length, HOSTS.length);
    for (const root of [agyRoot, codexRoot, claudeRoot, grokRoot, dshRoot]) {
      assert.ok(fs.existsSync(root), `${root} must survive uninstall --dry-run`);
    }
    assert.ok(fs.existsSync(path.join(sb.dirs.home, 'config.json')));

    const real = runInstaller(['uninstall', '--host', 'all', '--json'], sb.env);
    assert.equal(real.status, 0, real.stderr);
    const realJson = JSON.parse(real.stdout);
    assert.equal(realJson.ok, true);
    for (const result of realJson.results) assert.equal(result.removed, true, result.host);

    // Managed marker/skills are gone for every host; native `.mcp.json` drops the braid entry.
    for (const root of [agyRoot, claudeRoot, grokRoot]) {
      assert.equal(fs.existsSync(path.join(root, 'plugin.json')), false, root);
      assert.equal(fs.existsSync(path.join(root, 'skills')), false, root);
    }
    const codexMcp = JSON.parse(fs.readFileSync(path.join(codexRoot, '.mcp.json'), 'utf8'));
    assert.equal(codexMcp.mcpServers.braid, undefined);
    assert.equal(fs.existsSync(dshRoot), false);

    assert.equal(
      fs.readFileSync(path.join(sb.dirs.home, 'config.json'), 'utf8'),
      '{"ui":{"palette":"sage"}}\n'
    );
    assert.ok(fs.existsSync(path.join(sb.dirs.home, 'trajectories', 'demo', 'state.json')));
    const manifest = JSON.parse(
      fs.readFileSync(path.join(sb.dirs.home, 'install-manifest.json'), 'utf8')
    );
    assert.deepEqual(manifest.hosts, {});
  } finally {
    fs.rmSync(sb.tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('CLI install and uninstall accept all 5 hosts and --dry-run --json', () => {
  const sb = makeSandbox('braid-cli-inst-');
  try {
    const inst = runInstaller(['install', '--host', 'dsh', '--dry-run', '--json'], sb.env);
    assert.equal(inst.status, 0, inst.stderr);
    const instJson = JSON.parse(inst.stdout);
    assert.equal(instJson.dryRun, true);
    assert.equal(instJson.results[0].host, 'dsh');

    const uninst = runInstaller(
      ['uninstall', '--host', 'all', '--dry-run', '--no-codex-cli', '--json'],
      sb.env
    );
    assert.equal(uninst.status, 0, uninst.stderr);
    const uninstJson = JSON.parse(uninst.stdout);
    assert.equal(uninstJson.ok, true);
    assert.equal(uninstJson.results.length, HOSTS.length);

    const invalid = runInstaller(['install', '--host', 'unknown', '--json'], sb.env);
    assert.notEqual(invalid.status, 0);
    assert.match(invalid.stderr, /invalid --host/u);
  } finally {
    fs.rmSync(sb.tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
