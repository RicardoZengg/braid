import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { CORE_CONTRACT_VERSION } from '../../src/core-contract.mjs';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const rustManifest = path.join(ROOT_DIR, 'rust', 'Cargo.toml');

function run(command, args, options = {}) {
  return spawnSync(command, args, {
    cwd: ROOT_DIR,
    encoding: 'utf8',
    windowsHide: true,
    ...options,
  });
}

function nativeAddonPath() {
  const candidate = path.join(ROOT_DIR, 'rust', 'target', 'release', 'braid_node.node');
  assert.ok(
    fs.existsSync(candidate),
    `Missing ${candidate}; run cargo build --manifest-path rust/Cargo.toml --workspace --release ` +
      'and copy rust/target/release/braid_node.dll to rust/target/release/braid_node.node first.'
  );
  return candidate;
}

const addonPath = path.join(ROOT_DIR, 'rust', 'target', 'release', 'braid_node.node');
const requireNativeAddon = process.env.BRAID_REQUIRE_RUST_NODE === '1';

test('Cargo workspace contains only the two non-placeholder P2 crates', () => {
  const result = run('cargo', [
    'metadata',
    '--manifest-path',
    rustManifest,
    '--format-version',
    '1',
    '--no-deps',
    '--frozen',
  ]);
  assert.equal(result.status, 0, result.stderr);
  const metadata = JSON.parse(result.stdout);
  const packages = metadata.workspace_members
    .map((id) => metadata.packages.find((pkg) => pkg.id === id)?.name)
    .sort();
  assert.deepEqual(packages, ['braid-core', 'braid-node']);
  const core = metadata.packages.find((pkg) => pkg.name === 'braid-core');
  const node = metadata.packages.find((pkg) => pkg.name === 'braid-node');
  assert.deepEqual(core.dependencies.map((dependency) => dependency.name).sort(), [
    'serde',
    'serde_json',
  ]);
  assert.ok(node.dependencies.some((dependency) => dependency.name === 'braid-core'));
  assert.ok(!core.dependencies.some((dependency) => dependency.name.startsWith('napi')));

  const toolchain = fs.readFileSync(path.join(ROOT_DIR, 'rust', 'rust-toolchain.toml'), 'utf8');
  assert.match(toolchain, /channel\s*=\s*["']1\.101\.0["']/u);
});

test('npm pack dry-run excludes Rust sources, manifests, and prototype binaries', () => {
  const packageJson = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'package.json'), 'utf8'));
  assert.ok(!packageJson.dependencies || Object.keys(packageJson.dependencies).length === 0);
  assert.ok(!packageJson.files.some((entry) => entry === 'rust/' || entry.startsWith('rust/')));

  const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const npmArgs = ['pack', '--dry-run', '--json'];
  const result =
    process.platform === 'win32'
      ? run(process.env.ComSpec ?? 'cmd.exe', ['/d', '/s', '/c', npm, ...npmArgs])
      : run(npm, npmArgs);
  assert.equal(result.status, 0, result.stderr ?? result.error?.message ?? 'npm failed');
  const report = JSON.parse(result.stdout);
  const entries = Array.isArray(report)
    ? report
    : Array.isArray(report.files)
      ? [report]
      : Object.values(report);
  const files = entries.flatMap((entry) => entry.files ?? []).map((entry) => entry.path);
  assert.ok(files.includes('package.json'));
  assert.ok(files.includes('src/cli.mjs'));
  for (const file of files) {
    assert.doesNotMatch(file, /(^|\/)rust\//u, file);
    assert.doesNotMatch(file, /\.rs$|(^|\/)Cargo\.toml$|\.node$/u, file);
  }
});

test(
  'the built Rust N-API binding loads through createRequire and matches the JS contract',
  { skip: !fs.existsSync(addonPath) && !requireNativeAddon ? 'release .node not built' : false },
  () => {
    const builtAddonPath = nativeAddonPath();
    const addon = createRequire(import.meta.url)(builtAddonPath);
    assert.equal(typeof addon.getHandshakeJson, 'function');
    assert.equal(typeof addon.isCompatibleVersion, 'function');
    const handshake = JSON.parse(addon.getHandshakeJson());
    assert.deepEqual(handshake, {
      version: CORE_CONTRACT_VERSION,
      operations: [
        'readJobEventTimeline',
        'query.status',
        'query.observe',
        'query.result',
        'query.board',
        'query.detail',
        'query.context',
        'query.trajectories',
        'query.diff',
        'query.export',
        'query.handoff',
        'query.usage',
        'policy.effective',
        'policy.models',
        'policy.route',
        'workspace.preflight',
        'recovery.preview',
        'admin.diagnose',
      ],
    });
    assert.equal(addon.isCompatibleVersion(CORE_CONTRACT_VERSION), true);
    assert.equal(addon.isCompatibleVersion(CORE_CONTRACT_VERSION + 1), false);
    assert.equal(addon.isCompatibleVersion(1.25), false);
    assert.equal(addon.isCompatibleVersion(4_294_967_297), false);
    assert.equal(addon.isCompatibleVersion(-4_294_967_295), false);
  }
);
