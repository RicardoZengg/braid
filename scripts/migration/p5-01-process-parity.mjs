import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseBorn, workerIdentity } from '../../src/process-tree.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const target = path.join(root, 'rust', 'target');
const base = path.join(target, 'tmp');
mkdirSync(base, { recursive: true });
const dir = mkdtempSync(path.join(base, 'p5-parity-'));

try {
  const windows = process.platform === 'win32';
  if (windows) assert.equal(process.arch, 'x64', 'Track W requires Windows x64');
  const env = {
    ...process.env,
    TEMP: dir,
    TMP: dir,
    TMPDIR: dir,
    BRAID_HOME: dir,
    BRAID_CONFIG_DIR: dir,
    CARGO_TARGET_DIR: target,
    P5_OBSERVER_PID: String(process.pid),
  };
  delete env.NODE_OPTIONS;
  delete env.P5_TEST_CRASH_OWNER_DIR;
  const result = spawnSync(
    'cargo',
    [
      'test',
      '--manifest-path',
      'rust/Cargo.toml',
      '--locked',
      '-p',
      'braid-core',
      '--test',
      'process_runtime',
      '--',
      '--test-threads=1',
      '--nocapture',
    ],
    { cwd: root, env, windowsHide: true, encoding: 'utf8', timeout: 120_000 }
  );
  if (result.error) throw result.error;
  process.stdout.write(result.stdout);
  if (result.status !== 0) process.stderr.write(result.stderr);
  assert.equal(result.status, 0, 'process_runtime failed');
  const required = ['registration_rejects', 'cleanup_reaps_chain', 'stale_or_missing_identity'];
  if (windows) required.push('failed_member_query', 'owner_exit_without_destructors');
  for (const name of required) {
    assert.match(result.stdout, new RegExp(`test ${name}\\w* \\.\\.\\. ok`, 'u'));
  }

  // Both providers probe this still-live observer, independently of the managed targets.
  const rust = JSON.parse(/P5_IDENTITY=(\{.*\})/u.exec(result.stdout)?.[1] ?? 'null');
  const js = workerIdentity(process.pid);
  assert.equal(rust?.pid, process.pid);
  assert.equal(js?.pid, process.pid);
  if (windows) {
    assert.match(rust.born, /\.\d{7}Z$/u);
    // The JS probe truncates FILETIME to microseconds. No floating point conversion.
    assert.equal(parseBorn(rust.born) / 10n, parseBorn(js.born) / 10n);
  } else if (process.platform === 'linux') {
    assert.ok(js.linux_start);
    assert.equal(rust.linux_start, js.linux_start);
  } else {
    assert.equal(rust.born, js.born.replace(/ +/gu, ' '));
  }
  console.log(`P5-01 ${windows ? 'win_job' : 'posix_pgid'}: JS/Rust identity parity OK`);
} finally {
  rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
}
