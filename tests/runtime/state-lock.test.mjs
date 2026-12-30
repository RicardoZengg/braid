import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { requestSafeJobCancellation } from '../../src/commands/lifecycle.mjs';
import { cliCommandPrefix } from '../../src/installer-templates.mjs';
import { writeSettledJobResponse } from '../../src/job-diagnostics.mjs';
import {
  finishJob,
  liveJobStatus,
  loadState,
  updateState,
  workspaceStateDir,
} from '../../src/job-store.mjs';
import { createAsyncExitProbe } from '../../src/process-tree.mjs';
import {
  fileExistsRetry,
  readTextRetry,
  replaceFile,
  withStateLock,
} from '../../src/state-lock.mjs';
import { buildSpawnCommand } from '../../src/targets.mjs';
import { withTempWorkspace } from '../helpers/sidebar.mjs';
import { rmTree, writeNpmCmdShim } from '../helpers/windows.mjs';

test('buildSpawnCommand unwraps npm .cmd shims on all platforms and quotes native .cmd', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'braid-shim-unit-'));
  try {
    const scriptsDir = path.join(root, 'scripts');
    fs.mkdirSync(scriptsDir, { recursive: true });
    const targetScript = path.join(scriptsDir, 'echo-argv.mjs');
    fs.writeFileSync(
      targetScript,
      'process.stdout.write(JSON.stringify(process.argv.slice(2)));\n',
      'utf8'
    );
    const npmShim = writeNpmCmdShim(root, 'tool', 'scripts\\echo-argv.mjs');

    const unwrapped = buildSpawnCommand(
      npmShim,
      ['--flag', 'hello & %OS%\nline2'],
      process.platform,
      { PATH: path.dirname(process.execPath), PATHEXT: '.COM;.EXE;.BAT;.CMD' },
      root
    );
    assert.equal(unwrapped.cmd, process.execPath);
    assert.equal(unwrapped.args[0], targetScript);
    assert.deepEqual(unwrapped.args.slice(1), ['--flag', 'hello & %OS%\nline2']);
    assert.equal(unwrapped.windowsVerbatimArguments, false);

    // Executing unwrapped command works cross-platform without cmd.exe.
    const execRes = spawnSync(unwrapped.cmd, unwrapped.args, {
      encoding: 'utf8',
      windowsHide: true,
    });
    assert.equal(execRes.status, 0, execRes.stderr);
    assert.deepEqual(JSON.parse(execRes.stdout), ['--flag', 'hello & %OS%\nline2']);

    // Non-Node batch wrapper falls back to cmd.exe with verbatim arguments on win32.
    const nativeBat = path.join(root, 'native tool.cmd');
    fs.writeFileSync(nativeBat, '@echo off\r\necho native %*\r\n', 'utf8');
    const wrapped = buildSpawnCommand(nativeBat, ['--check', 'a & %OS% "q"'], 'win32');
    assert.match(wrapped.cmd, /cmd(?:\.exe)?$/i);
    assert.equal(wrapped.windowsVerbatimArguments, true);
    assert.deepEqual(wrapped.args.slice(0, 3), ['/d', '/s', '/c']);
    assert.ok(wrapped.args[3].includes('--check'));
    assert.ok(wrapped.args[3].includes('"^%"OS"^%"'));

    // Skill CLI path interpolation normalizes Windows backslashes to forward slashes.
    assert.equal(
      cliCommandPrefix('C:\\Users\\dev\\braid\\bin\\braid.mjs'),
      'node "C:/Users/dev/braid/bin/braid.mjs"'
    );
  } finally {
    rmTree(root);
  }
});

test(
  'buildSpawnCommand unwraps POSIX env-node shebangs for minimal-PATH execution',
  { skip: process.platform === 'win32' },
  (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'braid-shebang-unit-'));
    t.after(() => rmTree(root));

    const shebang = '#!/usr/bin/env node';
    const envNodeFile = path.join(root, 'tool-direct');
    const splitEnvNode = path.join(root, 'tool-split');
    const shortShebang = path.join(root, 'tool-no-newline');
    const realEntry = path.join(root, 'tool.mjs');
    const symlinkEntry = path.join(root, 'tool');
    const nonExecutable = path.join(root, 'tool-non-executable');
    const bashScript = path.join(root, 'wrapper');
    const flaggedNode = path.join(root, 'flagged');
    const truncatedNode = path.join(root, 'truncated');
    const fakeElf = path.join(root, 'native-bin');
    const fakeNodeDir = path.join(root, 'fake-bin');
    const fakeNode = path.join(fakeNodeDir, 'node');
    const script = `${shebang}\nprocess.stdout.write(JSON.stringify(process.argv.slice(2)));\n`;

    for (const [file, content] of [
      [envNodeFile, script],
      [splitEnvNode, '#!/usr/bin/env -S node\n'],
      [shortShebang, shebang],
      [realEntry, script],
      [bashScript, '#!/bin/bash\necho ok\n'],
      [flaggedNode, '#!/usr/bin/env -S node --no-warnings\n'],
      [truncatedNode, `${shebang.padEnd(256)}--no-warnings\n`],
      [fakeElf, Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01])],
    ]) {
      fs.writeFileSync(file, content, { mode: 0o755 });
    }
    fs.writeFileSync(nonExecutable, script, { mode: 0o644 });
    fs.symlinkSync(path.basename(realEntry), symlinkEntry);
    fs.mkdirSync(fakeNodeDir);
    fs.writeFileSync(fakeNode, '#!/bin/sh\nexit 0\n', { mode: 0o644 });

    const emptyEnv = { PATH: '' };
    const fakeNodeEnv = { PATH: fakeNodeDir };
    const args = ['exec', '--help'];
    const build = (binary, env = emptyEnv) =>
      buildSpawnCommand(binary, args, process.platform, env);
    for (const binary of [envNodeFile, splitEnvNode, shortShebang, symlinkEntry]) {
      assert.deepEqual(build(binary), {
        cmd: process.execPath,
        args: [binary, ...args],
        windowsVerbatimArguments: false,
      });
    }

    const unwrapped = build(symlinkEntry);
    const execRes = spawnSync(unwrapped.cmd, unwrapped.args, {
      env: emptyEnv,
      encoding: 'utf8',
      windowsHide: true,
    });
    assert.equal(execRes.status, 0, execRes.stderr);
    assert.deepEqual(JSON.parse(execRes.stdout), args);

    assert.equal(build(envNodeFile, fakeNodeEnv).cmd, process.execPath);
    fs.chmodSync(fakeNode, 0o755);
    assert.deepEqual(build(envNodeFile, fakeNodeEnv), {
      cmd: envNodeFile,
      args,
      windowsVerbatimArguments: false,
    });

    for (const binary of [bashScript, flaggedNode, truncatedNode, fakeElf, 'codex']) {
      assert.equal(build(binary).cmd, binary);
    }
    assert.equal(buildSpawnCommand(envNodeFile, args, 'win32', emptyEnv).cmd, envNodeFile);

    const open = t.mock.method(fs, 'openSync');
    const relative = `./${path.relative(process.cwd(), envNodeFile)}`;
    for (const binary of [relative, nonExecutable, fakeNodeDir]) {
      assert.equal(build(binary).cmd, binary);
    }
    assert.equal(open.mock.callCount(), 0);
  }
);

test('replaceFile, readTextRetry, and withStateLock recover from transient EBUSY/EPERM', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'braid-retry-unit-'));
  const origRename = fs.renameSync;
  const origRead = fs.readFileSync;
  try {
    const targetFile = path.join(root, 'data.json');
    const tmpFile = path.join(root, 'data.json.tmp');
    fs.writeFileSync(tmpFile, '{"ok":true}\n', 'utf8');

    let renameFails = 2;
    fs.renameSync = (...args) => {
      if (renameFails-- > 0) {
        throw Object.assign(new Error('simulated transient EBUSY'), { code: 'EBUSY' });
      }
      return origRename(...args);
    };
    replaceFile(tmpFile, targetFile);
    assert.equal(renameFails, -1);

    let readFails = 2;
    fs.readFileSync = (...args) => {
      if (readFails-- > 0) {
        throw Object.assign(new Error('simulated transient EPERM'), { code: 'EPERM' });
      }
      return origRead(...args);
    };
    assert.equal(readTextRetry(targetFile), '{"ok":true}\n');
    assert.equal(readFails, -1);

    let lockFails = 2;
    fs.renameSync = (...args) => {
      if (lockFails-- > 0) {
        throw Object.assign(new Error('simulated lock EPERM'), { code: 'EPERM' });
      }
      return origRename(...args);
    };
    const lockDir = path.join(root, 'state.lock');
    const result = withStateLock(lockDir, () => 'acquired');
    assert.equal(result, 'acquired');
    assert.equal(fs.existsSync(lockDir), false);
  } finally {
    fs.renameSync = origRename;
    fs.readFileSync = origRead;
    rmTree(root);
  }
});

test('withStateLock retries transient rmdir EBUSY and reaps orphaned empty lock dirs', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'braid-empty-lock-'));
  const origRmdir = fs.rmdirSync;
  try {
    const lockDir = path.join(root, 'state.lock');
    let rmdirFails = 2;
    fs.rmdirSync = (target, ...rest) => {
      if (target === lockDir && rmdirFails-- > 0) {
        throw Object.assign(new Error('simulated rmdir EBUSY'), { code: 'EBUSY' });
      }
      return origRmdir(target, ...rest);
    };
    assert.equal(
      withStateLock(lockDir, () => 'released'),
      'released'
    );
    assert.equal(rmdirFails, -1);
    assert.equal(fs.existsSync(lockDir), false);

    // Simulate a prior release that unlinked owner-* then died/hit EBUSY before rmdirSync(lock).
    fs.rmdirSync = origRmdir;
    fs.mkdirSync(lockDir);
    const t0 = Date.now();
    assert.equal(
      withStateLock(lockDir, () => 'reaped-empty'),
      'reaped-empty'
    );
    assert.ok(Date.now() - t0 < 2000, 'empty lock dir must be reaped immediately');
    assert.equal(fs.existsSync(lockDir), false);
  } finally {
    fs.rmdirSync = origRmdir;
    rmTree(root);
  }
});

test('loadState/updateState fails on persistent EBUSY instead of wiping state.json', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'braid-state-ebusy-'));
  const home = path.join(root, 'home');
  const workspace = path.join(root, 'ws');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(workspace, { recursive: true });
  const prevHome = process.env.BRAID_HOME;
  const origRead = fs.readFileSync;
  process.env.BRAID_HOME = home;

  try {
    updateState((s) => {
      s.jobs.push({ id: 'keep-job-001', target: 'agy', status: 'done' });
    }, workspace);
    const stateFile = path.join(workspaceStateDir(workspace), 'state.json');

    fs.readFileSync = (file, ...rest) => {
      if (file === stateFile) {
        throw Object.assign(new Error('simulated persistent EBUSY'), { code: 'EBUSY' });
      }
      return origRead(file, ...rest);
    };

    let mutatorRan = false;
    assert.throws(
      () =>
        updateState((s) => {
          mutatorRan = true;
          s.jobs.push({ id: 'should-not-run', target: 'agy', status: 'done' });
        }, workspace),
      (err) => err?.code === 'EBUSY'
    );
    assert.equal(mutatorRan, false);

    fs.readFileSync = origRead;
    const preserved = loadState(workspace);
    assert.deepEqual(
      preserved.jobs.map((j) => j.id),
      ['keep-job-001']
    );
  } finally {
    fs.readFileSync = origRead;
    if (prevHome === undefined) delete process.env.BRAID_HOME;
    else process.env.BRAID_HOME = prevHome;
    rmTree(root);
  }
});

test('requestSafeJobCancellation checks processIdentity outside state.lock', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'braid-cancel-lock-'));
  const home = path.join(root, 'home');
  const workspace = path.join(root, 'ws');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(workspace, { recursive: true });
  const prevHome = process.env.BRAID_HOME;
  process.env.BRAID_HOME = home;

  try {
    const stateDir = workspaceStateDir(workspace);
    const lockDir = path.join(stateDir, 'state.lock');
    const specFile = path.join(stateDir, 'jobs', 'job-lock-1.spec.json');
    fs.writeFileSync(specFile, '{}\n', 'utf8');

    updateState((s) => {
      s.jobs.push({
        id: 'job-lock-1',
        target: 'agy',
        status: 'running',
        pid: process.pid,
        worker_identity: { pid: process.pid, born: '2026-01-01T00:00:00Z' },
        spec_file: specFile,
      });
    }, workspace);

    let sawLockOnMismatch = null;
    const mismatch = requestSafeJobCancellation('job-lock-1', workspace, {
      getProcessIdentity: (pid) => {
        sawLockOnMismatch = fs.existsSync(lockDir);
        return { pid, born: '2026-01-01T00:01:00Z' };
      },
    });
    assert.equal(sawLockOnMismatch, false, 'state.lock must NOT be held during processIdentity');
    assert.equal(mismatch.ok, true);
    assert.equal(mismatch.status, 'crashed');
    assert.equal(mismatch.check.state, 'reused');
    assert.equal(fs.existsSync(`${specFile}.cancel`), false);

    updateState((s) => {
      s.jobs[0].status = 'running';
    }, workspace);
    let sawLockOnMatch = null;
    const matched = requestSafeJobCancellation('job-lock-1', workspace, {
      getProcessIdentity: (pid) => {
        sawLockOnMatch = fs.existsSync(lockDir);
        return { pid, born: '2026-01-01T00:00:00Z' };
      },
    });
    assert.equal(sawLockOnMatch, false, 'state.lock must NOT be held during processIdentity');
    assert.equal(matched.ok, true);
    assert.equal(matched.changed, true);
    assert.equal(fs.existsSync(`${specFile}.cancel`), true);
  } finally {
    if (prevHome === undefined) delete process.env.BRAID_HOME;
    else process.env.BRAID_HOME = prevHome;
    rmTree(root);
  }
});

test('fileExistsRetry retries transient EBUSY/EPERM/EACCES and returns false on ENOENT', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'braid-exists-retry-'));
  const origStat = fs.statSync;
  try {
    const targetFile = path.join(root, 'result.md');
    fs.writeFileSync(targetFile, 'ok\n', 'utf8');

    const transientCodes = ['EBUSY', 'EPERM', 'EACCES'];
    let idx = 0;
    fs.statSync = (file, ...rest) => {
      if (file === targetFile && idx < transientCodes.length) {
        const code = transientCodes[idx++];
        throw Object.assign(new Error(`simulated transient ${code}`), { code });
      }
      return origStat(file, ...rest);
    };
    assert.equal(fileExistsRetry(targetFile), true);
    assert.equal(idx, 3);

    fs.statSync = origStat;
    assert.equal(fileExistsRetry(path.join(root, 'missing.md')), false);
    assert.equal(fileExistsRetry(path.join(targetFile, 'nested.md')), false);
    assert.equal(fileExistsRetry(null), false);
    assert.equal(fileExistsRetry(''), false);

    fs.statSync = (file, ...rest) => {
      if (file === targetFile) throw Object.assign(new Error('simulated EIO'), { code: 'EIO' });
      return origStat(file, ...rest);
    };
    assert.throws(
      () => fileExistsRetry(targetFile),
      (err) => err?.code === 'EIO'
    );
  } finally {
    fs.statSync = origStat;
    rmTree(root);
  }
});

test('writeSettledJobResponse delivers stored result under transient EBUSY/EACCES', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'braid-settled-retry-'));
  const origRead = fs.readFileSync;
  const origExists = fs.existsSync;
  const origWrite = process.stdout.write;
  try {
    const resultFile = path.join(root, 'job.result.md');
    const logFile = path.join(root, 'job.log');
    fs.writeFileSync(resultFile, 'DELIVERED_BODY\n', 'utf8');
    fs.writeFileSync(logFile, 'ok\n', 'utf8');

    const job = {
      id: 'agy-261201074437-84477a',
      target: 'agy',
      readonly: false,
      status: 'done',
      started_at: '2026-12-01T07:44:37.000Z',
      finished_at: '2026-12-01T07:44:39.000Z',
      pid: process.pid,
      result_file: resultFile,
      log_file: logFile,
    };

    const failCodes = ['EBUSY', 'EACCES'];
    let readAttempts = 0;
    let existsCalledOnResult = false;
    fs.existsSync = (file, ...rest) => {
      if (file === resultFile) {
        existsCalledOnResult = true;
        return false;
      }
      return origExists(file, ...rest);
    };
    fs.readFileSync = (file, ...rest) => {
      if (file === resultFile) {
        readAttempts += 1;
        if (readAttempts <= failCodes.length) {
          const code = failCodes[readAttempts - 1];
          throw Object.assign(new Error(`simulated transient ${code}`), { code });
        }
      }
      return origRead(file, ...rest);
    };

    let captured = '';
    process.stdout.write = (chunk) => {
      captured += String(chunk);
      return true;
    };
    const trailing = writeSettledJobResponse(job, 'done');
    process.stdout.write = origWrite;

    assert.equal(trailing, true);
    assert.equal(existsCalledOnResult, false, 'writeSettledJobResponse must not call existsSync');
    assert.equal(readAttempts, 3, 'result_file should be read once after transient retries');
    assert.match(captured, /# Job agy-261201074437-84477a \(target=agy, writable, status=done\)/);
    assert.match(captured, /DELIVERED_BODY/);
    assert.doesNotMatch(captured, /no stored result/);

    // Genuine ENOENT still falls back cleanly to missing-result diagnostics.
    fs.readFileSync = origRead;
    fs.existsSync = origExists;
    const missingJob = { ...job, result_file: path.join(root, 'missing.result.md') };
    captured = '';
    process.stdout.write = (chunk) => {
      captured += String(chunk);
      return true;
    };
    writeSettledJobResponse(missingJob, 'done');
    process.stdout.write = origWrite;

    assert.match(captured, /finished with status done and no stored result/);
    assert.match(captured, /"result_exists": false/);
  } finally {
    process.stdout.write = origWrite;
    fs.readFileSync = origRead;
    fs.existsSync = origExists;
    rmTree(root);
  }
});

test('finishJob publishes terminal status only after the result is readable', (t) =>
  withTempWorkspace(({ repo }) => {
    const resultFile = path.join(workspaceStateDir(repo), 'jobs', 'completed.result.md');
    const job = { id: 'completed', status: 'running', pid: process.pid, result_file: resultFile };
    updateState((state) => state.jobs.push(job), repo);
    const rename = fs.renameSync;
    let resultRenames = 0;
    t.mock.method(fs, 'renameSync', (from, to) => {
      if (to === resultFile) {
        assert.equal(liveJobStatus(job), 'running');
        if (++resultRenames === 1) {
          throw Object.assign(new Error('simulated transient EBUSY'), { code: 'EBUSY' });
        }
      }
      return rename(from, to);
    });
    finishJob(job.id, 'complete\n', { status: 'done' }, repo);
    assert.ok(resultRenames >= 2);
    assert.equal(liveJobStatus(job), 'done');
    assert.equal(fs.readFileSync(resultFile, 'utf8'), 'complete\n');
  }));

test('07-3: late registration and cleanup cannot overwrite a different launch', async () => {
  const { updateWorkerExecution } = await import('../../src/job-worker.mjs');
  await withTempWorkspace(({ repo }) => {
    const born = new Date().toISOString();
    const worker = {
      id: 'ordinary',
      pid: 41,
      started_at: born,
      status: 'running',
      worker_started_at: born,
    };
    const launch = { target_pid: 42, execution_started_at: born };
    const initial = {
      ...launch,
      target_identity: null,
      hard_deadline_at: null,
      tree_cleanup: { confirmed: false, reason: 'cleanup_pending' },
    };
    const identified = { ...launch, target_identity: { pid: 42, born } };
    const cleanup = { ...launch, tree_cleanup: { confirmed: true } };
    const save = (job) =>
      updateState((state) => {
        state.jobs = [job];
      }, repo);
    // A gated Windows target must not start after a cancellation won the registration lock.
    const gated = { ...initial, ...identified };
    save({ ...worker, cancel_requested_at: born });
    assert.equal(updateWorkerExecution({ ...worker }, gated, repo), false);
    assert.equal(loadState(repo).jobs[0].target_pid, undefined);
    save(worker);
    assert.equal(updateWorkerExecution({ ...worker }, gated, repo), true);
    assert.deepEqual(loadState(repo).jobs[0].target_identity, identified.target_identity);
    save(worker);
    assert.equal(updateWorkerExecution(worker, initial, repo), true);
    for (const change of [
      { pid: 43 },
      { worker_started_at: 'later' },
      { started_at: 'other' },
      { status: 'done' },
      { target_pid: 99 },
      { execution_started_at: 'new' },
      { target_identity: { pid: 42, born: 'other' } },
    ]) {
      const current = { ...worker, ...change };
      save(current);
      for (const fields of [initial, identified, cleanup])
        assert.equal(updateWorkerExecution(worker, fields, repo), false);
      assert.deepEqual(loadState(repo).jobs[0], current);
    }
    save({ ...worker, cancel_requested_at: born });
    assert.equal(updateWorkerExecution(worker, identified, repo), false);
    save(worker);
    assert.equal(updateWorkerExecution(worker, identified, repo), true);
    assert.equal(updateWorkerExecution(worker, cleanup, repo), true);
    assert.equal(updateWorkerExecution(worker, identified, repo), false);
    assert.equal(loadState(repo).jobs[0].tree_cleanup.confirmed, true);
  });
});

test('07-3: unconfirmed cleanup blocks cancellation success and steer', async () => {
  const { cancelAndWait } = await import('../../src/commands/cancel-tree.mjs');
  const { executionExited } = await import('../../src/steer.mjs');
  await withTempWorkspace(async ({ repo }) => {
    const job = {
      id: 'unconfirmed',
      status: 'canceled',
      target: 'codex',
      pid: 42,
      target_pid: 43,
      tree_cleanup: { confirmed: false, reason: 'cleanup_timeout' },
    };
    updateState((state) => state.jobs.push(job), repo);
    const kill = (pid, signal) => {
      assert.equal(signal, 0);
      throw Object.assign(new Error('gone'), { code: 'ESRCH' });
    };
    const result = await cancelAndWait(job.id, repo, { waitMs: 0, kill });
    assert.equal(result.ok, false);
    assert.equal(result.remaining[0].reason, 'cleanup_timeout');
    const gone = () => ({ state: 'exited' });
    assert.equal(executionExited(job, gone), false);
    assert.equal(executionExited({ ...job, tree_cleanup: { confirmed: true } }, gone), true);
  });
});

test('reconcile cleanup only after worker, target and known descendants have exited', async () => {
  await withTempWorkspace(async ({ repo }) => {
    const { cancelAndWait } = await import('../../src/commands/cancel-tree.mjs');
    const started = '2026-01-01T00:00:00Z';
    const job = {
      id: 'lost',
      target: 'codex',
      status: 'running',
      pid: 42,
      target_pid: 43,
      started_at: started,
      worker_started_at: started,
      execution_started_at: started,
      tree_cleanup: {
        confirmed: false,
        reason: 'cleanup_pending',
        descendants: [{ pid: 44, born: started }],
      },
    };
    updateState((state) => state.jobs.push(job), repo);
    let live = 43;
    const check = () =>
      cancelAndWait(job.id, repo, {
        waitMs: 0,
        probe: ({ pid }) => ({
          state: pid === live ? 'matched' : pid === 42 ? 'reused' : 'exited',
        }),
        cleanupTable: async () => ({ status: 'success', rows: [{ pid: 100, parent: 1 }] }),
        kill: () => assert.fail('must not signal'),
      });
    assert.equal((await check()).ok, false);
    live = 44;
    assert.equal((await check()).ok, false);
    live = 0;
    assert.equal((await check()).ok, true);
    const saved = loadState(repo).jobs[0];
    assert.equal(saved.status, 'crashed');
    assert.equal(saved.tree_cleanup.confirmed, true);
    assert.equal(saved.tree_cleanup.previous_reason, 'cleanup_pending');
    // A detached leaf's direct parent may already be gone from the fallback table.
    const lost = { confirmed: false, reason: 'job_exit_unconfirmed' };
    updateState((state) => {
      state.jobs[0].tree_cleanup = lost;
    }, repo);
    assert.equal((await check()).ok, false);
    assert.deepEqual(loadState(repo).jobs[0].tree_cleanup, lost);
  });
});

test('M01/M05: interrupted marker, target barrier and stale exit notification', async () => {
  await withTempWorkspace(async ({ repo }) => {
    const { cancelAndWait } = await import('../../src/commands/cancel-tree.mjs');
    const { recoverWorkerExit } = await import('../../src/job-store.mjs');
    const dir = workspaceStateDir(repo);
    const born = '2026-01-01T00:00:00Z';
    const job = {
      id: 'interrupted',
      target: 'codex',
      status: 'running',
      pid: 42,
      started_at: born,
      worker_identity: { pid: 42, born },
      worker_started_at: born,
      spec_file: path.join(dir, 'jobs', 'interrupted.spec.json'),
      target_pid: 43,
      target_identity: { pid: 43, born },
    };
    fs.writeFileSync(job.spec_file + '.cancel', '2026-01-01T00:00:01Z');
    updateState((s) => s.jobs.push(job, { ...job, id: 'orphan', status: 'crashed' }), repo);
    const signals = [];
    let target = born;
    const opts = {
      waitMs: 0,
      platform: 'linux',
      kill(pid, sig) {
        if (sig) signals.push(pid);
      },
      table: () => [
        { pid: 42, born: '2026-01-01T00:00:03Z' },
        { pid: 43, born: target },
      ],
    };
    assert.equal(recoverWorkerExit(job.id, repo, 42, 1, { ...job, started_at: 'other' }), null);
    const pending = await cancelAndWait(job.id, repo, opts);
    assert.equal(pending.status, 'canceled');
    assert.equal(pending.ok, false);
    assert.equal(pending.remaining[0].id, 'interrupted:target');
    assert.equal((await cancelAndWait('orphan', repo, opts)).ok, false);
    target = '2026-01-01T00:00:04Z';
    assert.equal((await cancelAndWait(job.id, repo, opts)).ok, true);
    assert.deepEqual(signals, []);
  });
});

test('cancelAndWait throttles async OS probes and detects ESRCH exit', async () => {
  await withTempWorkspace(async ({ repo }) => {
    const { cancelAndWait } = await import('../../src/commands/cancel-tree.mjs');
    const dir = workspaceStateDir(repo);
    const born = '2026-01-01T00:00:00Z';
    const specFile = path.join(dir, 'jobs', 'wait-throttle.spec.json');
    fs.mkdirSync(path.dirname(specFile), { recursive: true });
    fs.writeFileSync(specFile, JSON.stringify({ id: 'wait-throttle', prompt: 'hi' }));
    const job = {
      id: 'wait-throttle',
      target: 'codex',
      status: 'running',
      pid: 4242,
      started_at: born,
      worker_identity: { pid: 4242, born },
      worker_started_at: born,
      spec_file: specFile,
    };
    updateState((s) => s.jobs.push(job), repo);

    let clock = 1000;
    let tableCalls = 0;
    let alive = true;
    const res = await cancelAndWait(job.id, repo, {
      waitMs: 1500,
      recheckMs: 1000,
      platform: 'win32',
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
        if (clock >= 2100) alive = false;
      },
      kill(pid, sig) {
        assert.equal(sig, 0);
        if (!alive) throw Object.assign(new Error('gone'), { code: 'ESRCH' });
      },
      tableAsync: async () => {
        tableCalls++;
        return [{ pid: 4242, born }];
      },
    });
    assert.equal(res.ok, true, res.message);
    assert.equal(res.status, 'canceled');
    // Pass 0 (t=1000) + throttled refresh at t=2000; ESRCH at t=2100 exits without a 3rd probe.
    assert.equal(tableCalls, 2);
  });
});

test('createAsyncExitProbe uses async table for terminal live/reused PID', async () => {
  const born = '2020-01-01T00:00:00.000Z';
  const doneJob = {
    id: 'done-reused-pid',
    status: 'done',
    pid: process.pid,
    worker_started_at: born,
    worker_identity: { pid: process.pid, born },
  };
  let asyncCalls = 0;
  const exitProbe = createAsyncExitProbe({
    kill() {},
    tableAsync: async () => {
      asyncCalls++;
      return [{ pid: process.pid, born: '2026-12-28T00:00:00.000Z' }];
    },
  });
  const probe = await exitProbe.next({ jobs: [doneJob] });
  assert.equal(asyncCalls, 1);
  assert.equal(probe(doneJob).state, 'reused');

  // 短路分支返回 table: () => null，即使传入未登记的活 PID 也不得静默触发同步 identityTable。
  const deadJob = { id: 'dead-pid', status: 'done', pid: 999991, worker_started_at: born };
  let skippedCalls = 0;
  const shortCircuit = createAsyncExitProbe({
    kill(pid) {
      if (pid === deadJob.pid) throw Object.assign(new Error('gone'), { code: 'ESRCH' });
    },
    tableAsync: async () => {
      skippedCalls++;
      return [{ pid: process.pid, born: '2026-12-28T00:00:00.000Z' }];
    },
  });
  const skippedProbe = await shortCircuit.next({ jobs: [deadJob] });
  assert.equal(skippedCalls, 0);
  assert.equal(skippedProbe(deadJob).state, 'exited');
  assert.deepEqual(
    { state: skippedProbe(doneJob).state, reason: skippedProbe(doneJob).reason },
    { state: 'unknown', reason: 'identity_unavailable' }
  );
});

test('cancelAndWait starts wait deadline after initialProbe completes', async () => {
  await withTempWorkspace(async ({ repo }) => {
    const { cancelAndWait } = await import('../../src/commands/cancel-tree.mjs');
    const dir = workspaceStateDir(repo);
    const born = '2026-01-01T00:00:00Z';
    const specFile = path.join(dir, 'jobs', 'wait-headroom.spec.json');
    fs.mkdirSync(path.dirname(specFile), { recursive: true });
    fs.writeFileSync(specFile, JSON.stringify({ id: 'wait-headroom', prompt: 'hi' }));
    const job = {
      id: 'wait-headroom',
      target: 'codex',
      status: 'running',
      pid: 4243,
      started_at: born,
      worker_identity: { pid: 4243, born },
      worker_started_at: born,
      spec_file: specFile,
    };
    updateState((s) => s.jobs.push(job), repo);

    let clock = 1000;
    let calls = 0;
    let alive = true;
    const res = await cancelAndWait(job.id, repo, {
      waitMs: 500,
      recheckMs: 5000,
      platform: 'win32',
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
        if (clock >= 3400) alive = false;
      },
      kill(pid, sig) {
        assert.equal(sig, 0);
        if (!alive) throw Object.assign(new Error('gone'), { code: 'ESRCH' });
      },
      tableAsync: async () => {
        calls++;
        if (calls === 1) clock += 2000;
        return [{ pid: 4243, born }];
      },
    });
    assert.equal(res.ok, true, res.message);
    assert.equal(res.status, 'canceled');
    assert.equal(calls, 1);
  });
});
