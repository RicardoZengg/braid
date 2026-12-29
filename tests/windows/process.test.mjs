import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter, getEventListeners } from 'node:events';
import { PassThrough } from 'node:stream';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { repoRoot } from '../../src/job-store.mjs';
import {
  bornAfterParent,
  parseBorn,
  parseWindowsProcessTable,
  identityTableAsync,
  processIdentity,
  processTable,
  createExecutionTree,
  createProcessProbeScheduler,
  createWorkerProbe,
  createWorkerProbeAsync,
  probeWindowsProcessTable,
  runProbeCommand,
  signalGroup,
  stopExecution,
  tree,
  verifiedDescendants,
  windowsProcessTable,
  workerIdentityAsync,
} from '../../src/process-tree.mjs';
import { SRC_DIR } from '../helpers/paths.mjs';

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

function listMjsFiles(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listMjsFiles(full));
    else if (entry.isFile() && entry.name.endsWith('.mjs')) out.push(full);
  }
  return out.sort();
}

async function waitForIdentity(pid, maxTries = 30) {
  for (let i = 0; i < maxTries; i++) {
    const id = processIdentity(pid);
    if (id) return id;
    await pause(100);
  }
  return null;
}

async function waitForRootAndChild(rootPid, maxTries = 30) {
  let rootIdentity = null;
  let child = null;
  for (let i = 0; i < maxTries && !(rootIdentity && child); i++) {
    const rows = processTable();
    rootIdentity ||= rows?.find((row) => row.pid === rootPid) || null;
    child = rows?.find((row) => row.parent === rootPid) || null;
    if (!(rootIdentity && child)) await pause(100);
  }
  return { rootIdentity, child };
}

test('every spawn and spawnSync call in src/**/*.mjs passes windowsHide: true', () => {
  const files = listMjsFiles(SRC_DIR);
  assert.ok(files.length > 0, 'src directory should contain .mjs files');
  let checkedCalls = 0;

  for (const file of files) {
    const rel = path.relative(SRC_DIR, file);
    const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (/^\s*(?:import\b|\/\/|\*)/.test(line)) continue;
      if (!/\b(spawnSync|spawn)\s*\(/.test(line)) continue;
      checkedCalls += 1;
      const block = lines.slice(i, Math.min(lines.length, i + 15)).join('\n');
      assert.match(
        block,
        /windowsHide:\s*true/,
        `Expected windowsHide: true for spawn call in src/${rel}:${i + 1}:\n${block}`
      );
    }
  }
  assert.ok(checkedCalls >= 10, `expected at least 10 spawn calls in src/, found ${checkedCalls}`);
});

test('repoRoot() memoizes and normalizes paths without re-spawning git rev-parse', () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'braid-memo-root-'));
  const sub1 = path.join(repo, 'nested', 'dir1');
  const sub2 = path.join(repo, 'nested', 'dir2');
  try {
    const init = spawnSync('git', ['init', '-q'], { cwd: repo, windowsHide: true });
    assert.equal(init.status, 0, init.stderr?.toString());
    fs.mkdirSync(sub1, { recursive: true });
    fs.mkdirSync(sub2, { recursive: true });

    const first = repoRoot(sub1);
    assert.equal(first, path.normalize(first), 'repoRoot should return a normalized path');
    assert.equal(fs.realpathSync.native(first), fs.realpathSync.native(repo));
    assert.notEqual(first, path.resolve(sub1));

    // Disable .git so any uncached git rev-parse falls back to path.resolve(dir).
    fs.renameSync(path.join(repo, '.git'), path.join(repo, '.git-disabled'));

    const cached = repoRoot(sub1);
    assert.equal(cached, first, 'repeated repoRoot(sub1) must return memoized result');

    const uncached = repoRoot(sub2);
    assert.equal(
      uncached,
      path.resolve(sub2),
      'uncached subdir must observe disabled .git, proving sub1 hit the memo cache'
    );
  } finally {
    fs.rmSync(repo, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('parseWindowsProcessTable: parses PowerShell ISO-8601, locale, and wmic outputs', () => {
  const isoSample = `
ProcessId ParentProcessId CreationDate
--------- --------------- ------------
        0               0
        4               0 2026-09-13T11:00:00.0000000+00:00
     3616            2468 2026-09-13T11:33:32.5460000+00:00
`;
  assert.deepEqual(parseWindowsProcessTable(isoSample), [
    { pid: 0, parent: 0, group: 0, born: 'unknown' },
    { pid: 4, parent: 0, group: 4, born: '2026-09-13T11:00:00.0000000+00:00' },
    { pid: 3616, parent: 2468, group: 3616, born: '2026-09-13T11:33:32.5460000+00:00' },
  ]);

  const localeSample = `
ProcessId ParentProcessId CreationDate
--------- --------------- ------------
        4               0 9/12/2026 1:00:00 PM
     1234               4 9/12/2026 1:05:00 PM
`;
  assert.deepEqual(parseWindowsProcessTable(localeSample), [
    { pid: 4, parent: 0, group: 4, born: '9/12/2026 1:00:00 PM' },
    { pid: 1234, parent: 4, group: 1234, born: '9/12/2026 1:05:00 PM' },
  ]);

  const wmicSample = `
CreationDate               ParentProcessId  ProcessId
20260912130500.000000+000  4                1234
20260912130501.000000+000  1234             5678
`;
  assert.deepEqual(parseWindowsProcessTable(wmicSample), [
    { pid: 1234, parent: 4, group: 1234, born: '20260912130500.000000+000' },
    { pid: 5678, parent: 1234, group: 5678, born: '20260912130501.000000+000' },
  ]);

  assert.deepEqual(parseWindowsProcessTable(''), []);
  assert.deepEqual(parseWindowsProcessTable(null), []);
  assert.deepEqual(parseWindowsProcessTable('random header\nno numbers here'), []);
});

test('windowsProcessTable: requests 100ns ISO-8601 via PowerShell and falls back to wmic', () => {
  const calls = [];
  const fakeRunner = (cmd, args, opts) => {
    calls.push({ cmd, args, opts });
    if (cmd === 'powershell') {
      return { status: 1, error: new Error('command not found'), stdout: '' };
    }
    if (cmd === 'wmic') {
      return {
        status: 0,
        stdout:
          'CreationDate               ParentProcessId  ProcessId\n' +
          '20260912130500.000000+000  4                1234\n',
      };
    }
    return { status: 1, stdout: '' };
  };

  const rows = windowsProcessTable(fakeRunner);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].cmd, 'powershell');
  assert.ok(calls[0].args.includes('-NoLogo'));
  assert.match(calls[0].args.at(-1), /Get-CimInstance Win32_Process/);
  assert.match(calls[0].args.at(-1), /CreationDate\.ToString\('o'\)/);
  assert.equal(calls[0].opts.windowsHide, true);
  assert.equal(calls[1].cmd, 'wmic');
  assert.equal(calls[1].opts.windowsHide, true);
  // OS probes must not inherit the caller cwd: that lock breaks Windows rmdir with EBUSY.
  assert.equal(calls[0].opts.cwd, os.tmpdir());
  assert.equal(calls[1].opts.cwd, os.tmpdir());
  assert.equal(rows.length, 1);
  assert.equal(rows[0].pid, 1234);

  const failingRunner = () => ({ status: 1, stdout: '', error: new Error('failed') });
  assert.equal(windowsProcessTable(failingRunner), null);
});

test('07-2: async table probe keeps deadline and fallback source', async () => {
  const calls = [];
  const fakeRunner = (cmd, args, opts) => {
    calls.push({ cmd, args, opts });
    if (cmd === 'powershell') return { status: 1, error: new Error('CIM denied'), stdout: '' };
    return {
      status: 0,
      stdout:
        'CreationDate               ParentProcessId  ProcessId\n' +
        '20260912130500.000000+000  4                1234\r\n',
      stderr: '',
    };
  };
  const result = await probeWindowsProcessTable({
    platform: 'win32',
    runner: fakeRunner,
    timeoutMs: 1000,
    purpose: 'tree',
    sampleRound: 7,
  });
  assert.equal(result.status, 'success');
  assert.equal(result.source, 'wmic');
  assert.equal(result.sample_round, 7);
  assert.equal(result.rows[0].pid, 1234);
  assert.deepEqual(
    calls.map(({ cmd, opts }) => [cmd, opts.windowsHide, opts.cwd]),
    [
      ['powershell', true, os.tmpdir()],
      ['wmic', true, os.tmpdir()],
    ]
  );
});

test('07-2 P06: failed CIM with rows tries WMIC without mixing snapshots', async () => {
  for (const fallback of ['missing', 'empty', 'success']) {
    const calls = [];
    const result = await probeWindowsProcessTable({
      platform: 'win32',
      runner(cmd) {
        calls.push(cmd);
        if (cmd === 'powershell') return { status: 1, stdout: '42 2 2026-12-01T00:00:00Z\r\n' };
        if (fallback === 'missing') throw Object.assign(Error('missing WMIC'), { code: 'ENOENT' });
        if (fallback === 'empty') return { status: 0, stdout: '' };
        return { status: 0, stdout: '20260912130500.000000+000 4 1234\r\n' };
      },
    });
    assert.deepEqual(calls, ['powershell', 'wmic']);
    if (fallback === 'success') {
      assert.deepEqual(
        result.rows.map((row) => row.pid),
        [1234]
      );
      assert.equal(result.source, 'wmic');
      assert.equal(result.status, 'success');
      assert.equal(result.fallback_from.reason, 'command_failed');
    } else {
      assert.deepEqual(
        result.rows.map((row) => row.pid),
        [42]
      );
      assert.equal(result.source, 'cim');
      assert.equal(result.status, 'partial');
      if (fallback === 'missing') assert.equal(result.fallback_error.error_code, 'ENOENT');
      else assert.equal(result.fallback_error.reason, 'empty_output');
    }
  }
});

test('07-2 P06: WMIC preserves blank creation dates without granting ownership', async () => {
  const stdout = [
    'CreationDate               ParentProcessId  ProcessId',
    '                           0                0',
    '20260912130500.000000+000  4                1234',
    '                           1234             1235',
    '20260912130501.000000+000  1235             1236',
  ].join('\r\n');
  const result = await probeWindowsProcessTable({
    platform: 'win32',
    runner: (cmd) => (cmd === 'wmic' ? { status: 0, stdout } : { status: 1 }),
  });
  assert.equal(result.reason, 'creation_time_unavailable');
  assert.equal(result.malformed_rows, 0);
  assert.deepEqual(result.rows, parseWindowsProcessTable(stdout));
  assert.equal(result.rows[0].pid, 0);
  assert.equal(result.rows[2].born, 'unknown');
  assert.deepEqual(verifiedDescendants(result.rows[1], result.rows), []);
});

test('07-2: cancellation releases probe and keeps timers alive', async () => {
  const makeChild = () => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.killed = false;
    child.kill = () => {
      child.killed = true;
      setImmediate(() => {
        child.emit('exit', null, 'SIGTERM');
        child.emit('close', null, 'SIGTERM');
      });
      return true;
    };
    return child;
  };
  const controller = new AbortController();
  const child = makeChild();
  let ticks = 0;
  let reached;
  const twoTicks = new Promise((resolve) => {
    reached = resolve;
  });
  const timer = setInterval(() => {
    ticks += 1;
    if (ticks >= 2) reached();
  }, 5);
  const probe = runProbeCommand('powershell', [], {
    runner: () => child,
    signal: controller.signal,
    timeoutMs: 500,
  });
  await Promise.race([twoTicks, pause(200)]);
  controller.abort();
  const result = await probe;
  clearInterval(timer);
  assert.equal(result.status, 'canceled');
  assert.equal(child.killed, true);
  assert.ok(ticks >= 2, `expected timer callbacks while probe was in flight, got ${ticks}`);
  assert.equal(child.listenerCount('close'), 0);
  assert.equal(child.stdout.listenerCount('data'), 0);
});

test('07-2: per-worker scheduler has one active probe and prioritizes cleanup', async () => {
  let starts = 0;
  const deferred = [];
  const scheduler = createProcessProbeScheduler({
    probe: ({ signal, sampleRound, priority }) =>
      new Promise((resolve) => {
        starts += 1;
        const finish = (result) =>
          resolve({ status: 'success', rows: [], sampleRound, priority, ...result });
        signal.addEventListener('abort', () => finish({ status: 'canceled' }), { once: true });
        deferred.push(finish);
      }),
  });
  const first = scheduler.request({ sampleRound: 1 });
  const second = scheduler.request({ sampleRound: 2 });
  const cleanup = scheduler.request({ priority: 'cleanup', sampleRound: 3 });
  assert.equal(starts, 1);
  await scheduler.cancelNormal();
  assert.equal(starts, 2);
  deferred.at(-1)({});
  const [firstResult, secondResult, cleanupResult] = await Promise.all([first, second, cleanup]);
  assert.equal(firstResult.status, 'canceled');
  assert.equal(secondResult.status, 'canceled');
  assert.equal(cleanupResult.priority, 'cleanup');
  assert.equal(starts, 2);
  scheduler.dispose();
});

test('07-2 P06: limits, expired CIM and cancellation never start WMIC', async () => {
  for (const pipe of ['stdout', 'stderr']) {
    const starts = [];
    const result = await probeWindowsProcessTable({
      platform: 'win32',
      maxStdoutBytes: 3,
      maxStderrBytes: 3,
      runner(command) {
        starts.push(command);
        return { status: 0, [pipe]: 'abcd' };
      },
    });
    assert.deepEqual(starts, ['powershell']);
    assert.equal(result.reason, 'output_limit');
    assert.equal(result.source, 'cim');
    assert.deepEqual(result.rows, []);
  }

  for (const stop of ['timeout', 'canceled', 'failure']) {
    const controller = new AbortController();
    const starts = [];
    let time = 100;
    const result = await probeWindowsProcessTable({
      platform: 'win32',
      now: () => time,
      timeoutMs: 30,
      deadlineAt: 120,
      signal: controller.signal,
      runner(command) {
        starts.push(command);
        if (command === 'powershell') {
          time += 15;
          if (stop === 'canceled') controller.abort();
          return { status: 1, stderr: 'CIM denied' };
        }
        if (stop === 'timeout') {
          time += 6;
          return { status: 0, stdout: '20260912130500.000000+000 4 13\r\n' };
        }
        throw Object.assign(Error('missing WMIC'), { code: 'ENOENT' });
      },
    });
    assert.equal(result.status, stop);
    assert.equal(starts.length, stop === 'canceled' ? 1 : 2);
    assert.deepEqual(result.rows, []);
    if (stop === 'canceled') continue;
    assert.equal(result.source, 'wmic');
    assert.equal(result.fallback_from.source, 'cim');
    assert.equal(result.fallback_from.reason, 'command_failed');
    if (stop === 'failure') assert.equal(result.error_code, 'ENOENT');
  }
});

test('07-2 P06: overflow waits for exit and releases both pipes without fallback', async () => {
  for (const pipe of ['stdout', 'stderr']) {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    const controller = new AbortController();
    let starts = 0;
    let exited = false;
    let killed = false;
    child.kill = () => {
      killed = true;
      setImmediate(() => {
        exited = true;
        child.emit('exit', null, 'SIGKILL');
      });
      return true;
    };
    const pending = probeWindowsProcessTable({
      platform: 'win32',
      signal: controller.signal,
      maxStdoutBytes: 4,
      maxStderrBytes: 4,
      runner: () => {
        starts++;
        return child;
      },
    });
    child[pipe].write('123');
    child[pipe].write('45');
    assert.equal(killed, true);
    const result = await pending;
    assert.equal(exited, true);
    assert.equal(result.exit_confirmed, true);
    assert.equal(result.reason, 'output_limit');
    assert.equal(starts, 1);
    assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
    assert.equal(child.eventNames().length, 0);
    for (const stream of [child.stdout, child.stderr]) {
      assert.equal(stream.destroyed, true);
      assert.equal(stream.listenerCount('data'), 0);
      assert.equal(stream.listenerCount('error'), 0);
    }
  }
});

test('07-2 P06: an unconfirmed exit or stale sample cannot release cleanup evidence', async () => {
  let starts = 0;
  const scheduler = createProcessProbeScheduler({
    probe() {
      starts++;
      return { status: 'timeout', exit_confirmed: false };
    },
  });
  await scheduler.request();
  const blocked = await scheduler.request({ priority: 'cleanup' });
  assert.equal(blocked.reason, 'exit_unconfirmed');
  assert.equal(starts, 1);
  scheduler.dispose();

  const stale = createProcessProbeScheduler({
    probe: () => ({ status: 'success', rows: [{ pid: 31 }], sample_round: 1 }),
  });
  const result = await stale.request({ priority: 'cleanup', sampleRound: 2 });
  assert.equal(result.reason, 'stale_snapshot');
  assert.equal(result.rows, undefined);
  stale.dispose();
});

test('07-2 P06: preserve good CRLF rows and reject ambiguous or missing evidence', async () => {
  const born = '2026-09-13T11:33:32.546Z';
  const stdout = [
    'ProcessId ParentProcessId CreationDate',
    '--------- --------------- ------------',
    `23 10 ${born}`,
    '24 23 2026-09-13T11:33:32.546',
    '25 23 2026-09-13T11:33:32.5460001Z',
    '26 23',
    '27 23bad',
    '28',
  ].join('\r\n');
  const result = await probeWindowsProcessTable({
    platform: 'win32',
    runner: () => ({ status: 0, stdout }),
  });
  assert.equal(result.status, 'partial');
  assert.equal(result.malformed_rows, 2);
  assert.deepEqual(result.rows, parseWindowsProcessTable(stdout));
  assert.deepEqual(
    verifiedDescendants(result.rows[0], result.rows).map((row) => row.pid),
    [25]
  );
  const table = () => result.rows;
  const opts = { kill() {}, table, now: () => 10 };
  const sync = createWorkerProbe(opts);
  const asyncProbe = createWorkerProbeAsync(opts);
  for (const [pid, reason] of [
    [23, 'creation_time_matches'],
    [24, 'creation_time_unavailable'],
    [25, 'ambiguous_precision'],
    [26, 'creation_time_unavailable'],
    [28, 'identity_unavailable'],
  ]) {
    const job = { pid, worker_identity: { pid, born } };
    assert.equal(sync(job).reason, reason);
    assert.deepEqual(await asyncProbe(job), sync(job));
  }
  for (const code of ['EPERM', 'ESRCH', 'EIO']) {
    const kill = () => {
      throw Object.assign(Error(), { code });
    };
    const job = { pid: 23, worker_identity: { pid: 23, born } };
    const check = await createWorkerProbeAsync({ ...opts, kill })(job);
    assert.deepEqual(check, createWorkerProbe({ ...opts, kill })(job));
    assert.equal(check.state, code === 'ESRCH' ? 'exited' : 'unknown');
  }
  const denied = await createWorkerProbeAsync({
    isPidAlive() {
      throw Object.assign(Error(), { code: 'EPERM' });
    },
  })({ pid: 23 });
  assert.equal(denied.reason, 'permission_denied');
  for (const text of ['', '24 23 2026-09-13T11:33:32.546', '26 23']) {
    const partial = await probeWindowsProcessTable({
      platform: 'win32',
      runner: () => ({ status: 0, stdout: text }),
    });
    assert.equal(partial.status, 'partial');
  }
});

test('07-2 P06: missing creation times cannot mask a failed or noisy cleanup query', async () => {
  for (const status of [0, 1]) {
    const result = await probeWindowsProcessTable({
      platform: 'win32',
      purpose: 'cleanup',
      runner(cmd) {
        if (cmd === 'wmic') throw Object.assign(Error('missing WMIC'), { code: 'ENOENT' });
        return { status, stdout: '42 2 2026-12-01T00:00:00Z\r\n47 2\r\n', stderr: 'Access denied' };
      },
    });
    assert.equal(result.status, 'partial');
    assert.equal(result.rows[0].pid, 42);
    const execution = createExecutionTree({ child: { pid: 31, exitCode: 0, signalCode: null } });
    const cleanup = await execution.stop(() => result, Date.now() + 1000);
    assert.deepEqual(cleanup, { confirmed: false, reason: 'incomplete_snapshot' });
    assert.equal(result.reason, status ? 'command_failed' : 'stderr_output');
  }
});

test('07-2 P06: conflicting PID rows cannot identify a worker or establish parentage', async () => {
  const born = '2026-12-01T00:00:00Z';
  const stdout = [
    `30 2 ${born}`,
    `31 30 ${born}`,
    '31 30 2026-12-01T00:00:01Z',
    `32 31 ${born}`,
    `33 30 ${born}`,
  ].join('\r\n');
  const options = { platform: 'win32', runner: () => ({ status: 0, stdout }), kill() {} };
  const sample = await probeWindowsProcessTable(options);
  assert.equal(sample.status, 'partial');
  const rows = parseWindowsProcessTable(stdout);
  const job = { pid: 31, worker_identity: { pid: 31, born } };
  assert.equal(await workerIdentityAsync(31, options), null);
  assert.equal(createWorkerProbe({ ...options, table: () => rows })(job).state, 'unknown');
  assert.equal((await createWorkerProbeAsync(options)(job)).state, 'unknown');
  assert.deepEqual(verifiedDescendants(rows[0], rows), [rows[4]]);
  assert.deepEqual(verifiedDescendants(rows[1], rows), []);
});

test('07-2 P06: cancellation or expiry before delivery invalidates identity evidence', async () => {
  for (const status of ['canceled', 'timeout']) {
    const controller = new AbortController();
    let time = 100;
    const options = {
      platform: 'win32',
      signal: controller.signal,
      now: () => time,
      deadlineAt: 200,
      detailed: true,
      runner: () => ({ status: 0, stdout: '31 0 2026-12-01T00:00:00.000000Z\r\n' }),
    };
    const pending = workerIdentityAsync(31, options);
    if (status === 'canceled') controller.abort();
    else time = 200;
    const result = await pending;
    assert.equal(result.status, status);
    assert.equal(result.source, 'powershell');
    assert.equal(result.exit_confirmed, true);
    assert.equal(result.identity, null);
    assert.deepEqual(result.rows, []);
  }
});

test('07-2 P06: cancellation and expiry after parsing invalidate tree and identity', async () => {
  for (const probe of [
    probeWindowsProcessTable,
    (opts) => workerIdentityAsync(31, opts),
    (opts) => identityTableAsync(undefined, opts),
  ]) {
    for (const [status, budget] of [
      ['canceled', {}],
      ['timeout', { deadlineAt: 200 }],
      ['timeout', { timeoutMs: 100 }],
    ]) {
      const controller = new AbortController();
      let time = 100;
      const pending = probe({
        platform: 'win32',
        signal: controller.signal,
        ...budget,
        now: () => time,
        detailed: true,
        runner: () => ({ status: 0, stdout: '31 0 2026-12-01T00:00:00Z\r\n' }),
      });
      queueMicrotask(() => {
        if (status === 'canceled') controller.abort();
        else time = 200;
      });
      const result = await pending;
      assert.equal(result.status, status);
      assert.deepEqual(result.rows, []);
      assert.ok(!result.identity);
    }
  }
});

test('07-2 P06: a canceled or expired read cannot reuse cached worker identities', async () => {
  const born = '2026-12-01T00:00:00Z';
  const jobs = [31, 32].map((pid) => ({ pid, worker_identity: { pid, born } }));
  for (const cancel of [true, false]) {
    const controller = new AbortController();
    let time = 100;
    let starts = 0;
    const read = createWorkerProbeAsync({
      signal: controller.signal,
      now: () => time,
      deadlineAt: 200,
      kill() {},
      table() {
        starts++;
        return jobs.map((job) => job.worker_identity);
      },
    });
    assert.equal((await read(jobs[0])).state, 'matched');
    if (cancel) controller.abort();
    else time = 200;
    assert.equal((await read(jobs[1])).state, 'unknown');
    assert.equal(starts, 1);
  }
});

test('07-2 P02: one lazy batch per read, separate single-PID requests, no tree probe', async () => {
  const calls = [];
  const born = '2026-12-01T00:00:00.000000Z';
  const options = {
    platform: 'win32',
    kill() {},
    runner(command, args, opts) {
      calls.push({ command, args, opts });
      return { status: 0, stdout: `31 0 ${born}\r\n32 0 ${born}\r\n` };
    },
  };
  const read = createWorkerProbeAsync(options);
  const jobs = [31, 32, 33].map((pid) => ({ pid, worker_identity: { pid, born } }));
  const states = await Promise.all(jobs.map(read));
  assert.deepEqual(
    states.map((check) => check.state),
    ['matched', 'matched', 'unknown']
  );
  assert.equal(calls.length, 1);
  await createWorkerProbeAsync(options)(jobs[0]);
  assert.equal(calls.length, 2);
  assert.deepEqual(await workerIdentityAsync(31, options), { pid: 31, born });
  for (const pid of [0, 1, -10, NaN, '31', 2 ** 45]) {
    assert.equal(await workerIdentityAsync(pid, options), null);
  }
  assert.equal(calls.length, 3);
  assert.match(calls[0].args.at(-1), /GetProcesses\(\)/);
  assert.match(calls[2].args.at(-1), /GetProcessById\(31\)/);
  for (const { command, args, opts } of calls) {
    assert.equal(command, 'powershell');
    assert.ok(args.includes('-NonInteractive'));
    assert.doesNotMatch(args.at(-1), /Get-CimInstance/);
    assert.equal(opts.windowsHide, true);
    assert.equal(opts.cwd, os.tmpdir());
  }
});

test('07-2 P02: three workers each coalesce 100 requests into two serial probes', async () => {
  const workers = Array.from({ length: 3 }, async () => {
    let running = 0;
    let peak = 0;
    const rounds = [];
    const scheduler = createProcessProbeScheduler({
      probe: async ({ sampleRound }) => {
        peak = Math.max(peak, ++running);
        rounds.push(sampleRound);
        await pause(5);
        running--;
        return { status: 'success', rows: [], sample_round: sampleRound };
      },
    });
    const requests = Array.from({ length: 100 }, () => scheduler.request());
    assert.equal(new Set(requests).size, 2);
    const results = await Promise.all(requests);
    assert.deepEqual(rounds, [1, 2]);
    assert.ok(results.slice(1).every((row) => row.sample_round === 2));
    assert.equal(peak, 1);
    assert.equal(scheduler.inFlight, false);
    scheduler.dispose();
  });
  await Promise.all(workers);
});

test('07-2 P06: losing the first waiter does not discard a shared pending sample', async () => {
  for (const cancel of [true, false]) {
    const controller = new AbortController();
    const rounds = [];
    let release;
    const scheduler = createProcessProbeScheduler({
      async probe({ sampleRound }) {
        rounds.push(sampleRound);
        if (sampleRound === 1) await new Promise((resolve) => (release = resolve));
        return { status: 'success', sample_round: sampleRound, rows: [] };
      },
    });
    const first = scheduler.request();
    const leader = scheduler.request({ signal: controller.signal, timeoutMs: 25 });
    const follower = scheduler.request();
    if (cancel) controller.abort();
    const result = await leader;
    release();
    assert.equal(result.reason, cancel ? 'canceled' : 'deadline_expired');
    assert.equal((await first).status, 'success');
    assert.equal((await follower).status, 'success');
    assert.deepEqual(rounds, [1, 2]);
    assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
    scheduler.dispose();
  }
});

test('07-2 P06: shared samples respect caller cancellation, deadline and round', async () => {
  let release;
  const rounds = [];
  const scheduler = createProcessProbeScheduler({
    async probe({ sampleRound }) {
      rounds.push(sampleRound);
      if (sampleRound === 1) await new Promise((resolve) => (release = resolve));
      return { status: 'success', sample_round: sampleRound, rows: [{ pid: 42 }] };
    },
  });
  const first = scheduler.request();
  const pending = scheduler.request();
  const controller = new AbortController();
  const canceled = scheduler.request({ signal: controller.signal });
  const expired = scheduler.request({ timeoutMs: 10 });
  const different = scheduler.request({ sampleRound: 3 });
  controller.abort();
  await pause(25);
  release();
  assert.equal((await canceled).status, 'canceled');
  assert.equal((await expired).status, 'timeout');
  assert.equal((await different).rows, undefined);
  assert.equal((await first).status, 'success');
  assert.equal((await pending).status, 'success');
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
  assert.deepEqual(rounds, [1, 2]);
  scheduler.dispose();
});

test('07-2 P06: rejected cancellation cannot certify exit or allow cleanup to start', async () => {
  let starts = 0;
  const scheduler = createProcessProbeScheduler({
    probe({ signal }) {
      starts++;
      return new Promise((resolve, reject) => {
        signal.addEventListener('abort', () => reject(Error('probe failed')), { once: true });
      });
    },
  });
  const normal = scheduler.request();
  const cleanup = scheduler.request({ priority: 'cleanup', timeoutMs: 100 });
  assert.equal((await normal).exit_confirmed, false);
  assert.equal((await cleanup).reason, 'exit_unconfirmed');
  assert.equal(starts, 1);
  scheduler.dispose();
});

test('07-2 P06: cancelNormal waits for physical exit after the reader times out', async () => {
  let release;
  const scheduler = createProcessProbeScheduler({
    probe: () => new Promise((resolve) => (release = resolve)),
  });
  try {
    const first = await scheduler.request({ timeoutMs: 15 });
    assert.equal(first.exit_confirmed, false);
    assert.equal(await scheduler.cancelNormal({ timeoutMs: 10 }), false);
    assert.equal(scheduler.inFlight, true);
    const stopped = scheduler.cancelNormal({ timeoutMs: 1000 });
    setImmediate(() => release({ status: 'canceled', exit_confirmed: true }));
    assert.equal(await stopped, true);
    assert.equal(scheduler.inFlight, false);
  } finally {
    scheduler.dispose();
  }
});

test('07-2 P06: a late exit releases only the probe slot, never the old snapshot', async () => {
  for (const dispose of [false, true]) {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => true;
    const detached = new Promise((resolve) => (child.unref = resolve));
    const starts = [];
    const scheduler = createProcessProbeScheduler({
      probe: (options) =>
        probeWindowsProcessTable({
          ...options,
          platform: 'win32',
          runner() {
            starts.push(options.priority);
            if (starts.length === 1) return child;
            return { status: 0, stdout: '32 2 2026-12-01T00:00:00Z\r\n' };
          },
        }),
    });
    try {
      const first = scheduler.request({ timeoutMs: 30 });
      child.stdout.write('31 2 2026-12-01T00:00:00Z\r\n');
      await detached;
      assert.equal((await first).exit_confirmed, false);
      assert.equal(child.stdout.destroyed, true);
      assert.equal(child.stderr.destroyed, true);
      const cleanup = scheduler.request({ priority: 'cleanup', timeoutMs: 1000 });
      assert.deepEqual(starts, ['normal']);
      if (dispose) {
        scheduler.dispose();
        assert.equal((await cleanup).status, 'canceled');
      } else {
        child.emit('exit', null, 'SIGKILL');
        const result = await cleanup;
        assert.equal(result.status, 'success');
        assert.deepEqual(
          result.rows.map((row) => row.pid),
          [32]
        );
        assert.deepEqual(starts, ['normal', 'cleanup']);
      }
      assert.equal(child.listenerCount('exit'), 0);
    } finally {
      scheduler.dispose();
    }
  }
});

test('07-2 P06: late results cannot serve cleanup or start a concurrent probe', async () => {
  let release;
  let starts = 0;
  const accepted = [];
  const scheduler = createProcessProbeScheduler({
    probe: () => {
      starts++;
      return new Promise((resolve) => {
        release = resolve;
      });
    },
    onResult(result) {
      if (result.status === 'success') accepted.push(result);
    },
  });
  const first = scheduler.request();
  const queued = scheduler.request();
  const cleanup = scheduler.request({ priority: 'cleanup', timeoutMs: 30 });
  assert.equal((await queued).status, 'canceled');
  assert.equal((await scheduler.request()).status, 'canceled');
  const result = await cleanup;
  assert.equal(result.status, 'timeout');
  assert.equal(result.exit_confirmed, false);
  assert.notEqual((await first).status, 'success');
  assert.equal(starts, 1);
  assert.equal(scheduler.inFlight, true);
  release({ status: 'success', rows: [{ pid: 42 }] });
  await pause(0);
  assert.equal(scheduler.inFlight, false);
  assert.deepEqual(accepted, []);
  scheduler.dispose();
});

test('07-2 P06: failed, canceled and read-only snapshots cannot authorize cleanup', async () => {
  const root = { pid: 90001, parent: 2, born: '2026-12-01T00:00:00Z' };
  const signals = [];
  const originalKill = process.kill;
  process.kill = (pid, signal) => signals.push([pid, signal]);
  try {
    for (const sample of [
      { status: 'success', purpose: 'identity_batch' },
      { status: 'timeout' },
      { status: 'canceled' },
      { status: 'failure' },
    ]) {
      await stopExecution(root, [], async () => ({ ...sample, rows: [root] }), 0);
    }
    assert.deepEqual(signals, []);
    let reads = 0;
    await stopExecution(
      root,
      [],
      async () => {
        reads++;
        return reads === 1 ? [root] : [{ ...root, born: '2026-12-02T00:00:00Z' }];
      },
      0
    );
    assert.deepEqual(
      signals.filter(([, signal]) => signal !== 0),
      [[root.pid, 'SIGTERM']]
    );
    assert.equal(reads, 2);
  } finally {
    process.kill = originalKill;
  }
});

test('signalGroup: win32 calls taskkill /PID /F (no /T) + fallback; POSIX signals -pid', () => {
  const calls = [];
  signalGroup(
    4321,
    'SIGTERM',
    (cmd, args, opts) => {
      calls.push({ cmd, args, opts });
      return { status: 0 };
    },
    'win32'
  );
  assert.equal(calls.length, 1);
  assert.equal(calls[0].cmd, 'taskkill');
  assert.deepEqual(calls[0].args, ['/PID', '4321', '/F']);
  assert.equal(calls[0].opts.windowsHide, true);
  assert.equal(calls[0].opts.stdio, 'ignore');
  assert.equal(calls[0].opts.cwd, os.tmpdir());

  const origKill = process.kill;
  let fallbackPid = null;
  process.kill = (pid) => {
    fallbackPid = pid;
  };
  try {
    signalGroup(4321, 'SIGTERM', () => ({ status: 1 }), 'win32');
    assert.equal(fallbackPid, 4321);
  } finally {
    process.kill = origKill;
  }

  let posixTarget = null;
  let posixSignal = null;
  process.kill = (pid, sig) => {
    posixTarget = pid;
    posixSignal = sig;
  };
  try {
    signalGroup(4321, 'SIGTERM', spawnSync, 'darwin');
    assert.equal(posixTarget, -4321);
    assert.equal(posixSignal, 'SIGTERM');
  } finally {
    process.kill = origKill;
  }
});

test('parseBorn & bornAfterParent: orders ISO-8601, WMIC, and legacy stamps on 100ns scale', () => {
  const utc = parseBorn('2026-09-13T11:33:32.5460000+00:00');
  assert.equal(utc, 17892992125460000n);
  assert.equal(parseBorn('2026-09-13T19:33:32.5460000+08:00'), utc);
  assert.equal(parseBorn('2026-09-13T11:33:32.5460000Z'), utc);
  assert.equal(parseBorn('2026-09-13T11:33:32.5460001+00:00'), utc + 1n);
  assert.equal(parseBorn('20260913113332.546000+000'), utc);
  assert.equal(parseBorn('20260913193332.546000+480'), utc);
  assert.equal(
    parseBorn('9/13/2026 11:33:32 AM'),
    BigInt(Date.parse('9/13/2026 11:33:32 AM')) * 10_000n
  );
  assert.equal(parseBorn('unknown'), null);
  assert.equal(parseBorn(''), null);
  assert.equal(parseBorn(undefined), null);

  assert.equal(
    bornAfterParent({ born: 'unknown' }, { born: '2026-09-13T11:33:32.5460000+00:00' }),
    true
  );
  assert.equal(
    bornAfterParent({ born: '2026-09-13T11:33:32.5460000+00:00' }, { born: 'unknown' }),
    true
  );
  assert.equal(
    bornAfterParent(
      { born: '2026-09-13T11:33:33.9999999+00:00' },
      { born: '2026-09-13T11:33:34.0000000+00:00' }
    ),
    false
  );
});

test('tree: prunes an orphan born before its reused parent PID while keeping real children', () => {
  const root = { pid: 100, parent: 1, group: 100, born: '2026-09-13T11:33:34.0000000+00:00' };
  const orphan = { pid: 200, parent: 100, group: 200, born: '2026-09-13T11:33:33.9999999+00:00' };
  const orphanChild = {
    pid: 500,
    parent: 200,
    group: 500,
    born: '2026-09-13T11:33:36.0000000+00:00',
  };
  const child = { pid: 300, parent: 100, group: 300, born: '2026-09-13T11:33:34.0000000+00:00' };
  const grandChild = {
    pid: 400,
    parent: 300,
    group: 400,
    born: '2026-09-13T11:33:35.0000000+00:00',
  };
  const rows = [root, orphan, orphanChild, child, grandChild];

  assert.deepEqual(
    tree(100, rows).map((r) => r.pid),
    [300, 400]
  );
  assert.deepEqual(
    tree(
      100,
      rows.map((r) => ({ ...r, born: 'unknown' }))
    ).map((r) => r.pid),
    [200, 500, 300, 400]
  );
  assert.deepEqual(tree(999, [root, child]), []);
});

test(
  'stopExecution: real orphan behind a reused ParentProcessId survives root cleanup',
  { timeout: 60000 },
  async (t) => {
    const killSafe = (pid) => {
      if (!pid) return;
      try {
        process.kill(pid, 'SIGKILL');
      } catch {}
    };

    const orphan = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    orphan.unref();
    t.after(() => killSafe(orphan.pid));

    const orphanIdentity = await waitForIdentity(orphan.pid);
    assert.ok(orphanIdentity, 'orphan must be visible in the process table');

    // POSIX ps reports birth at second granularity; make the root strictly younger.
    await pause(1100);
    const rootScript =
      "require('child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], " +
      "{ stdio: 'ignore', windowsHide: true }); setInterval(() => {}, 1000);";
    const root = spawn(process.execPath, ['-e', rootScript], {
      stdio: 'ignore',
      windowsHide: true,
    });
    t.after(() => killSafe(root.pid));

    const { rootIdentity, child } = await waitForRootAndChild(root.pid);
    t.after(() => killSafe(child?.pid));
    assert.ok(rootIdentity && child, 'root and its real child must be visible in process table');
    assert.ok(bornAfterParent(child, rootIdentity), 'real child must be born after its parent');

    const staleLink = (rows) =>
      rows?.map((row) => (row.pid === orphan.pid ? { ...row, parent: root.pid } : row)) ?? null;
    const members = tree(root.pid, staleLink(processTable())).map((row) => row.pid);
    assert.ok(members.includes(child.pid), `real child ${child.pid} must be a descendant`);
    assert.ok(!members.includes(orphan.pid), `orphan ${orphan.pid} must not be a descendant`);

    await stopExecution(rootIdentity, [], () => staleLink(processTable()));
    for (let i = 0; i < 50 && (alive(root.pid) || alive(child.pid)); i++) await pause(100);
    assert.equal(alive(root.pid), false, 'root must be stopped');
    assert.equal(alive(child.pid), false, 'real child must be stopped');
    assert.equal(alive(orphan.pid), true, 'unrelated orphan must survive');
  }
);

test('M03-M04: missing evidence and send-time identity recheck', async () => {
  const { createWorkerProbe, sameBorn } = await import('../../src/process-tree.mjs');
  const { terminateVerifiedWorker } = await import('../../src/commands/cancel-tree.mjs');
  const pid = 12345,
    born = '2026-09-13T11:33:32.546Z';
  const job = { pid, worker_started_at: born, worker_identity: { pid, born } };
  const signals = [];
  const opts = {
    platform: 'linux',
    kill: (n, sig) => {
      if (sig !== 0) signals.push([n, sig]);
    },
  };
  for (const stamp of [
    'unknown',
    null,
    '',
    'bad',
    '2026-02-30T00:00:00Z',
    '2026-09-13T11:33:32.546',
  ])
    assert.equal(sameBorn(stamp, stamp), false);
  for (const stamp of ['20260913193332.546000+480', '2026-09-13T19:33:32.5460000+08:00'])
    assert.equal(sameBorn(born, stamp), true);
  for (const extra of [
    { table: () => null },
    {
      table: () => {
        throw Error();
      },
    },
    { table: () => [{ pid, born: 'unknown' }] },
    { table: () => [{ pid, born: '2026-09-13T11:33:32.5460001Z' }] },
    {
      kill: () => {
        throw Object.assign(Error(), { code: 'EPERM' });
      },
    },
  ]) {
    const probe = createWorkerProbe({ ...opts, ...extra });
    assert.equal(probe(job).state, 'unknown');
    terminateVerifiedWorker(job, { ...opts, ...extra });
  }
  let current = born;
  const probeOpts = { ...opts, table: () => [{ pid, born: current }] };
  assert.equal(createWorkerProbe(probeOpts)(job).state, 'matched');
  current = '2026-09-13T11:33:42Z';
  assert.equal(createWorkerProbe(probeOpts)({ ...job, worker_identity: null }).state, 'reused');
  terminateVerifiedWorker(job, probeOpts);
  assert.deepEqual(signals, []);
  current = born;
  terminateVerifiedWorker(job, { ...probeOpts, platform: 'win32' });
  assert.deepEqual(signals, []);
  terminateVerifiedWorker(job, probeOpts);
  assert.deepEqual(signals, [[pid, 'SIGTERM']]);
});

test('07-6: 500 PID reuse checks share one identity table', () => {
  const job = {
    pid: 90420,
    worker_identity: { pid: 90420, born: '2026-12-01T00:00:00Z' },
  };
  let tableReads = 0;
  const probe = createWorkerProbe({
    kill: () => {},
    table: () => {
      tableReads++;
      return [{ pid: 90420, born: '2026-12-01T00:00:01Z' }];
    },
  });
  for (let i = 0; i < 500; i++) assert.equal(probe(job).state, 'reused');
  assert.equal(tableReads, 1);
});

test('M04/M05: never adopt a subtree through unknown parentage or a reused root', async () => {
  const { verifiedDescendants } = await import('../../src/process-tree.mjs');
  const born = '2026-12-01T00:00:00Z';
  const root = { pid: 42, born };
  const child = { pid: 43, parent: 42, born: 'unknown' };
  const rows = [root, child, { pid: 44, parent: 43, born }];
  assert.deepEqual(verifiedDescendants(root, rows), []);
  child.born = born;
  assert.deepEqual(
    verifiedDescendants(root, rows).map((r) => r.pid),
    [43, 44]
  );
  assert.deepEqual(verifiedDescendants({ ...root, born: '2026-11-01T00:00:00Z' }, rows), []);
});

test('07-1 baseline: a saved leaf remains reclaimable after root and middle exit', async () => {
  const { stopExecution, tree, verifiedDescendants } = await import('../../src/process-tree.mjs');
  const root = { pid: 90101, parent: 1, born: '2026-12-01T00:00:00Z' };
  const middle = { pid: 90102, parent: root.pid, born: '2026-12-01T00:00:01Z' };
  const leaf = { pid: 90103, parent: middle.pid, born: '2026-12-01T00:00:02Z' };
  const fullSnapshot = [root, middle, leaf];
  const afterRootAndMiddleExit = [leaf];

  assert.deepEqual(
    verifiedDescendants(root, fullSnapshot).map((row) => row.pid),
    [middle.pid, leaf.pid],
    'the baseline snapshot must capture both descendants before the parents exit'
  );
  assert.deepEqual(
    tree(root.pid, afterRootAndMiddleExit),
    [],
    'a fresh table cannot reconstruct a chain after both parent rows disappear'
  );

  const signals = [];
  const originalKill = process.kill;
  process.kill = (pid, signal) => {
    if (signal === 0) {
      throw Object.assign(new Error('synthetic process table'), { code: 'ESRCH' });
    }
    signals.push([pid, signal]);
  };
  try {
    await stopExecution(root, [], () => afterRootAndMiddleExit, 0);
    assert.deepEqual(
      signals,
      [],
      'without a saved identity the candidate cannot infer an unseen leaf from a partial table'
    );

    let reads = 0;
    await stopExecution(root, [leaf], () => (reads++ === 0 ? afterRootAndMiddleExit : []), 0);
  } finally {
    process.kill = originalKill;
  }
  assert.deepEqual(
    signals,
    [[leaf.pid, 'SIGTERM']],
    'a previously verified leaf receives the cleanup signal even after its parents exit'
  );
});

test('07-3: only a live child born inside the launch window can establish ownership', async () => {
  const startedAt = Date.parse('2026-12-01T00:00:00.000Z');
  const child = { pid: 90131, exitCode: null, signalCode: null };
  const root = { pid: child.pid, parent: process.pid, born: new Date(startedAt).toISOString() };
  const tree = createExecutionTree({ child, startedAt, spawnedAt: startedAt + 20 });
  for (const row of [
    { ...root, parent: 1 },
    { ...root, born: 'unknown' },
    { ...root, born: '2026-12-01T00:00:00' },
    { ...root, born: '2026-12-01T00:00:02Z' },
    { ...root, born: '2026-11-30T23:59:58Z' },
  ]) {
    tree.sample([row]);
    assert.equal(tree.getRoot(), null);
  }
  const leaf = { pid: 90132, parent: child.pid, born: '2026-12-01T00:00:01Z' };
  tree.sample([root, leaf]);
  assert.deepEqual(tree.getRoot(), root);
  tree.sample([root]);
  assert.deepEqual(tree.getKnown(), [leaf]);
  const replacement = { ...leaf, born: '2026-12-01T00:00:02Z' };
  const newChild = { pid: 90133, parent: leaf.pid, born: '2026-12-01T00:00:03Z' };
  tree.sample([root, replacement, newChild]);
  tree.sample([root, replacement, newChild]);
  assert.deepEqual(tree.getKnown(), []);
  child.exitCode = 0;
  const late = createExecutionTree({ child, startedAt, spawnedAt: startedAt + 20 });
  late.sample([root, leaf]);
  assert.equal(late.getRoot(), null);
  assert.deepEqual(late.getKnown(), []);
});

test('07-3: retry missing rows and exclude reused subtrees before escalation', async (t) => {
  const root = { pid: 90101, parent: 1, born: '2026-12-01T00:00:00Z' };
  const leaf = { pid: 90103, parent: 90102, born: '2026-12-01T00:00:02Z' };
  const replacement = { ...leaf, born: '2026-12-01T00:00:03Z' };
  const extra = { pid: 90104, parent: leaf.pid, born: '2026-12-01T00:00:04Z' };
  const signals = [];
  t.mock.method(process, 'kill', (pid, signal) => {
    if (signal) signals.push([pid, signal]);
    else if (pid === root.pid) throw Object.assign(new Error('gone'), { code: 'ESRCH' });
    return true;
  });
  const deadlines = [];
  const table = async ({ deadlineAt }) => {
    deadlines.push(deadlineAt);
    if (deadlines.length === 1) return [];
    if (deadlines.length === 2) return [leaf, { ...extra, born: 'unknown' }];
    return [replacement, extra];
  };
  await stopExecution(root, [leaf], table, 5);
  assert.deepEqual(signals, [[leaf.pid, 'SIGTERM']]);
  assert.equal(new Set(deadlines).size, 1);
  assert.ok(deadlines.length >= 3);
});

test('07-3: an unreadable recheck never authorizes escalation or confirms cleanup', async (t) => {
  const root = { pid: 90121, parent: 1, born: '2026-12-01T00:00:00Z' };
  const signals = [];
  t.mock.method(process, 'kill', (pid, signal) => {
    if (signal) signals.push([pid, signal]);
    return true;
  });
  let reads = 0;
  const table = () => (++reads === 1 ? [root] : { status: 'failure', rows: [root] });
  assert.equal(await stopExecution(root, [], table, 0), false);
  assert.deepEqual(signals, [[root.pid, 'SIGTERM']]);
});

test('07-1 baseline: real root-first exit reclaims a saved leaf', { timeout: 90000 }, async (t) => {
  const { stopExecution, verifiedDescendants } = await import('../../src/process-tree.mjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'braid-baseline-chain-'));
  const marker = path.join(dir, 'chain');
  const middleStop = path.join(dir, 'middle.stop');
  const rootStop = path.join(dir, 'root.stop');
  const leafFile = path.join(dir, 'leaf.mjs');
  const middleFile = path.join(dir, 'middle.mjs');
  const rootFile = path.join(dir, 'root.mjs');
  const killSafe = (pid) => {
    if (!pid) return;
    try {
      process.kill(pid, 'SIGKILL');
    } catch {}
  };
  const waitFor = async (predicate, timeoutMs = 15000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (predicate()) return true;
      await pause(100);
    }
    return predicate();
  };

  fs.writeFileSync(leafFile, 'setInterval(() => {}, 1000);\n');
  fs.writeFileSync(
    middleFile,
    [
      "import fs from 'node:fs';",
      "import { spawn } from 'node:child_process';",
      'const [markerFile, leafScript, stopFile] = process.argv.slice(2);',
      'const leaf = spawn(',
      "  process.execPath, [leafScript], { detached: true, stdio: 'ignore',",
      '  windowsHide: true });',
      'fs.writeFileSync(markerFile, JSON.stringify({ pid: process.pid, leaf: leaf.pid }));',
      'const timer = setInterval(() => {',
      '  if (fs.existsSync(stopFile)) { clearInterval(timer); process.exit(0); }',
      '}, 20);',
    ].join('\n')
  );
  fs.writeFileSync(
    rootFile,
    [
      "import fs from 'node:fs';",
      "import { spawn } from 'node:child_process';",
      'const [markerFile, middleScript, middleMarker,',
      '  leafScript, middleStopFile, rootStopFile] = process.argv.slice(2);',
      'const middle = spawn(',
      '  process.execPath, [middleScript, middleMarker, leafScript, middleStopFile], {',
      "  stdio: 'ignore', windowsHide: true });",
      'fs.writeFileSync(markerFile, JSON.stringify({ pid: process.pid, middle: middle.pid }));',
      'const timer = setInterval(() => {',
      '  if (fs.existsSync(rootStopFile)) { clearInterval(timer); process.exit(0); }',
      '}, 20);',
    ].join('\n')
  );

  let root;
  let middlePid;
  let leafPid;
  t.after(() => {
    killSafe(leafPid);
    killSafe(middlePid);
    killSafe(root?.pid);
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  root = spawn(
    process.execPath,
    [rootFile, `${marker}.root`, middleFile, `${marker}.middle`, leafFile, middleStop, rootStop],
    { stdio: 'ignore', windowsHide: true }
  );
  assert.ok(
    await waitFor(() => fs.existsSync(`${marker}.root`) && fs.existsSync(`${marker}.middle`)),
    'root and middle must publish their PIDs'
  );
  const rootRecord = JSON.parse(fs.readFileSync(`${marker}.root`, 'utf8'));
  const middleRecord = JSON.parse(fs.readFileSync(`${marker}.middle`, 'utf8'));
  middlePid = middleRecord.pid;
  leafPid = middleRecord.leaf;
  assert.equal(rootRecord.pid, root.pid);
  assert.equal(rootRecord.middle, middlePid);

  let rootIdentity;
  let known;
  assert.ok(
    await waitFor(() => {
      const rows = processTable();
      rootIdentity = rows?.find((row) => row.pid === root.pid) || null;
      known = rootIdentity ? verifiedDescendants(rootIdentity, rows) : [];
      return known.some((row) => row.pid === middlePid) && known.some((row) => row.pid === leafPid);
    }, 30000),
    'the initial snapshot must contain root, middle, and leaf'
  );
  assert.ok(rootIdentity && known?.length >= 2);

  fs.writeFileSync(middleStop, 'stop\n');
  assert.equal(await waitFor(() => !alive(middlePid)), true, 'middle must exit first');
  assert.equal(alive(leafPid), true, 'leaf must remain after middle exits');
  fs.writeFileSync(rootStop, 'stop\n');
  assert.equal(await waitFor(() => !alive(root.pid)), true, 'root must exit after middle');
  assert.equal(alive(leafPid), true, 'leaf must remain after root exits');

  await stopExecution(rootIdentity, known, processTable, 1000);
  assert.equal(await waitFor(() => !alive(leafPid)), true, 'saved leaf must be reclaimed');
});

function formatPsLstart(ms) {
  const d = new Date(ms);
  const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const months = [
    'Jan',
    'Feb',
    'Mar',
    'Apr',
    'May',
    'Jun',
    'Jul',
    'Aug',
    'Sep',
    'Oct',
    'Nov',
    'Dec',
  ];
  const pad2 = (n) => String(n).padStart(2, '0');
  const dayNum = String(d.getUTCDate()).padStart(2, ' ');
  return (
    `${days[d.getUTCDay()]} ${months[d.getUTCMonth()]} ${dayNum} ` +
    `${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}:${pad2(d.getUTCSeconds())} ` +
    `${d.getUTCFullYear()}`
  );
}

test('createExecutionTree calibrates POSIX ps lstart truncation and VM btime skew', () => {
  const selfStartedAt = Date.now() - Math.round(process.uptime() * 1000);
  const startedAt = selfStartedAt + 10_000;
  const spawnedAt = startedAt + 20;
  const makeChild = (pid) => ({ pid, exitCode: null, signalCode: null });

  // 无 selfRow 的合成快照容忍 2s 截断。
  const noSelfChild = makeChild(90201);
  const noSelfTree = createExecutionTree({ child: noSelfChild, startedAt, spawnedAt });
  noSelfTree.sample([
    { pid: noSelfChild.pid, parent: process.pid, born: formatPsLstart(startedAt - 2000) },
  ]);
  assert.equal(noSelfTree.getRoot()?.pid, noSelfChild.pid);

  // 含 selfRow 时，-2s 截断和 -30s VM btime 偏移均经父进程行校准通过。
  for (const [pid, skew] of [
    [90202, 0],
    [90203, -30_000],
  ]) {
    const child = makeChild(pid);
    const execTree = createExecutionTree({ child, startedAt, spawnedAt });
    const selfRow = { pid: process.pid, parent: 1, born: formatPsLstart(selfStartedAt + skew) };
    const childRow = {
      pid: child.pid,
      parent: process.pid,
      born: formatPsLstart(startedAt + skew - 2000),
    };
    execTree.sample([selfRow, childRow]);
    assert.equal(execTree.getRoot()?.pid, child.pid, `skew=${skew}`);
  }

  // 早于父进程自身启动时间的子进程行必须被拒绝（即便在校准窗口内）。
  const preParentStart = selfStartedAt + 500;
  const preChild = makeChild(90204);
  const preTree = createExecutionTree({
    child: preChild,
    startedAt: preParentStart,
    spawnedAt: preParentStart + 20,
  });
  preTree.sample([
    { pid: process.pid, parent: 1, born: formatPsLstart(selfStartedAt - 30_000) },
    { pid: preChild.pid, parent: process.pid, born: formatPsLstart(selfStartedAt - 31_000) },
  ]);
  assert.equal(preTree.getRoot(), null);

  // 超出校准窗口 >3s 的子进程行仍被拒绝。
  for (const delta of [-5000, 5000]) {
    const outChild = makeChild(90205);
    const outTree = createExecutionTree({ child: outChild, startedAt, spawnedAt });
    outTree.sample([
      { pid: process.pid, parent: 1, born: formatPsLstart(selfStartedAt - 30_000) },
      { pid: outChild.pid, parent: process.pid, born: formatPsLstart(startedAt - 30_000 + delta) },
    ]);
    assert.equal(outTree.getRoot(), null, `delta=${delta}`);
  }
});

test('createExecutionTree filters pre-launch dead-PPID orphans fail-closed', async () => {
  const startedAt = Date.now() - 500;
  const spawnedAt = startedAt + 20;
  const rootPid = 90301;
  const child = { pid: rootPid, exitCode: 0, signalCode: null };
  const staleOrphan = {
    pid: 90302,
    parent: rootPid,
    born: new Date(startedAt - 8_000).toISOString(),
  };

  const clean = await createExecutionTree({ child, startedAt, spawnedAt }).stop(
    () => ({ status: 'success', purpose: 'cleanup', rows: [staleOrphan] }),
    Date.now() + 2_000
  );
  assert.deepEqual(clean, { confirmed: true });

  const posixStale = await createExecutionTree({ child, startedAt, spawnedAt }).stop(
    () => ({
      status: 'success',
      purpose: 'cleanup',
      rows: [{ pid: 90305, parent: rootPid, born: formatPsLstart(startedAt - 10_000) }],
    }),
    Date.now() + 2_000
  );
  assert.deepEqual(posixStale, { confirmed: true });

  for (const [label, rows] of [
    ['unknown born', [{ pid: 90303, parent: rootPid, born: 'unknown' }]],
    ['duplicate pid', [staleOrphan, staleOrphan]],
    [
      'in-window child',
      [{ pid: 90304, parent: rootPid, born: new Date(startedAt + 100).toISOString() }],
    ],
  ]) {
    const res = await createExecutionTree({ child, startedAt, spawnedAt }).stop(
      () => ({ status: 'success', purpose: 'cleanup', rows }),
      Date.now() + 2_000
    );
    assert.deepEqual(res, { confirmed: false, reason: 'descendant_identity_unknown' }, label);
  }
});

test('createExecutionTree filters post-exit rootPid reuse when root is null', async () => {
  const startedAt = Date.now() - 5_000;
  const spawnedAt = startedAt + 20;

  // 1. Child born strictly after child exit event (`exitedAt`) is excluded.
  const emittedChild = new EventEmitter();
  emittedChild.pid = 90311;
  emittedChild.exitCode = null;
  emittedChild.signalCode = null;
  const afterExitTree = createExecutionTree({ child: emittedChild, startedAt, spawnedAt });
  emittedChild.exitCode = 0;
  emittedChild.emit('exit', 0, null);
  const postExitChild = {
    pid: 90312,
    parent: emittedChild.pid,
    born: new Date(Date.now() + 500).toISOString(),
  };
  assert.deepEqual(
    await afterExitTree.stop(
      () => ({ status: 'success', purpose: 'cleanup', rows: [postExitChild] }),
      Date.now() + 2_000
    ),
    { confirmed: true }
  );

  // 2. Child of a recycled rootPid row (`born >= rootRowBorn > spawnedAt + 16`) is excluded,
  //    while an earlier lingering child (`born < rootRowBorn`) still fails closed.
  const exitedChild = { pid: 90313, exitCode: 0, signalCode: null };
  const recycledRoot = {
    pid: exitedChild.pid,
    parent: 4,
    born: new Date(spawnedAt + 1_000).toISOString(),
  };
  const recycledDescendant = {
    pid: 90314,
    parent: exitedChild.pid,
    born: new Date(spawnedAt + 1_050).toISOString(),
  };
  assert.deepEqual(
    await createExecutionTree({ child: exitedChild, startedAt, spawnedAt }).stop(
      () => ({ status: 'success', purpose: 'cleanup', rows: [recycledRoot, recycledDescendant] }),
      Date.now() + 2_000
    ),
    { confirmed: true }
  );

  const lingeringDescendant = {
    pid: 90315,
    parent: exitedChild.pid,
    born: new Date(spawnedAt + 100).toISOString(),
  };
  assert.deepEqual(
    await createExecutionTree({ child: exitedChild, startedAt, spawnedAt }).stop(
      () => ({ status: 'success', purpose: 'cleanup', rows: [recycledRoot, lingeringDescendant] }),
      Date.now() + 2_000
    ),
    { confirmed: false, reason: 'descendant_identity_unknown' }
  );
});

test('createExecutionTree cleanup retries pass-0 glitches and confirms on pass 1', async (t) => {
  const startedAt = Date.now() - 200;
  const spawnedAt = startedAt + 10;
  const rootPid = 90321;
  const conhostPid = 90322;
  const child = { pid: rootPid, exitCode: 0, signalCode: null };
  const fillerRow = { pid: 4, parent: 0, born: '2026-01-01T00:00:00Z' };

  let conhostAlive = true;
  t.mock.method(process, 'kill', (pid, signal) => {
    assert.equal(signal, 0);
    if (pid === conhostPid && !conhostAlive) {
      throw Object.assign(new Error('gone'), { code: 'ESRCH' });
    }
    return true;
  });

  let reads = 0;
  const conhostRes = await createExecutionTree({ child, startedAt, spawnedAt }).stop(() => {
    if (++reads === 1) {
      return {
        status: 'success',
        purpose: 'cleanup',
        rows: [{ pid: conhostPid, parent: rootPid, born: new Date(startedAt + 50).toISOString() }],
      };
    }
    conhostAlive = false;
    return { status: 'success', purpose: 'cleanup', rows: [fillerRow] };
  }, Date.now() + 2_000);
  assert.equal(reads, 2);
  assert.deepEqual(conhostRes, { confirmed: true });

  let partialReads = 0;
  const partialRes = await createExecutionTree({ child, startedAt, spawnedAt }).stop(
    () =>
      ++partialReads === 1
        ? { status: 'partial', reason: 'stderr_output', purpose: 'cleanup', rows: [fillerRow] }
        : { status: 'success', purpose: 'cleanup', rows: [fillerRow] },
    Date.now() + 2_000
  );
  assert.equal(partialReads, 2);
  assert.deepEqual(partialRes, { confirmed: true });
});
