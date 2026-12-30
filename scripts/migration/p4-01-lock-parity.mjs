// Real JS and Rust processes, no bridge, mocked filesystem or fallback.
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { updateTrajectoryState } from '../../src/job-store.mjs';
import { readTextRetry, withStateLock } from '../../src/state-lock.mjs';
import { FAKE_FILES, ROOT_DIR } from '../../tests/helpers/paths.mjs';

const target = join(ROOT_DIR, 'rust', 'target');
const base = join(target, 'tmp');
const script = fileURLToPath(import.meta.url);
const run = promisify(execFile);
const workers = ['js0', 'js1', 'rust0', 'rust1'];
const opts = { cwd: ROOT_DIR, encoding: 'utf8', windowsHide: true, timeout: 60000 };
const rustArgs = ['--ignored', '--exact', 'parity_worker', '--nocapture'];
const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

function until(ready) {
  const deadline = performance.now() + 15000;
  while (!ready()) {
    assert.ok(performance.now() < deadline, `barrier timeout: ${ready}`);
    pause(5);
  }
}

function jsWorker(dir, action) {
  const lock = join(dir, 'state.lock');
  if (action === 'hold') {
    withStateLock(lock, () => {
      fs.writeFileSync(join(dir, 'held'), '');
      until(() => fs.readdirSync(dir).some((name) => name.startsWith('state.lock.owner-')));
      pause(300);
      fs.writeFileSync(join(dir, 'leaving'), '');
    });
  } else if (action === 'wait') {
    until(() => fs.existsSync(join(dir, 'held')));
    const start = performance.now();
    withStateLock(lock, () => {
      assert.ok(fs.existsSync(join(dir, 'leaving')), 'JS stole a live Rust lock');
      fs.writeFileSync(join(dir, 'waited'), String(Math.floor(performance.now() - start)));
    });
  } else if (action === 'crash') {
    withStateLock(lock, () => process.exit(0)); // deliberately bypass finally
  } else if (action === 'reap') {
    withStateLock(lock, () => fs.writeFileSync(join(dir, 'reaped'), ''));
  } else {
    assert.ok(workers.includes(action));
    for (let i = 0; i < 25; i++) {
      fs.writeFileSync(join(dir, `${action}-${i}`), '');
      until(() => workers.every((name) => fs.existsSync(join(dir, `${name}-${i}`))));
      updateTrajectoryState(dir, (state) => {
        state.count++;
        state.trace.push(action);
      });
    }
  }
}

function buildWorker() {
  const args = [
    'test',
    '--manifest-path',
    'rust/Cargo.toml',
    '--target-dir',
    target,
    '--locked',
    '-p',
    'braid-core',
    '--test',
    'state_lock',
    '--no-run',
    '--message-format=json',
  ];
  const output = execFileSync('cargo', args, { ...opts, timeout: 180000 });
  const artifact = output
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line))
    .find((row) => row.target?.name === 'state_lock' && row.executable);
  assert.ok(artifact, 'missing state_lock test executable');
  return artifact.executable;
}

async function scenario(executable, check) {
  const dir = fs.mkdtempSync(join(base, 'p4-01-'));
  const lock = join(dir, 'state.lock');
  const file = join(dir, 'state.json');
  const env = { ...process.env, BRAID_HOME: dir, BRAID_CONFIG_DIR: dir };
  for (const [name, fake] of Object.entries(FAKE_FILES)) env[`${name.toUpperCase()}_BIN`] = fake;
  const options = (action) => ({
    ...opts,
    env: { ...env, P4_LOCK_FIXTURE: basename(dir), P4_LOCK_ACTION: action },
  });
  const js = (action) => run(process.execPath, [script, '--worker'], options(action));
  const rust = async (action) => {
    const { stdout } = await run(executable, rustArgs, options(action));
    if (action !== 'crash') assert.match(stdout, /1 passed/);
  };
  const timeout = () => {
    const stdout = execFileSync(executable, rustArgs, options('timeout'));
    assert.match(stdout, /1 passed/);
  };
  try {
    await check({ dir, lock, file, js, rust, timeout });
    assert.ok(!fs.existsSync(lock));
    assert.ok(!fs.readdirSync(dir).some((name) => /^(state\.lock\.|state\.json\.tmp)/.test(name)));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  }
}

async function together(...children) {
  // Do not tear down the fixture until *all* writers have closed their handles.
  const results = await Promise.allSettled(children);
  const errors = results.filter((r) => r.status === 'rejected').map((r) => r.reason);
  if (errors.length) throw new AggregateError(errors, 'lock workers failed');
}

async function main() {
  const executable = buildWorker();
  fs.mkdirSync(base, { recursive: true });
  const test = (check) => scenario(executable, check);
  await test(({ lock, timeout }) => {
    withStateLock(lock, () => {
      const before = fs.readdirSync(lock);
      timeout();
      assert.deepEqual(fs.readdirSync(lock), before);
    });
    console.log('JS held: Rust timed out without changing the marker');
  });
  for (const jsHolds of [true, false]) {
    await test(async ({ dir, js, rust }) => {
      const [hold, wait] = jsHolds ? [js, rust] : [rust, js];
      await together(hold('hold'), wait('wait'));
      const elapsed = Number(fs.readFileSync(join(dir, 'waited'), 'utf8'));
      assert.ok(elapsed >= 300, `unexpected wait: ${elapsed} ms`);
      console.log(`${jsHolds ? 'JS -> Rust' : 'Rust -> JS'}: waited ${elapsed} ms`);
    });
  }
  await test(async ({ file, js, rust }) => {
    const extension = { list: [true, null, { note: '历史轨迹' }], nested: { x: 7 } };
    const initial = { jobs: [], sessions: {}, extension, count: 0, trace: [] };
    fs.writeFileSync(file, JSON.stringify(initial));
    // A lock-free reader must see whole snapshots, not just a parseable final state.
    let last = 0;
    let readError;
    const observer = setInterval(() => {
      try {
        const snapshot = JSON.parse(readTextRetry(file));
        assert.equal(snapshot.count, snapshot.trace.length);
        assert.ok(snapshot.count >= last);
        assert.deepEqual(snapshot.extension, extension);
        last = snapshot.count;
      } catch (err) {
        readError ??= err;
      }
    }, 5);
    try {
      await together(js('js0'), js('js1'), rust('rust0'), rust('rust1'));
    } finally {
      clearInterval(observer);
    }
    assert.ifError(readError);
    assert.ok(last > 0, 'reader missed all commits');
    const state = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.deepEqual(state, { ...initial, count: 100, trace: state.trace });
    assert.equal(state.trace.length, 100);
    for (let i = 0; i < 100; i += 4) assert.deepEqual(state.trace.slice(i, i + 4).sort(), workers);
    console.log('2 JS + 2 Rust x 25: count=100; all rounds and unknown fields intact');
  });
  for (const jsDies of [true, false]) {
    await test(async ({ dir, lock, js, rust }) => {
      const [die, recover] = jsDies ? [js, rust] : [rust, js];
      await die('crash');
      const names = fs.readdirSync(lock);
      assert.equal(names.length, 1);
      const marker =
        /^owner-(\d+)-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
      assert.match(names[0], marker);
      assert.equal(fs.statSync(join(lock, names[0])).size, 0);
      assert.throws(() => process.kill(Number(marker.exec(names[0])[1]), 0), { code: 'ESRCH' });
      await recover('reap');
      assert.ok(fs.existsSync(join(dir, 'reaped')));
      console.log(`${jsDies ? 'Rust' : 'JS'} recovered the other process's abandoned lock`);
    });
  }
  await test(async ({ file, rust }) => {
    const original = '{ "count": 100, "keep": true }\n';
    fs.writeFileSync(file, original);
    await rust('failure');
    assert.equal(fs.readFileSync(file, 'utf8'), original);
    console.log('Failed replacement: original bytes intact');
  });
}

if (process.argv[2] === '--worker') {
  const name = process.env.P4_LOCK_FIXTURE;
  assert.match(name, /^p4-01-[a-z0-9]+$/i);
  jsWorker(join(base, name), process.env.P4_LOCK_ACTION);
} else {
  await main();
}
