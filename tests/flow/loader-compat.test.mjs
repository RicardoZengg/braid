import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { loadFlowModule } from '../../src/flow/loader.mjs';
import { parseCliArgs } from '../../src/cli-args.mjs';
import { agent } from '../../src/flow/primitives.mjs';
import { makeTempGitRepo, RM_OPTS, ROOT_DIR } from '../helpers/flow.mjs';

function writeFlow(repo, name, specifier, member = 'agent') {
  const file = path.join(repo, `${name}.mjs`);
  fs.writeFileSync(
    file,
    `import { ${member} } from '${specifier}';\nexport default async () => ${member};\n`
  );
  return file;
}

test('braid/flow and @ricardozengg/braid/flow resolve to the same primitives', async () => {
  const repo = makeTempGitRepo('braid-flow-compat-');
  try {
    const legacy = await loadFlowModule(writeFlow(repo, 'legacy', 'braid/flow'));
    const scoped = await loadFlowModule(writeFlow(repo, 'scoped', '@ricardozengg/braid/flow'));
    assert.equal(legacy.kind, 'functional');
    assert.equal(scoped.kind, 'functional');
    assert.equal(await legacy.runner(), agent);
    assert.equal(await scoped.runner(), agent);
  } finally {
    fs.rmSync(repo, RM_OPTS);
  }
});

test('braid and @ricardozengg/braid resolve to the same CLI entrypoint', async () => {
  const repo = makeTempGitRepo('braid-cli-compat-');
  try {
    const legacy = await loadFlowModule(writeFlow(repo, 'legacy-cli', 'braid', 'parseCliArgs'));
    const scoped = await loadFlowModule(
      writeFlow(repo, 'scoped-cli', '@ricardozengg/braid', 'parseCliArgs')
    );
    assert.equal(await legacy.runner(), parseCliArgs);
    assert.equal(await scoped.runner(), parseCliArgs);
  } finally {
    fs.rmSync(repo, RM_OPTS);
  }
});

test('release workflow verifies versions, builds 5 native CLIs, and gates npm publish', () => {
  const workflowPath = path.join(ROOT_DIR, '.github', 'workflows', 'release.yml');
  assert.equal(fs.existsSync(workflowPath), true);
  const yml = fs.readFileSync(workflowPath, 'utf8');

  assert.match(yml, /push:\s*\n\s*tags:\s*\[['"]v\*['"]\]/u);
  assert.match(yml, /workflow_dispatch:/u);
  assert.match(yml, /dry_run:/u);
  assert.match(yml, /contents: write/u);
  assert.match(yml, /id-token: write/u);

  const versionLocations = [
    'package.json',
    'package-lock.json',
    '.antigravity-plugin/plugin.json',
    '.claude-plugin/plugin.json',
    '.codex-plugin/plugin.json',
    '.grok-plugin/plugin.json',
    'dsh/package.json',
    'rust/Cargo.toml',
  ];
  for (const location of versionLocations) {
    assert.ok(yml.includes(location), `release workflow must verify ${location}`);
  }
  assert.match(yml, /does not match package\.json/u);
  assert.match(yml, /node scripts\/verify-release\.mjs\s*$/mu);
  assert.match(yml, /execFileSync\('npm', \['pack', '--dry-run', '--json'\]/u);
  assert.match(yml, /@ricardozengg\/braid/u);

  for (const osName of [
    'ubuntu-latest',
    'ubuntu-24.04-arm',
    'macos-latest',
    'macos-15-intel',
    'windows-latest',
  ]) {
    assert.ok(yml.includes(`os: ${osName}`), `release workflow must build/test on ${osName}`);
  }
  assert.match(yml, /cargo build --release --locked -p braid-cli --bin braid/u);
  assert.match(yml, /node scripts\/verify-clean-room\.mjs --bin .* --skip-pack/u);
  assert.match(yml, /pattern: braid-bin-\*/u);
  assert.match(yml, /sha256sum -c .*SHA256SUMS/u);
  assert.doesNotMatch(yml, /braid_node\.node|BRAID_REQUIRE_RUST_NODE|scripts\/migration\/p6-/u);
  assert.doesNotMatch(yml, /src\/mcp\/braid-mcp\.mjs|src\/update-check\.mjs/u);
  assert.match(yml, /node tests\/run\.mjs --test-concurrency=4 --test-timeout=240000/u);
  assert.match(yml, /node tests\/run\.mjs --test-timeout=240000/u);

  assert.match(yml, /gh release view "\$TAG"/u);
  assert.match(yml, /gh release create "\$TAG" release-assets\/\*/u);
  assert.match(yml, /--generate-notes/u);
  assert.match(yml, /secrets\.NPM_TOKEN/u);
  assert.match(yml, /npm publish --access public/u);
  assert.match(yml, /--tag next/u);
  assert.match(yml, /GITHUB_STEP_SUMMARY/u);
});
