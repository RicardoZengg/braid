import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  isNativeWorkerEnabled,
  nativeBinaryFileName,
  resolveNativeBraidBin,
} from '../../src/native-bin.mjs';

test('nativeBinaryFileName selects platform executable name', () => {
  assert.equal(nativeBinaryFileName('win32'), 'braid.exe');
  assert.equal(nativeBinaryFileName('darwin'), 'braid');
  assert.equal(nativeBinaryFileName('linux'), 'braid');
});

test('isNativeWorkerEnabled honors explicit rollout flags and defaults off in R1 skeleton', () => {
  assert.equal(isNativeWorkerEnabled({}), false);
  assert.equal(isNativeWorkerEnabled({ BRAID_NATIVE_WORKER: '1' }), true);
  assert.equal(isNativeWorkerEnabled({ BRAID_NATIVE_WORKER: 'true' }), true);
  assert.equal(isNativeWorkerEnabled({ BRAID_NATIVE_WORKER: '0' }), false);
  assert.equal(isNativeWorkerEnabled({ BRAID_NATIVE_WORKER: 'false' }), false);
});

test('resolveNativeBraidBin prefers BRAID_BIN_NATIVE, native/, then target/', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'braid-native-bin-'));
  try {
    const debugBin = path.join(root, 'rust', 'target', 'debug', 'braid.exe');
    fs.mkdirSync(path.dirname(debugBin), { recursive: true });
    fs.writeFileSync(debugBin, 'debug');
    assert.equal(
      resolveNativeBraidBin({ env: {}, platform: 'win32', arch: 'x64', packageRoot: root }),
      debugBin
    );

    const releaseBin = path.join(root, 'rust', 'target', 'release', 'braid.exe');
    fs.mkdirSync(path.dirname(releaseBin), { recursive: true });
    fs.writeFileSync(releaseBin, 'release');
    assert.equal(
      resolveNativeBraidBin({ env: {}, platform: 'win32', arch: 'x64', packageRoot: root }),
      releaseBin
    );

    const packagedBin = path.join(root, 'native', 'win32-x64', 'braid.exe');
    fs.mkdirSync(path.dirname(packagedBin), { recursive: true });
    fs.writeFileSync(packagedBin, 'packaged');
    assert.equal(
      resolveNativeBraidBin({ env: {}, platform: 'win32', arch: 'x64', packageRoot: root }),
      packagedBin
    );

    const explicitBin = path.join(root, 'custom-braid.exe');
    fs.writeFileSync(explicitBin, 'explicit');
    assert.equal(
      resolveNativeBraidBin({
        env: { BRAID_BIN_NATIVE: explicitBin },
        platform: 'win32',
        arch: 'x64',
        packageRoot: root,
      }),
      explicitBin
    );

    assert.equal(
      resolveNativeBraidBin({
        env: { BRAID_BIN_NATIVE: path.join(root, 'missing.exe') },
        platform: 'win32',
        arch: 'x64',
        packageRoot: root,
      }),
      null
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
