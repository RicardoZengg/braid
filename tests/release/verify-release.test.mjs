import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  literalMatchesVersion,
  verifyRoadmap,
  verifyVersionLiterals,
} from '../../scripts/verify-release.mjs';

test('rust/Cargo.toml requires the exact workspace version, not dependency versions', () => {
  const read = (file) => readFileSync(new URL(`../../${file}`, import.meta.url), 'utf8');
  const { version } = JSON.parse(read('package.json'));
  const path = 'rust/Cargo.toml';
  const manifest = { path, source: read(path) };
  assert.deepEqual(verifyVersionLiterals([manifest], version), []);
  assert.equal(verifyVersionLiterals([manifest], `${version}-rc.1`).length, 1);
  const source = `[workspace.package]\n[dependencies.foo]\nversion = "${version}"`;
  assert.equal(verifyVersionLiterals([{ path, source }], version).length, 1);
});

test('verify-release CLI defaults to rust/Cargo.toml and the roadmap gate', () => {
  const script = fileURLToPath(new URL('../../scripts/verify-release.mjs', import.meta.url));
  const result = spawnSync(process.execPath, [script], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /verify-release: versions match /u);
});

test('release gate limits unchecked items and waivers to the target version', () => {
  const roadmap = [
    '## Plans',
    '### v1.8.0 Workbench',
    '- [x] offline',
    '#### Host checks',
    '- [ ] desktop',
    '- [ ] CI <!-- release-waiver: v1.8.0 -->',
    '```md',
    '- [ ] example',
    '### v1.9.0 example',
    '```',
    '### v1.8.01',
    '- [ ] another release',
    '### v1.9.0',
    '- [ ] pending <!-- release-waiver: v1.8.0 -->',
  ].join('\r\n');
  assert.deepEqual(verifyRoadmap(roadmap, '1.8.0'), [
    'docs/ROADMAP.md:5 v1.8.0 unchecked: desktop',
  ]);
  assert.deepEqual(verifyRoadmap(roadmap.replace('- [ ] desktop', '- [x] desktop'), '1.8.0'), []);
  assert.equal(verifyRoadmap(roadmap, '1.9.0').length, 1);
  assert.equal(verifyRoadmap(roadmap, '1.8.0-rc.1').length, 2);
});

test('stable version accepts the exact fallback literal', () => {
  const errors = verifyVersionLiterals(
    [{ path: 'src/update-check.mjs', source: "return '1.1.0';" }],
    '1.1.0'
  );
  assert.deepEqual(errors, []);
  assert.equal(literalMatchesVersion('1.1.0', '1.1.0'), true);
});

test('prerelease accepts the stable fallback literal and the full tag', () => {
  const stable = [{ path: 'src/mcp/braid-mcp.mjs', source: "return '1.1.0';" }];
  const full = [{ path: 'src/mcp/braid-mcp.mjs', source: "return '1.1.0-rc.1';" }];
  assert.deepEqual(verifyVersionLiterals(stable, '1.1.0-rc.1'), []);
  assert.deepEqual(verifyVersionLiterals(full, '1.1.0-rc.1'), []);
});

test('mismatched and missing literals fail', () => {
  assert.deepEqual(verifyVersionLiterals([{ path: 'a.mjs', source: "return '1.0.0';" }], '1.1.0'), [
    'a.mjs fallback literal 1.0.0 != 1.1.0',
  ]);
  assert.deepEqual(
    verifyVersionLiterals([{ path: 'b.mjs', source: 'export const x = 1;' }], '1.1.0'),
    ['b.mjs has no version fallback literal']
  );
  assert.equal(literalMatchesVersion('1.1.0', '1.1.0-rc.1'), true);
  assert.equal(literalMatchesVersion('1.0.0', '1.1.0-rc.1'), false);
});
