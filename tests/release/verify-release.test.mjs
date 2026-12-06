import test from 'node:test';
import assert from 'node:assert/strict';
import { literalMatchesVersion, verifyVersionLiterals } from '../../scripts/verify-release.mjs';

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
