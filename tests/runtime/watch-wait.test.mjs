import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { jobWatchPaths, watchWait } from '../../src/watch-wait.mjs';

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'braid-watch-'));
}

function readJsonField(file, field) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))[field] ?? null;
  } catch {
    return null;
  }
}

test('wakes on an fs event well before the fallback heartbeat', async () => {
  const dir = makeTempDir();
  let timer = null;
  try {
    const stateFile = path.join(dir, 'state.json');
    fs.writeFileSync(stateFile, '{"phase":"running"}');
    timer = setTimeout(() => fs.writeFileSync(stateFile, '{"phase":"done"}'), 60);

    const started = Date.now();
    const settled = await watchWait({
      paths: [stateFile],
      check: () => readJsonField(stateFile, 'phase') === 'done',
      fallbackMs: 5000,
      deadline: Date.now() + 5000,
    });
    const elapsed = Date.now() - started;

    assert.equal(settled, true);
    assert.ok(elapsed < 1000, `expected an fs.watch wake, took ${elapsed}ms`);
  } finally {
    clearTimeout(timer);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a write between snapshot and subscribe is caught by the second snapshot', async () => {
  const dir = makeTempDir();
  try {
    const stateFile = path.join(dir, 'state.json');
    fs.writeFileSync(stateFile, 'running');
    let calls = 0;
    const settled = await watchWait({
      paths: [stateFile],
      check: () => {
        calls += 1;
        if (calls === 1) {
          // Lands after the first snapshot but before any watcher exists.
          fs.writeFileSync(stateFile, 'done');
          return false;
        }
        return fs.readFileSync(stateFile, 'utf8') === 'done';
      },
      fallbackMs: 5000,
      deadline: Date.now() + 5000,
    });

    assert.equal(settled, true);
    assert.equal(calls, 2, 'the re-check after subscribing must run exactly once here');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a satisfied condition resolves immediately with no watcher wait', async () => {
  const dir = makeTempDir();
  try {
    const started = Date.now();
    const settled = await watchWait({
      paths: [path.join(dir, 'state.json')],
      check: () => true,
      fallbackMs: 5000,
      deadline: Date.now() + 5000,
    });
    assert.equal(settled, true);
    assert.ok(Date.now() - started < 200, 'a settled snapshot must not wait at all');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a missing watch directory falls back to the heartbeat without throwing', async () => {
  const dir = path.join(os.tmpdir(), `braid-watch-missing-${process.pid}-${Date.now()}`);
  const started = Date.now();
  const settled = await watchWait({
    paths: [dir, path.join(dir, 'jobs', 'state.json')],
    check: () => false,
    timeoutMs: 5000,
    fallbackMs: 60,
  });

  assert.equal(settled, false);
  assert.ok(Date.now() - started < 2000, 'the heartbeat must fire even with nothing to watch');
  assert.equal(fs.existsSync(dir), false);
});

test('honors AbortSignal without waiting for the fallback heartbeat', async () => {
  const dir = makeTempDir();
  const controller = new AbortController();
  let timer = null;
  try {
    timer = setTimeout(() => controller.abort(), 50);
    const started = Date.now();
    const settled = await watchWait({
      paths: [dir],
      check: () => false,
      signal: controller.signal,
      fallbackMs: 5000,
      deadline: Date.now() + 5000,
    });

    assert.equal(settled, false);
    assert.ok(Date.now() - started < 1000, 'abort must wake the wait immediately');
  } finally {
    clearTimeout(timer);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('an already-aborted signal degrades to the heartbeat instead of spinning', async () => {
  const dir = makeTempDir();
  const controller = new AbortController();
  try {
    controller.abort();
    const started = Date.now();
    const settled = await watchWait({
      paths: [dir],
      check: () => false,
      signal: controller.signal,
      timeoutMs: 5000,
      fallbackMs: 80,
    });

    assert.equal(settled, false);
    assert.ok(Date.now() - started >= 60, 'must still wait one heartbeat');
    assert.ok(Date.now() - started < 2000);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ignores unrelated fs events instead of resolving on them', async () => {
  const dir = makeTempDir();
  let noiseTimer = null;
  let doneTimer = null;
  try {
    const stateFile = path.join(dir, 'state.json');
    fs.writeFileSync(stateFile, '{"phase":"running"}');
    // macOS FSEvents replays dir-creation history; any unrelated write looks the same here.
    noiseTimer = setTimeout(() => fs.writeFileSync(path.join(dir, 'unrelated.tmp'), 'noise'), 40);
    doneTimer = setTimeout(() => fs.writeFileSync(stateFile, '{"phase":"done"}'), 300);

    const started = Date.now();
    const settled = await watchWait({
      paths: [dir],
      check: () => readJsonField(stateFile, 'phase') === 'done',
      fallbackMs: 5000,
      deadline: Date.now() + 5000,
    });
    const elapsed = Date.now() - started;

    assert.equal(settled, true);
    assert.ok(elapsed >= 250, `an unrelated fs event woke the wait early after ${elapsed}ms`);
    assert.ok(elapsed < 1500, `expected the real change to wake it, took ${elapsed}ms`);
  } finally {
    clearTimeout(noiseTimer);
    clearTimeout(doneTimer);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('honors the timeout deadline when the condition never becomes true', async () => {
  const dir = makeTempDir();
  let noiseTimer = null;
  try {
    const started = Date.now();
    // Unrelated writes must not cut the deadline short either.
    noiseTimer = setTimeout(() => fs.writeFileSync(path.join(dir, 'unrelated.tmp'), 'noise'), 40);
    const settled = await watchWait({
      paths: [dir],
      check: () => false,
      timeoutMs: 120,
      fallbackMs: 5000,
    });
    const elapsed = Date.now() - started;

    assert.equal(settled, false);
    assert.ok(elapsed >= 100, `expected to wait for the deadline, took ${elapsed}ms`);
    assert.ok(elapsed < 2000, `deadline must not be ignored, took ${elapsed}ms`);
  } finally {
    clearTimeout(noiseTimer);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('jobWatchPaths points at the trajectory dir holding state.json', async () => {
  const traj = makeTempDir();
  let timer = null;
  try {
    const jobsDir = path.join(traj, 'jobs');
    fs.mkdirSync(jobsDir);
    const job = { spec_file: path.join(jobsDir, 'job-1.spec.json') };
    assert.deepEqual(jobWatchPaths(job), [traj]);
    assert.deepEqual(jobWatchPaths({}), []);

    const stateFile = path.join(traj, 'state.json');
    fs.writeFileSync(stateFile, '{"phase":"starting"}');
    timer = setTimeout(() => fs.writeFileSync(stateFile, '{"phase":"done"}'), 60);

    const started = Date.now();
    const settled = await watchWait({
      paths: jobWatchPaths(job),
      check: () => readJsonField(stateFile, 'phase') === 'done',
      fallbackMs: 5000,
      deadline: Date.now() + 5000,
    });

    assert.equal(settled, true);
    assert.ok(Date.now() - started < 1000, 'a state.json rewrite must wake the wait');
  } finally {
    clearTimeout(timer);
    fs.rmSync(traj, { recursive: true, force: true });
  }
});

test('releases every FSWatcher before resolving so the directory is deletable', async () => {
  const dir = makeTempDir();
  const stateFile = path.join(dir, 'state.json');
  fs.writeFileSync(stateFile, 'running');
  const timer = setTimeout(() => fs.writeFileSync(stateFile, 'done'), 40);

  try {
    const settled = await watchWait({
      paths: [dir],
      check: () => fs.readFileSync(stateFile, 'utf8') === 'done',
      fallbackMs: 5000,
      deadline: Date.now() + 5000,
    });
    assert.equal(settled, true);
  } finally {
    clearTimeout(timer);
  }

  // No retries: a still-open FSWatcher keeps the handle and fails this with EBUSY on Windows.
  assert.doesNotThrow(() => fs.rmSync(dir, { recursive: true, force: true }));
  assert.equal(fs.existsSync(dir), false);
});

test('a throwing check() rejects and still releases every watcher', async () => {
  const dir = makeTempDir();
  try {
    await assert.rejects(
      watchWait({
        paths: [dir],
        check: () => {
          throw new Error('snapshot exploded');
        },
        fallbackMs: 5000,
        deadline: Date.now() + 5000,
      }),
      /snapshot exploded/u
    );
    assert.doesNotThrow(() => fs.rmSync(dir, { recursive: true, force: true }));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
