import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { printNextStepCommands } from '../../src/commands/admin.mjs';
import { installForAgyHost, installForCodexHost, runInstall } from '../../src/installer.mjs';
import {
  installForClaudeHost,
  installForDshHost,
  installForGrokHost,
  installManifestPath,
  readInstallManifest,
  registrationReceipt,
} from '../../src/installer-hosts.mjs';
import { BRAID_BIN, FAKE_FILES, MCP_SERVER } from '../helpers/paths.mjs';
import { recoverCodexCache } from '../../src/installer-codex-cache.mjs';
import { PACKAGE_VERSION } from '../../src/update-check.mjs';

const HOSTS = ['agy', 'codex', 'dsh', 'claude', 'grok'];

const mkTarget = (id, binary) => ({
  id,
  installed: true,
  binary,
  version: '0.0.0-fake',
  phase: 1,
  driverReady: true,
});

function discoveredAll() {
  return {
    agy: mkTarget('agy', FAKE_FILES.agy),
    codex: mkTarget('codex', FAKE_FILES.codex),
    claude: mkTarget('claude', FAKE_FILES.claude),
    dsh: mkTarget('dsh', FAKE_FILES.dsh),
    grok: mkTarget('grok', FAKE_FILES.grok),
  };
}

// Every installer path below writes only under these overrides, so a developer's real
// ~/.braid, ~/.dsh and ~/.gemini bundles are never touched by this suite.
function withIsolatedDirs(fn) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'braid-receipts-'));
  const saved = {
    BRAID_CONFIG_DIR: process.env.BRAID_CONFIG_DIR,
    BRAID_AGY_PLUGINS_DIR: process.env.BRAID_AGY_PLUGINS_DIR,
    DSH_HOME: process.env.DSH_HOME,
  };
  process.env.BRAID_CONFIG_DIR = path.join(tmp, 'braid-home');
  process.env.BRAID_AGY_PLUGINS_DIR = path.join(tmp, 'agy-plugins');
  process.env.DSH_HOME = path.join(tmp, 'dsh-home');
  return Promise.resolve(fn(tmp)).finally(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  });
}

function makeCodexPackage(tmp) {
  const packageRoot = path.join(tmp, 'codex-pkg');
  fs.mkdirSync(path.join(packageRoot, 'src', 'mcp'), { recursive: true });
  fs.copyFileSync(MCP_SERVER, path.join(packageRoot, 'src', 'mcp', 'braid-mcp.mjs'));
  return packageRoot;
}

test('install receipts: --dry-run marks every host prepared', async () => {
  await withIsolatedDirs(async (tmp) => {
    const discovered = discoveredAll();
    const results = [
      installForAgyHost({ discovered, dryRun: true }),
      installForCodexHost({ discovered, dryRun: true, packageRoot: tmp, marketplaceRoot: tmp }),
      installForDshHost({ discovered, dryRun: true, packageRoot: tmp }),
      installForClaudeHost({ dryRun: true, packageRoot: tmp }),
      installForGrokHost({ dryRun: true, packageRoot: tmp }),
    ];
    assert.deepEqual(
      results.map((r) => r.host),
      HOSTS
    );
    for (const r of results) {
      assert.equal(r.registration_status, 'prepared', `${r.host} dry-run must be prepared`);
      assert.equal(r.next_command, undefined, `${r.host} dry-run needs no manual command`);
    }
  });
});

test('receipts: agy registers, manifest hosts wait on next_command', async () => {
  await withIsolatedDirs(async (tmp) => {
    const discovered = discoveredAll();
    const agy = installForAgyHost({ discovered });
    assert.equal(agy.registration_status, 'registered');
    assert.ok(fs.existsSync(path.join(agy.pluginDir, 'plugin.json')));

    const dsh = installForDshHost({ discovered, packageRoot: tmp });
    assert.equal(dsh.registration_status, 'manual_step_required');
    assert.match(dsh.next_command, /^dsh plugin --profile desktop add /);

    const claude = installForClaudeHost({ packageRoot: tmp });
    assert.equal(claude.registration_status, 'manual_step_required');
    assert.match(claude.next_command, /claude plugin install braid@braid/);

    const grok = installForGrokHost({ packageRoot: tmp });
    assert.equal(grok.registration_status, 'manual_step_required');
    assert.match(grok.next_command, /grok plugin install braid@braid --trust/);
  });
});

test('Codex cache rolls back interrupted writes and retries cleanly', async (t) => {
  await withIsolatedDirs(async (tmp) => {
    const bundle = path.join(tmp, 'bundle');
    const cache = path.join(tmp, 'plugins', 'cache', 'braid-local', 'braid', PACKAGE_VERSION);
    for (const root of [cache, bundle]) {
      fs.mkdirSync(path.join(root, '.codex-plugin'), { recursive: true });
      fs.writeFileSync(
        path.join(root, '.codex-plugin', 'plugin.json'),
        JSON.stringify({ name: 'braid', version: PACKAGE_VERSION })
      );
      for (const name of ['first', 'second']) fs.writeFileSync(path.join(root, name), root);
    }
    const rename = fs.renameSync;
    const lock = t.mock.method(fs, 'renameSync', (from, to) => {
      if (to === path.join(cache, 'second')) throw new Error('occupied');
      return rename(from, to);
    });
    try {
      assert.throws(() => recoverCodexCache(bundle, tmp), /occupied/u);
      assert.equal(fs.readFileSync(path.join(cache, 'first'), 'utf8'), cache);
    } finally {
      lock.mock.restore();
    }
    assert.deepEqual(recoverCodexCache(bundle, tmp), { verified: 3, updated: 2 });
    assert.deepEqual(recoverCodexCache(bundle, tmp), { verified: 3, updated: 0 });
    fs.writeFileSync(path.join(cache, 'unexpected'), '');
    assert.equal(recoverCodexCache(bundle, tmp), null);
  });
});

test('Codex cache syncs added and removed managed files with rollback safety', async (t) => {
  await withIsolatedDirs(async (tmp) => {
    const bundle = path.join(tmp, 'bundle');
    const cache = path.join(tmp, 'plugins', 'cache', 'braid-local', 'braid', PACKAGE_VERSION);
    for (const root of [cache, bundle]) {
      fs.mkdirSync(path.join(root, '.codex-plugin'), { recursive: true });
      fs.writeFileSync(
        path.join(root, '.codex-plugin', 'plugin.json'),
        JSON.stringify({ name: 'braid', version: PACKAGE_VERSION })
      );
      fs.mkdirSync(path.join(root, 'mcp'), { recursive: true });
      fs.writeFileSync(path.join(root, 'mcp', 'tools.mjs'), root);
    }
    fs.mkdirSync(path.join(cache, 'skills', 'flow'), { recursive: true });
    fs.writeFileSync(path.join(cache, 'skills', 'flow', 'SKILL.md'), 'legacy-flow');
    fs.writeFileSync(path.join(cache, 'mcp', 'flow-tool.mjs'), 'legacy-tool');
    fs.mkdirSync(path.join(bundle, 'skills', 'claude'), { recursive: true });
    fs.writeFileSync(path.join(bundle, 'skills', 'claude', 'SKILL.md'), 'new-claude');

    // Simulate failure when pruning legacy file — new file and modified file must roll back.
    const rmSync = fs.rmSync;
    const failRm = t.mock.method(fs, 'rmSync', (target, opts) => {
      if (target === path.join(cache, 'mcp', 'flow-tool.mjs')) throw new Error('rm-busy');
      return rmSync(target, opts);
    });
    try {
      assert.throws(() => recoverCodexCache(bundle, tmp), /rm-busy/u);
      assert.equal(fs.readFileSync(path.join(cache, 'mcp', 'tools.mjs'), 'utf8'), cache);
      assert.equal(fs.existsSync(path.join(cache, 'skills', 'claude', 'SKILL.md')), false);
      assert.equal(fs.existsSync(path.join(cache, 'skills', 'flow', 'SKILL.md')), true);
    } finally {
      failRm.mock.restore();
    }

    assert.deepEqual(recoverCodexCache(bundle, tmp), { verified: 3, updated: 2, removed: 2 });
    assert.equal(fs.existsSync(path.join(cache, 'skills', 'flow')), false);
    assert.equal(fs.existsSync(path.join(cache, 'mcp', 'flow-tool.mjs')), false);
    assert.equal(
      fs.readFileSync(path.join(cache, 'skills', 'claude', 'SKILL.md'), 'utf8'),
      'new-claude'
    );
    assert.deepEqual(recoverCodexCache(bundle, tmp), { verified: 3, updated: 0 });
  });
});

test('install receipts: codex auto-registration failure is failed + error + fallback', async () => {
  await withIsolatedDirs(async (tmp) => {
    const discovered = discoveredAll();
    const packageRoot = makeCodexPackage(tmp);
    const failed = installForCodexHost({
      discovered,
      packageRoot,
      marketplaceRoot: path.join(tmp, 'marketplace'),
    });
    assert.equal(failed.registration.attempted, true);
    assert.equal(failed.registration.ok, false);
    assert.equal(failed.registration_status, 'failed');
    assert.match(failed.error, /^marketplace_add: /);
    assert.match(failed.next_command, /codex --enable plugins plugin marketplace add /);

    const skipped = installForCodexHost({
      discovered,
      registerWithCodexCli: false,
      packageRoot,
      marketplaceRoot: path.join(tmp, 'marketplace-2'),
    });
    assert.equal(skipped.registration_status, 'manual_step_required');
    assert.match(skipped.next_command, /codex --enable plugins plugin add braid@braid-local/);

    // Successful host-CLI registration is the same receipt shape the codex CLI success path uses.
    assert.deepEqual(registrationReceipt({ attempted: true, ok: true }), {
      registration_status: 'registered',
    });
  });
});

test('receipts: dsh auto-registration failure keeps reason + fallback', async () => {
  await withIsolatedDirs(async (tmp) => {
    const failed = installForDshHost({
      discovered: discoveredAll(),
      packageRoot: tmp,
      registerWithDshCli: true,
    });
    assert.equal(failed.registration.attempted, true);
    assert.equal(failed.registration.ok, false);
    assert.equal(failed.registration_status, 'failed');
    assert.match(failed.error, /^dsh_plugin_add: /);
    assert.match(failed.next_command, /^dsh plugin --profile desktop add /);
  });
});

test('install receipts: the ledger records registration_status, not just installedAt', async () => {
  await withIsolatedDirs(async () => {
    runInstall({ host: 'claude' });
    const manifest = readInstallManifest(installManifestPath());
    assert.equal(manifest.hosts.claude.registration_status, 'manual_step_required');
    assert.match(manifest.hosts.claude.next_command, /claude plugin install/);
    assert.ok(manifest.hosts.claude.installedAt);
  });
});

test('next-step block lists only manual/failed receipts', () => {
  const chunks = [];
  const realWrite = process.stdout.write;
  process.stdout.write = (chunk) => {
    chunks.push(String(chunk));
    return true;
  };
  try {
    printNextStepCommands([
      { host: 'agy', registration_status: 'registered' },
      { host: 'codex', registration_status: 'prepared' },
      { host: 'dsh', registration_status: 'manual_step_required', next_command: 'dsh add x' },
      { host: 'claude', registration_status: 'failed', error: 'boom', next_command: 'claude add' },
    ]);
  } finally {
    process.stdout.write = realWrite;
  }
  const out = chunks.join('');
  assert.match(out, /Next step commands/);
  assert.match(out, /dsh: dsh add x/);
  assert.match(out, /claude: claude add/);
  assert.match(out, /reason: boom/);
  assert.doesNotMatch(out, /agy:/);
  assert.doesNotMatch(out, /codex:/);
});

test('install --dry-run prints prepared for every host and no next-step block', async () => {
  await withIsolatedDirs(async () => {
    const run = spawnSync(process.execPath, [BRAID_BIN, 'install', '--dry-run'], {
      encoding: 'utf8',
      timeout: 120000,
      windowsHide: true,
      env: process.env,
    });
    assert.equal(run.status, 0, run.stderr);
    const prepared = run.stdout.match(/registration: prepared \(dry-run\)/g) || [];
    assert.equal(prepared.length, HOSTS.length);
    assert.doesNotMatch(run.stdout, /Next step commands/);
  });
});
