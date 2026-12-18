import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  HOST_IDS,
  HOST_SPECS,
  getHostSpec,
  hostSupportsReinject,
  normalizeHostId,
} from '../../src/host-registry.mjs';
import {
  HOST_TITLE_RESOLVERS,
  normalizeHostId as reexportedNormalizeHostId,
} from '../../src/host-sessions.mjs';
import {
  HOST_DELETED_PROBES,
  createAgyDeletedProbe,
  createCodexDeletedProbe,
  createDshDeletedProbe,
  getHostDeletedProbeFactory,
} from '../../src/host-session-sync.mjs';
import { HOST_INSTALLERS, INSTALLABLE_HOSTS, runInstall } from '../../src/installer.mjs';
import { HOST_UNINSTALLERS, runUninstall } from '../../src/installer-hosts.mjs';
import { HOST_RECEIPT_FORMATTERS, printInstallResult } from '../../src/commands/admin.mjs';

const EXPECTED_HOST_ORDER = ['agy', 'codex', 'dsh', 'claude', 'grok'];
const VALID_RECEIPT_KINDS = new Set(['agy', 'codex', 'dsh', 'manifest']);

function captureStdout(fn) {
  const chunks = [];
  const realWrite = process.stdout.write;
  process.stdout.write = (chunk) => {
    chunks.push(String(chunk));
    return true;
  };
  try {
    fn();
  } finally {
    process.stdout.write = realWrite;
  }
  return chunks.join('');
}

function withIsolatedHostEnv(fn) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'braid-host-registry-'));
  const saved = {
    BRAID_HOME: process.env.BRAID_HOME,
    BRAID_CONFIG_DIR: process.env.BRAID_CONFIG_DIR,
    BRAID_AGY_PLUGINS_DIR: process.env.BRAID_AGY_PLUGINS_DIR,
    BRAID_CODEX_MARKETPLACE_DIR: process.env.BRAID_CODEX_MARKETPLACE_DIR,
  };
  process.env.BRAID_HOME = path.join(tmp, 'braid-home');
  process.env.BRAID_CONFIG_DIR = path.join(tmp, 'braid-home');
  process.env.BRAID_AGY_PLUGINS_DIR = path.join(tmp, 'agy-plugins');
  process.env.BRAID_CODEX_MARKETPLACE_DIR = path.join(tmp, 'codex-market');
  try {
    return fn(tmp);
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
}

test('HOST_IDS, HOST_SPECS, INSTALLABLE_HOSTS and dispatch tables stay in lockstep', () => {
  assert.deepEqual([...HOST_IDS], EXPECTED_HOST_ORDER);
  assert.deepEqual(Object.keys(HOST_SPECS), EXPECTED_HOST_ORDER);
  assert.deepEqual([...INSTALLABLE_HOSTS], EXPECTED_HOST_ORDER);
  assert.deepEqual(Object.keys(HOST_INSTALLERS), EXPECTED_HOST_ORDER);
  assert.deepEqual(Object.keys(HOST_UNINSTALLERS), EXPECTED_HOST_ORDER);
  assert.equal(Object.isFrozen(HOST_SPECS), true);
  assert.equal(Object.isFrozen(HOST_IDS), true);
  assert.strictEqual(reexportedNormalizeHostId, normalizeHostId);

  for (const id of HOST_IDS) {
    const spec = getHostSpec(id);
    assert.ok(spec, `missing spec for ${id}`);
    assert.equal(Object.isFrozen(spec), true);
    assert.equal(Object.isFrozen(spec.aliases), true);
    assert.equal(spec.id, id);
    assert.equal(typeof spec.displayName, 'string');
    assert.ok(spec.displayName.length > 0);
    assert.equal(spec.installable, true);
    assert.equal(typeof spec.supportsUi, 'boolean');
    assert.equal(typeof spec.supportsReinject, 'boolean');
    assert.equal(typeof spec.supportsThemeObserver, 'boolean');
    assert.equal(VALID_RECEIPT_KINDS.has(spec.receiptKind), true);
    assert.equal(Object.hasOwn(HOST_RECEIPT_FORMATTERS, spec.receiptKind), true);
    assert.equal(typeof HOST_RECEIPT_FORMATTERS[spec.receiptKind], 'function');
    assert.equal(typeof HOST_INSTALLERS[id], 'function');
    assert.equal(typeof HOST_UNINSTALLERS[id], 'function');
  }

  for (const [hostId, resolver] of Object.entries(HOST_TITLE_RESOLVERS)) {
    assert.equal(HOST_IDS.includes(hostId), true, `invalid title resolver key: ${hostId}`);
    assert.equal(typeof resolver, 'function');
  }
});

test('normalizeHostId normalizes all 5 hosts, aliases, cli, unknown, and empty values', () => {
  for (const id of HOST_IDS) {
    assert.equal(normalizeHostId(id), id);
    assert.equal(normalizeHostId(`  ${id.toUpperCase()}  `), id);
    for (const alias of HOST_SPECS[id].aliases) {
      assert.equal(normalizeHostId(alias), id);
      assert.equal(normalizeHostId(` ${alias.toUpperCase()} `), id);
      assert.strictEqual(getHostSpec(alias), HOST_SPECS[id]);
    }
  }

  assert.equal(normalizeHostId('antigravity'), 'agy');
  assert.equal(normalizeHostId('codex-cli'), 'codex');
  assert.equal(normalizeHostId('codex-mcp-client'), 'codex');
  assert.equal(normalizeHostId('deepseek-harness'), 'dsh');
  assert.equal(normalizeHostId('claude-code'), 'claude');
  assert.equal(normalizeHostId('grok-cli'), 'grok');

  assert.equal(normalizeHostId('cli'), 'cli');
  assert.equal(normalizeHostId('  CLI  '), 'cli');
  assert.equal(normalizeHostId('__cli__'), 'cli');
  assert.equal(normalizeHostId('__CLI__'), 'cli');
  assert.equal(getHostSpec('cli'), null);

  assert.equal(normalizeHostId('custom-host'), 'custom-host');
  assert.equal(normalizeHostId('  CustomHost  '), 'customhost');
  assert.equal(normalizeHostId('toString'), 'tostring');
  assert.equal(getHostSpec('custom-host'), null);
  assert.equal(getHostSpec('toString'), null);
  assert.equal(getHostSpec(null), null);

  for (const empty of [null, undefined, '', '   ', 123, {}]) {
    assert.equal(normalizeHostId(empty), null);
  }
});

test('hostSupportsReinject returns true only for dsh / deepseek-harness', () => {
  assert.equal(hostSupportsReinject('dsh'), true);
  assert.equal(hostSupportsReinject(' DSH '), true);
  assert.equal(hostSupportsReinject('deepseek-harness'), true);
  assert.equal(hostSupportsReinject('DeepSeek-Harness'), true);

  for (const host of [
    'agy',
    'antigravity',
    'codex',
    'codex-cli',
    'codex-mcp-client',
    'claude',
    'claude-code',
    'grok',
    'grok-cli',
    'cli',
    '__cli__',
    'unknown',
    null,
    undefined,
    '',
  ]) {
    assert.equal(hostSupportsReinject(host), false, `expected false for ${String(host)}`);
  }
});

test('HOST_DELETED_PROBES keys are valid host IDs and lookup resolves aliases', () => {
  const probeKeys = Object.keys(HOST_DELETED_PROBES);
  assert.ok(probeKeys.length >= 2);
  for (const key of probeKeys) {
    assert.equal(HOST_IDS.includes(key), true, `invalid deleted probe key: ${key}`);
    assert.equal(typeof HOST_DELETED_PROBES[key], 'function');
  }
  assert.strictEqual(getHostDeletedProbeFactory('agy'), createAgyDeletedProbe);
  assert.strictEqual(getHostDeletedProbeFactory('antigravity'), createAgyDeletedProbe);
  assert.strictEqual(getHostDeletedProbeFactory('codex'), createCodexDeletedProbe);
  assert.strictEqual(getHostDeletedProbeFactory('codex-cli'), createCodexDeletedProbe);
  assert.strictEqual(getHostDeletedProbeFactory('dsh'), createDshDeletedProbe);
  assert.strictEqual(getHostDeletedProbeFactory('deepseek-harness'), createDshDeletedProbe);
  assert.equal(getHostDeletedProbeFactory('claude'), null);
  assert.equal(getHostDeletedProbeFactory('grok'), null);
  assert.equal(getHostDeletedProbeFactory('unknown'), null);
  assert.equal(getHostDeletedProbeFactory(null), null);
});

test('runInstall, runUninstall, and printInstallResult handle every host in HOST_IDS', () => {
  withIsolatedHostEnv(() => {
    const installed = runInstall({ host: 'all', dryRun: true, registerWithCodexCli: false });
    assert.deepEqual(
      installed.results.map((r) => r.host),
      [...HOST_IDS]
    );
    for (const r of installed.results) {
      assert.equal(r.registration_status, 'prepared');
      const out = captureStdout(() => printInstallResult(r, '[dry-run] Would install '));
      assert.ok(out.length > 0, `expected formatted receipt for ${r.host}`);
      assert.match(out, /registration: prepared \(dry-run\)/u);
    }

    const recoveryOut = captureStdout(() =>
      printInstallResult(
        {
          host: 'codex',
          packageRoot: '/pkg',
          marketplaceRoot: '/mkt',
          skills: ['$braid:agy'],
          registration_status: 'registered',
          registration: { recovery: { verified: 3, updated: 2, removed: 1 } },
        },
        'Installed '
      )
    );
    assert.match(recoveryOut, /Existing Codex cache restored: 2 updated, 1 removed, 3 verified\./u);
    assert.equal(
      captureStdout(() => printInstallResult({ host: 'unknown' }, 'Installed ')),
      ''
    );

    const uninstalledAll = runUninstall({ host: 'all', dryRun: true, registerWithCli: false });
    assert.deepEqual(
      uninstalledAll.results.map((r) => r.host),
      [...HOST_IDS]
    );
    for (const id of HOST_IDS) {
      const single = runUninstall({ host: id, dryRun: true, registerWithCli: false });
      assert.deepEqual(
        single.results.map((r) => r.host),
        [id]
      );
    }
  });
});
