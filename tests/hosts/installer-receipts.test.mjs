import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { BRAID_BIN, FAKE_FILES } from '../helpers/paths.mjs';

const HOSTS = ['agy', 'codex', 'dsh', 'claude', 'grok'];

// Every installer path below writes only under these overrides, so a developer's real
// ~/.braid, ~/.dsh and host plugin bundles are never touched by this suite.
function withIsolatedDirs(fn, { bins = {} } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'braid-receipts-'));
  const missing = path.join(tmp, 'missing-bin');
  const dirs = {
    home: path.join(tmp, 'braid-home'),
    agyPlugins: path.join(tmp, 'agy-plugins'),
    codexMarket: path.join(tmp, 'codex-market'),
    claude: path.join(tmp, 'claude-plugin'),
    grok: path.join(tmp, 'grok-plugin'),
    dshPlugin: path.join(tmp, 'dsh-plugin'),
    dshHome: path.join(tmp, 'dsh-home'),
  };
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
  for (const id of HOSTS) env[`${id.toUpperCase()}_BIN`] = bins[id] ?? missing;
  const run = (args) =>
    spawnSync(process.execPath, [BRAID_BIN, ...args], {
      encoding: 'utf8',
      env,
      windowsHide: true,
      timeout: 60_000,
    });
  return Promise.resolve(fn({ tmp, dirs, env, run })).finally(() => {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
}

function runJson(run, args) {
  const out = run([...args, '--json']);
  assert.equal(out.status, 0, out.stderr);
  return JSON.parse(out.stdout);
}

test('install receipts: --dry-run marks every host prepared', async () => {
  await withIsolatedDirs(async ({ run }) => {
    const payload = runJson(run, ['install', '--host', 'all', '--dry-run']);
    assert.deepEqual(
      payload.results.map((r) => r.host),
      HOSTS
    );
    for (const result of payload.results) {
      assert.equal(
        result.registration_status,
        'prepared',
        `${result.host} dry-run must be prepared`
      );
      assert.equal(result.next_command, undefined, `${result.host} dry-run needs no command`);
    }
  });
});

test('receipts: agy registers, manifest hosts wait on next_command', async () => {
  await withIsolatedDirs(async ({ dirs, run }) => {
    const installed = runJson(run, ['install', '--host', 'all', '--no-codex-cli']);
    const byHost = Object.fromEntries(installed.results.map((r) => [r.host, r]));

    const agy = byHost.agy;
    assert.equal(agy.registration_status, 'registered');
    assert.ok(fs.existsSync(path.join(dirs.agyPlugins, 'braid', 'plugin.json')));

    const codex = byHost.codex;
    assert.equal(codex.registration_status, 'manual_step_required');
    assert.match(
      codex.next_command,
      /^codex --enable plugins plugin marketplace add .* && codex --enable plugins plugin add braid$/u
    );

    const dsh = byHost.dsh;
    assert.equal(dsh.registration_status, 'manual_step_required');
    assert.match(dsh.next_command, /^dsh plugin --profile desktop add /u);

    const claude = byHost.claude;
    assert.equal(claude.registration_status, 'manual_step_required');
    assert.match(claude.next_command, /claude plugin install braid@braid/u);

    const grok = byHost.grok;
    assert.equal(grok.registration_status, 'manual_step_required');
    assert.match(grok.next_command, /grok plugin install braid@braid --trust/u);
  });
});

test('install receipts: codex auto-registration failure is failed + error + fallback', async () => {
  await withIsolatedDirs(
    async ({ run }) => {
      const failed = runJson(run, ['install', '--host', 'codex']);
      const result = failed.results[0];
      assert.equal(result.registration_status, 'failed');
      assert.match(result.error, /\S/u);
      assert.match(result.next_command, /codex --enable plugins plugin marketplace add /u);

      const skipped = runJson(run, ['install', '--host', 'codex', '--no-codex-cli']);
      assert.equal(skipped.results[0].registration_status, 'manual_step_required');
      assert.match(skipped.results[0].next_command, /codex --enable plugins plugin add braid$/u);
    },
    { bins: { codex: FAKE_FILES.codex } }
  );
});

test('receipts: dsh auto-registration failure keeps reason + fallback', async () => {
  await withIsolatedDirs(
    async ({ run }) => {
      const failed = runJson(run, ['install', '--host', 'dsh']);
      const result = failed.results[0];
      assert.equal(result.registration_status, 'failed');
      assert.match(result.error, /\S/u);
      assert.match(result.next_command, /^dsh plugin --profile desktop add /u);
    },
    { bins: { dsh: FAKE_FILES.dsh } }
  );
});

test('install receipts: the ledger records registration_status, not just installedAt', async () => {
  await withIsolatedDirs(async ({ dirs, run }) => {
    runJson(run, ['install', '--host', 'claude']);
    const manifestPath = path.join(dirs.home, 'install-manifest.json');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    assert.equal(manifest.hosts.claude.registration_status, 'manual_step_required');
    assert.match(manifest.hosts.claude.next_command, /claude plugin install/u);
    assert.ok(manifest.hosts.claude.installedAt);
  });
});

test('next-step output lists failed receipts and skips registered hosts', async () => {
  await withIsolatedDirs(
    async ({ run }) => {
      const out = run(['install', '--host', 'all']);
      assert.equal(out.status, 0, out.stderr);
      assert.match(out.stdout, /braid installer/u);
      assert.match(out.stdout, /agy:\n {4}registration: registered/u);
      assert.match(out.stdout, /codex:\n {4}registration: failed/u);
      assert.match(out.stdout, /--- Next step commands/u);
      assert.match(out.stdout, / {2}codex: codex --enable plugins plugin marketplace add /u);
      assert.doesNotMatch(out.stdout, / {2}agy: /u);
    },
    { bins: { codex: FAKE_FILES.codex } }
  );
});

test('install --dry-run prints prepared for every host and no next-step block', async () => {
  await withIsolatedDirs(async ({ run }) => {
    const out = run(['install', '--dry-run']);
    assert.equal(out.status, 0, out.stderr);
    const prepared = out.stdout.match(/registration: prepared \(dry-run\)/g) || [];
    assert.equal(prepared.length, HOSTS.length);
    assert.doesNotMatch(out.stdout, /Next step commands/u);
  });
});
