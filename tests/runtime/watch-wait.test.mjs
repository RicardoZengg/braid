import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { jobWatchPaths, watchWait } from '../../src/watch-wait.mjs';
import { waitForSingleJob } from '../../src/commands/lifecycle.mjs';
import { waitForBatchJobs } from '../../src/batch-wait.mjs';
import { workspaceStateDir } from '../../src/job-store.mjs';
import { mockWorkerTable, withTempWorkspace } from '../helpers/sidebar.mjs';

test('watchWait rejects malformed deadlines before creating a timer', async () => {
  for (const deadline of ['20m60000', NaN, -Infinity]) {
    await assert.rejects(watchWait({ deadline, check: () => false }), /deadline/);
  }
  assert.equal(await watchWait({ deadline: Infinity, check: () => true }), true);
});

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

test('M06: one identity snapshot per wake, reuse at next fallback', async (t) => {
  const { createWaitProbe } = await import('../../src/watch-wait.mjs');
  const { inspectJob } = await import('../../src/job-store.mjs');
  const born = '2026-12-01T00:00:00Z';
  const job = {
    id: 'quiet',
    pid: 42,
    status: 'running',
    worker_identity: { pid: 42, born },
    cancel_requested_at: born,
  };
  let stamp = born;
  const queries = [];
  let wake;
  t.mock.method(globalThis, 'setTimeout', (cb, ms) => {
    wake = { cb, ms };
  });
  let clock = 0;
  const probe = createWaitProbe({
    kill: () => {},
    now: () => clock,
    table: () => {
      queries.push(clock);
      return [{ pid: 42, born: stamp }];
    },
  });
  const waiting = watchWait({
    fallbackMs: 200,
    check: () => inspectJob(job, probe).status === 'canceled',
  });
  assert.deepEqual(queries, [0]);
  assert.equal(wake.ms, 200);
  await Promise.resolve();
  stamp = '2026-12-01T00:00:01Z';
  clock += wake.ms;
  wake.cb();
  assert.equal(await waiting, true);
  assert.deepEqual(queries, [0, 200]);
});

test('07-6: job waits ignore progress noise and check each state wake once', async (t) => {
  let notify;
  let closed = false;
  let checks = 0;
  t.mock.method(fs, 'watch', (_dir, callback) => {
    notify = callback;
    return {
      on() {},
      close() {
        closed = true;
      },
    };
  });
  const waiting = watchWait({
    paths: [os.tmpdir()],
    watchFile: 'state.json',
    repeat: true,
    check: () => ++checks >= 3,
    fallbackMs: 5000,
    timeoutMs: 5000,
  });
  assert.equal(checks, 2);
  notify('change', 'jobs');
  notify('rename', 'state.json.tmp-42');
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(checks, 2);
  notify('rename', 'state.json');
  assert.equal(await waiting, true);
  assert.equal(checks, 3);
  assert.ok(closed);
});

test('07-6: a new execution between subscription checks needs a new table', async () => {
  const { createWaitProbe } = await import('../../src/watch-wait.mjs');
  const pid = process.pid;
  let born = '2026-01-01T00:00:00Z';
  let reads = 0;
  const probe = createWaitProbe({
    table: () => {
      reads++;
      return [{ pid, born }];
    },
  });
  let seq = 1;
  await watchWait({
    check: () => {
      const job = {
        id: 'flow',
        pid,
        worker_identity: { pid, born },
        workflow: { execution_seq: seq },
      };
      assert.equal(probe(job).state, 'matched');
      if (seq === 2) return true;
      seq++;
      born = '2026-01-01T00:01:00Z';
      return false;
    },
  });
  assert.equal(reads, 2);
});

test('07-6: wait counts one table per wake including the final response', async (t) => {
  await withTempWorkspace(async ({ repo }) => {
    const file = path.join(workspaceStateDir(repo), 'state.json');
    const born = '2026-01-01T00:00:00Z';
    const later = '2026-01-01T00:01:00Z';
    const job = {
      target: 'codex',
      status: 'running',
      started_at: born,
      pid: process.pid,
      worker_identity: { pid: process.pid, born },
    };
    const jobs = [
      { ...job, id: 'live' },
      { ...job, id: 'peer' },
      { ...job, id: 'failed', status: 'error' },
    ];
    const original = JSON.stringify({ workspace_root: repo, jobs });
    fs.writeFileSync(file, original);
    let reads = 0;
    let reuseAt = Infinity;
    mockWorkerTable(t, () => (++reads >= reuseAt ? later : born));
    const exitCode = process.exitCode;
    let output = '';
    const nativeWrite = process.stdout.write.bind(process.stdout);
    const write = t.mock.method(process.stdout, 'write', (chunk, ...args) => {
      if (typeof chunk !== 'string') return nativeWrite(chunk, ...args);
      output += chunk;
      return true;
    });
    try {
      await waitForSingleJob('live', { root: repo, budget: 0 });
      assert.equal(process.exitCode, 2);
      assert.equal(JSON.parse(output).worker_check.state, 'matched');
      assert.equal(reads, 1);

      reads = 0;
      output = '';
      const opts = { root: repo, budget: 5000, pollMs: 20, identityRecheckMs: 20 };
      await waitForBatchJobs(['live', 'failed'], { ...opts, failFast: true });
      assert.equal(process.exitCode, 3);
      assert.equal(JSON.parse(output).early_exit_reason, 'fail_fast');
      assert.equal(reads, 1);

      // 无文件事件，第一次回退仍匹配，第二次回退发现 PID 被复用。
      for (const ids of [['live'], ['live', 'peer']]) {
        reads = 0;
        reuseAt = 3;
        if (ids.length === 1) await waitForSingleJob(ids[0], opts);
        else await waitForBatchJobs(ids, opts);
        assert.equal(process.exitCode, 3);
        assert.equal(reads, 3);
      }
      assert.equal(fs.readFileSync(file, 'utf8'), original);
    } finally {
      write.mock.restore();
      process.exitCode = exitCode;
    }
  });
});

test('07-6: createWaitProbe throttles checks with instant ESRCH, alignment & reuse', async () => {
  const { createWaitProbe, DEFAULT_WAIT_IDENTITY_RECHECK_MS } =
    await import('../../src/watch-wait.mjs');
  const bornA = '2026-01-01T00:00:00Z';
  const bornB = '2026-01-01T00:00:01Z';
  const reusedBorn = '2026-01-01T00:05:00Z';
  let clock = 0;
  let reads = 0;
  let kills = 0;
  let stampA = bornA;
  let killBehavior = 'ok';
  const probe = createWaitProbe({
    identityRecheckMs: DEFAULT_WAIT_IDENTITY_RECHECK_MS,
    now: () => clock,
    kill: () => {
      kills += 1;
      if (killBehavior === 'esrch') throw Object.assign(new Error('gone'), { code: 'ESRCH' });
      if (killBehavior === 'eperm') throw Object.assign(new Error('denied'), { code: 'EPERM' });
    },
    table: () => {
      reads += 1;
      return [
        { pid: 42, born: stampA },
        { pid: 43, born: bornB },
      ];
    },
  });

  const jobA = {
    id: 'a',
    pid: 42,
    started_at: bornA,
    spec_file: 'a.spec.json',
    worker_started_at: bornA,
    worker_identity: { pid: 42, born: bornA },
  };
  const jobBPending = {
    id: 'b',
    pid: 43,
    started_at: bornB,
    spec_file: 'b.spec.json',
    worker_started_at: null,
    worker_identity: null,
  };
  const jobBReady = {
    ...jobBPending,
    worker_started_at: bornB,
    worker_identity: { pid: 43, born: bornB },
  };

  // Initial check: a queries OS once; startup_pending b does not trigger an extra query.
  const firstA = probe(jobA);
  assert.equal(firstA.state, 'matched');
  assert.equal(probe(jobBPending).reason, 'startup_pending');
  assert.equal(reads, 1);

  // Within the 5s window, fallback ticks only run kill(pid, 0) and keep truthful checked_at.
  await Promise.resolve();
  clock = 200;
  const cachedA = probe(jobA);
  assert.equal(cachedA.state, 'matched');
  assert.equal(cachedA.checked_at, firstA.checked_at);
  assert.equal(reads, 1);
  assert.ok(kills >= 1);

  // Staggered job b publishes identity at t=400: a stays cached, b triggers 1 table read.
  await Promise.resolve();
  clock = 400;
  assert.equal(probe(jobA).state, 'matched');
  assert.equal(probe(jobBReady).state, 'matched');
  assert.equal(reads, 2);

  // At t=5000, a expires -> 1 table read; b piggybacks on the same batch table and re-aligns.
  await Promise.resolve();
  clock = DEFAULT_WAIT_IDENTITY_RECHECK_MS;
  assert.equal(probe(jobA).state, 'matched');
  assert.equal(probe(jobBReady).state, 'matched');
  assert.equal(reads, 3);

  // At t=5400 (original b expiry), b was re-aligned to t=5000 -> 0 table reads.
  await Promise.resolve();
  clock = DEFAULT_WAIT_IDENTITY_RECHECK_MS + 400;
  assert.equal(probe(jobA).state, 'matched');
  assert.equal(probe(jobBReady).state, 'matched');
  assert.equal(reads, 3);

  // Instant ESRCH inside the cache window detects exit with 0 OS table queries.
  await Promise.resolve();
  clock = DEFAULT_WAIT_IDENTITY_RECHECK_MS + 600;
  killBehavior = 'esrch';
  const dead = probe(jobA);
  assert.equal(dead.state, 'exited');
  assert.equal(dead.reason, 'pid_absent');
  assert.equal(reads, 3);

  // Restored worker with changed execution triggers an immediate fresh OS check.
  await Promise.resolve();
  killBehavior = 'ok';
  clock = DEFAULT_WAIT_IDENTITY_RECHECK_MS + 800;
  assert.equal(probe({ ...jobA, workflow: { execution_seq: 2 } }).state, 'matched');
  assert.equal(reads, 4);

  // Permission flip on previously matched job invalidates cache and reports permission_denied.
  await Promise.resolve();
  killBehavior = 'eperm';
  clock = DEFAULT_WAIT_IDENTITY_RECHECK_MS + 1000;
  const denied = probe({ ...jobA, workflow: { execution_seq: 2 } });
  assert.equal(denied.state, 'unknown');
  assert.equal(denied.reason, 'permission_denied');
  assert.equal(reads, 4);

  // Silent PID reuse is caught deterministically when the recheck boundary elapses.
  await Promise.resolve();
  killBehavior = 'ok';
  clock = DEFAULT_WAIT_IDENTITY_RECHECK_MS + 1200;
  assert.equal(probe(jobA).state, 'matched');
  assert.equal(reads, 5);
  await Promise.resolve();
  stampA = reusedBorn;
  clock += DEFAULT_WAIT_IDENTITY_RECHECK_MS;
  const reused = probe(jobA);
  assert.equal(reused.state, 'reused');
  assert.equal(reads, 6);
});

test('07-6: reuse evidence respects peer refresh, reruns and late reports', async () => {
  const { createWaitProbe } = await import('../../src/watch-wait.mjs');
  const { inspectJob } = await import('../../src/job-store.mjs');
  const born = '2026-01-01T00:00:00Z';
  const later = '2026-01-01T00:01:00Z';
  const dir = makeTempDir();
  const job = {
    id: 'a',
    pid: 42,
    status: 'running',
    worker_identity: { pid: 42, born },
    workflow: { execution_seq: 1 },
    result_file: path.join(dir, 'result.md'),
  };
  const peer = { id: 'b', pid: 43, worker_identity: { pid: 43, born } };
  let clock = 0;
  let reads = 0;
  let stamp = born;
  const options = {
    now: () => clock,
    kill: () => {},
    table: () => {
      reads++;
      return [{ pid: 42, born: stamp }, peer.worker_identity];
    },
  };
  const probe = createWaitProbe({ ...options, identityRecheckMs: 5000 });
  try {
    assert.equal(probe(job).state, 'matched');
    assert.equal(probe(peer).state, 'matched');
    await Promise.resolve();
    clock = 5000;
    stamp = later;
    const reused = probe(job);
    assert.equal(reused.state, 'reused');
    assert.equal(probe(peer).state, 'matched');
    await Promise.resolve();
    clock = 10000;
    assert.equal(probe(peer).state, 'matched');
    assert.deepEqual(probe(job), reused);
    assert.equal(reads, 3);
    await Promise.resolve();
    clock += 200;
    assert.equal(inspectJob(job, probe).status, 'crashed');
    fs.writeFileSync(job.result_file + '.status.json', JSON.stringify({ status: 'done' }));
    assert.equal(inspectJob(job, probe).status, 'done');
    assert.equal(reads, 3);

    // 订阅间隙原地更新轮次与启动登记，旧快照不能随记录一起变化。
    job.workflow.execution_seq++;
    assert.equal(probe(job).state, 'reused');
    assert.equal(reads, 4);
    job.worker_identity.born = later;
    assert.equal(probe(job).state, 'matched');
    assert.equal(reads, 5);
    job.worker_started_at = later;
    assert.equal(probe(job).state, 'matched');
    assert.equal(reads, 6);

    const uncached = createWaitProbe({ ...options, identityRecheckMs: 0 });
    stamp = born;
    assert.equal(uncached(job).state, 'reused');
    await Promise.resolve();
    stamp = later;
    assert.equal(uncached(job).state, 'matched');
    assert.equal(reads, 8);

    // refreshPeers 在调用方未传 jobs 列表时应回退到 peer 自身快照，不抛 TypeError。
    const peerProbe = createWaitProbe({ ...options, identityRecheckMs: 5000, refreshPeers: true });
    const liveA = {
      id: 'a',
      pid: 42,
      status: 'running',
      worker_identity: { pid: 42, born: later },
    };
    clock = 0;
    assert.equal(peerProbe(liveA).state, 'matched');
    assert.equal(peerProbe(peer).state, 'matched');
    assert.equal(reads, 9);
    await Promise.resolve();
    clock = 5000;
    assert.equal(peerProbe(liveA).state, 'matched');
    assert.equal(reads, 10);
    await Promise.resolve();
    clock = 5200;
    assert.equal(peerProbe(peer).state, 'matched');
    assert.equal(reads, 10);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('07-6: batch wait keeps a reused worker read-only while its peer runs', async (t) => {
  await withTempWorkspace(async ({ repo }) => {
    const file = path.join(workspaceStateDir(repo), 'state.json');
    const born = '2026-01-01T00:00:00Z';
    const job = { target: 'dsh', status: 'running', pid: process.pid, started_at: born };
    const jobs = [
      { ...job, id: 'live', worker_identity: { pid: process.pid, born } },
      { ...job, id: 'old', worker_identity: { pid: process.pid, born: '2025-01-01T00:00:00Z' } },
    ];
    const original = JSON.stringify({ workspace_root: repo, jobs });
    fs.writeFileSync(file, original);
    let reads = 0;
    mockWorkerTable(t, () => {
      reads++;
      return born;
    });
    const exitCode = process.exitCode;
    let output = '';
    const nativeWrite = process.stdout.write.bind(process.stdout);
    const write = t.mock.method(process.stdout, 'write', (chunk, ...args) => {
      if (typeof chunk !== 'string') return nativeWrite(chunk, ...args);
      output += chunk;
      return true;
    });
    try {
      for (const ids of [
        ['live', 'old'],
        ['old', 'live'],
      ]) {
        reads = 0;
        output = '';
        await waitForBatchJobs(ids, { root: repo, budget: 150, pollMs: 20 });
        assert.equal(process.exitCode, 2);
        const result = JSON.parse(output);
        assert.deepEqual(
          result.jobs.map((j) => j.status),
          ids.map((id) => (id === 'old' ? 'crashed' : 'running'))
        );
        assert.equal(reads, 1);
      }
      reads = 0;
      output = '';
      await waitForBatchJobs(['old', 'live'], { root: repo, budget: 5000, failFast: true });
      assert.equal(process.exitCode, 3);
      assert.equal(JSON.parse(output).early_exit_reason, 'fail_fast');
      assert.equal(reads, 1);
      assert.equal(fs.readFileSync(file, 'utf8'), original);
    } finally {
      write.mock.restore();
      process.exitCode = exitCode;
    }
  });
});

test('07-6: default single and batch wait bound table reads across 200ms fallbacks', async (t) => {
  await withTempWorkspace(async ({ repo }) => {
    const file = path.join(workspaceStateDir(repo), 'state.json');
    const born = '2026-01-01T00:00:00Z';
    const job = {
      target: 'codex',
      status: 'running',
      started_at: born,
      pid: process.pid,
      worker_started_at: born,
      worker_identity: { pid: process.pid, born },
    };
    fs.writeFileSync(
      file,
      JSON.stringify({
        workspace_root: repo,
        jobs: [
          { ...job, id: 'live' },
          { ...job, id: 'peer' },
        ],
      })
    );
    let reads = 0;
    mockWorkerTable(t, () => {
      reads += 1;
      return born;
    });
    const exitCode = process.exitCode;
    const nativeWrite = process.stdout.write.bind(process.stdout);
    const write = t.mock.method(process.stdout, 'write', (chunk, ...args) =>
      typeof chunk === 'string' ? true : nativeWrite(chunk, ...args)
    );
    try {
      await waitForSingleJob('live', { root: repo, budget: 650, pollMs: 50 });
      assert.equal(process.exitCode, 2);
      assert.equal(
        reads,
        1,
        `expected 1 OS table read within default 5s recheck window, got ${reads}`
      );

      reads = 0;
      await waitForBatchJobs(['live', 'peer'], { root: repo, budget: 650, pollMs: 50 });
      assert.equal(process.exitCode, 2);
      assert.equal(
        reads,
        1,
        `expected 1 OS table read for batch wait within default 5s recheck window, got ${reads}`
      );
    } finally {
      write.mock.restore();
      process.exitCode = exitCode;
    }
  });
});

test('07-6: shared probe owns one waiter timer and aligned due set', async (t) => {
  const { createWaitProbe } = await import('../../src/watch-wait.mjs');
  let clock = 0;
  let reads = 0;
  let nextHandle = 0;
  const timers = new Map();
  t.mock.method(globalThis, 'setTimeout', (callback, ms) => {
    const handle = ++nextHandle;
    timers.set(handle, { callback, ms });
    return handle;
  });
  t.mock.method(globalThis, 'clearTimeout', (handle) => timers.delete(handle));

  const born = '2026-01-01T00:00:00Z';
  const jobs = ['a', 'b'].map((id, index) => ({
    id,
    pid: 42 + index,
    started_at: born,
    worker_started_at: born,
    worker_identity: { pid: 42 + index, born },
    status: 'running',
  }));
  const probe = createWaitProbe({
    identityRecheckMs: 5_000,
    refreshPeers: true,
    kill: () => {},
    now: () => clock,
    table: () => {
      reads++;
      return jobs.map((job) => job.worker_identity);
    },
  });
  probe.registerWaiter('a', { job: jobs[0] });
  probe.registerWaiter('b', { job: jobs[1] });
  assert.equal(probe.waiters.size, 2);

  assert.equal(probe(jobs[0]).state, 'matched');
  assert.equal(reads, 1);
  assert.equal(timers.size, 1, 'all waiters share one identity timer');
  assert.equal(probe.waiters.get('a').nextDueAt, 5_000);
  assert.equal(probe.waiters.get('b').nextDueAt, 5_000);
  assert.equal(probe.nextDueAt, 5_000);
  await Promise.resolve();

  clock = 5_000;
  const [handle, timer] = timers.entries().next().value;
  timers.delete(handle);
  assert.equal(timer.ms, 5_000);
  timer.callback();
  assert.equal(reads, 2, 'the due waiter set uses one process table');
  assert.equal(probe.waiters.get('a').nextDueAt, 10_000);
  assert.equal(probe.waiters.get('b').nextDueAt, 10_000);
  assert.equal(timers.size, 1);

  probe.unregisterWaiter('a');
  assert.equal(timers.size, 1, 'removing a non-final waiter does not recreate the timer');

  const reused = {
    ...jobs[1],
    worker_identity: { pid: jobs[1].pid, born: '2026-02-01T00:00:00Z' },
  };
  probe.registerWaiter('reused', { job: reused });
  assert.equal(probe(reused).state, 'reused');
  assert.equal(probe.waiters.get('reused').nextDueAt, Infinity);
  assert.equal(timers.size, 1, 'reused evidence does not create a hot timer');

  probe.unregisterWaiter('b');
  probe.unregisterWaiter('reused');
  assert.equal(timers.size, 0);
  assert.equal(probe.nextDueAt, Infinity);
});
