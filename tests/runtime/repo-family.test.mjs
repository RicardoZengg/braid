import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { workspaceTrajectoryDir } from '../../src/config.mjs';
import { apply as applyDshPlugin } from '../../dsh/index.mjs';
import { terminateVerifiedWorker } from '../../src/commands/lifecycle.mjs';
import { pidAlive } from '../../src/job-store.mjs';
import { processIdentity } from '../../src/process-tree.mjs';
import {
  clearRepoFamilyCaches,
  gitCommonDir,
  lookupWorkspaceRootInRepoIndex,
  registerRepoTrajectory,
  removeTrajectoryFromRepoIndex,
  repoIndexFilePath,
} from '../../src/repo-family.mjs';
import {
  cancelBoardJob,
  listWorkspaceBoard,
  readBoardJobDetail,
} from '../../src/sidebar-state.mjs';
import { BRAID_BIN as BIN, FAKE_FILES } from '../helpers/paths.mjs';
import { rmTree } from '../helpers/windows.mjs';

const { agy: FAKE_AGY, codex: FAKE_CODEX } = FAKE_FILES;

function runGit(args, cwd) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
  assert.equal(r.status, 0, `git ${args.join(' ')} failed: ${r.stderr}`);
}

function runBraidInHome(args, { cwd, home, env = {} }) {
  const r = spawnSync(process.execPath, [BIN, ...args], {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      BRAID_HOME: home,
      BRAID_CONFIG_DIR: home,
      AGY_BIN: FAKE_AGY,
      CODEX_BIN: FAKE_CODEX,
      BRAID_CALLER_HOST: '',
      BRAID_CALLER_SESSION_ID: '',
      ANTIGRAVITY_CONVERSATION_ID: '',
      ...env,
    },
  });
  return { code: r.status ?? -1, stdout: r.stdout || '', stderr: r.stderr || '' };
}

async function withWorktreeFixture(fn) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'braid-wt-'));
  const home = path.join(tmp, 'home');
  const mainRepo = path.join(tmp, 'main-repo');
  const wtDir = path.join(tmp, 'wt-feat');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(mainRepo, { recursive: true });

  const prevHome = process.env.BRAID_HOME;
  process.env.BRAID_HOME = home;
  clearRepoFamilyCaches();

  try {
    runGit(['init', '-q'], mainRepo);
    runGit(['config', 'user.email', 'test@example.com'], mainRepo);
    runGit(['config', 'user.name', 'Test'], mainRepo);
    fs.writeFileSync(path.join(mainRepo, 'README.md'), 'init\n');
    runGit(['add', 'README.md'], mainRepo);
    runGit(['commit', '-q', '-m', 'init'], mainRepo);
    runGit(['worktree', 'add', '-q', '-b', 'feat-wt', wtDir], mainRepo);
    await fn({ tmp, home, mainRepo, wtDir });
  } finally {
    if (prevHome === undefined) delete process.env.BRAID_HOME;
    else process.env.BRAID_HOME = prevHome;
    clearRepoFamilyCaches();
    rmTree(tmp);
  }
}

function sendAndWaitAgy(cwd, home, prompt, sessionId = 'sess-shared') {
  const sendRes = runBraidInHome(
    ['send', '--to', 'agy', '--readonly', '--json', '--prompt', prompt],
    {
      cwd,
      home,
      env: { BRAID_CALLER_HOST: 'dsh', BRAID_CALLER_SESSION_ID: sessionId },
    }
  );
  assert.equal(sendRes.code, 0, sendRes.stderr);
  const jobId = JSON.parse(sendRes.stdout).job_id;
  assert.equal(runBraidInHome(['wait', jobId, '--timeout', '25s'], { cwd, home }).code, 0);
  return jobId;
}

test('repo-index serializes worktree registration and removal during lookup', async () => {
  await withWorktreeFixture(async ({ tmp, home, mainRepo, wtDir }) => {
    const other = path.join(tmp, 'wt-other');
    runGit(['worktree', 'add', '-q', '-b', 'other', other], mainRepo);
    const index = registerRepoTrajectory(mainRepo);
    const mainTrajectory = workspaceTrajectoryDir(mainRepo);
    // 暂停在子进程持锁之后、释放之前，让主进程争用同一索引。
    const familyUrl = new URL('../../src/repo-family.mjs', import.meta.url).href;
    const lockUrl = new URL('../../src/state-lock.mjs', import.meta.url).href;
    const script = `
      import { registerRepoTrajectory } from ${JSON.stringify(familyUrl)};
      import { withStateLock } from ${JSON.stringify(lockUrl)};
      withStateLock(process.argv[2] + '.lock', () => {
        process.stdout.write('ready');
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 400);
      });
      registerRepoTrajectory(process.argv[1]);
    `;
    const child = spawn(process.execPath, ['--input-type=module', '-e', script, wtDir, index], {
      env: { ...process.env, BRAID_HOME: home, BRAID_CONFIG_DIR: home },
      windowsHide: true,
    });
    const closed = once(child, 'close');
    try {
      const [signal] = await Promise.race([once(child.stdout, 'data'), closed]);
      assert.equal(String(signal), 'ready');
      assert.equal(
        lookupWorkspaceRootInRepoIndex(mainTrajectory),
        fs.realpathSync.native(mainRepo)
      );
      assert.equal(removeTrajectoryFromRepoIndex(mainTrajectory), 1);
      registerRepoTrajectory(other);
    } finally {
      const [code] = await closed;
      assert.equal(code, 0);
    }
    assert.equal(lookupWorkspaceRootInRepoIndex(mainTrajectory), null);
    for (const member of [wtDir, other]) {
      assert.equal(
        lookupWorkspaceRootInRepoIndex(workspaceTrajectoryDir(member)),
        fs.realpathSync.native(member)
      );
    }
  });
});

test('repo-family aggregates main + linked worktrees (even after worktree removal)', async () => {
  await withWorktreeFixture(async ({ home, mainRepo, wtDir }) => {
    const mainJobId = sendAndWaitAgy(mainRepo, home, 'Main task');
    const wtDoneId = sendAndWaitAgy(wtDir, home, 'Worktree task');

    const sendWtHang = runBraidInHome(
      ['send', '--to', 'codex', '--json', '--prompt', 'Worktree hang'],
      { cwd: wtDir, home, env: { FAKE_CODEX_HANG: '1' } }
    );
    assert.equal(sendWtHang.code, 0, sendWtHang.stderr);
    const wtHangId = JSON.parse(sendWtHang.stdout).job_id;

    // Query from mainRepo sees main + worktree jobs with caller_match & worktree_name
    const boardFromMain = listWorkspaceBoard(mainRepo, { callerSessionId: 'sess-shared' });
    assert.equal(boardFromMain.jobs.length, 3);
    const mainItem = boardFromMain.jobs.find((j) => j.id === mainJobId);
    const wtDoneItem = boardFromMain.jobs.find((j) => j.id === wtDoneId);
    assert.equal(mainItem.worktree_name, null);
    assert.equal(mainItem.caller_match, true);
    assert.equal(wtDoneItem.worktree_name, 'wt-feat');
    assert.equal(wtDoneItem.caller_match, true);

    // Query from wtDir sees mainRepo job too
    const boardFromWt = listWorkspaceBoard(wtDir, { callerSessionId: 'sess-shared' });
    assert.equal(boardFromWt.jobs.length, 3);
    assert.equal(boardFromWt.jobs.find((j) => j.id === mainJobId).worktree_name, 'main-repo');
    assert.equal(boardFromWt.jobs.find((j) => j.id === wtDoneId).worktree_name, null);

    // Detail & cancel work across worktrees from mainRepo
    const detail = readBoardJobDetail(mainRepo, wtDoneId);
    assert.equal(detail.ok, true);
    assert.match(detail.result_text, /Worktree task/);
    const cancelRes = await cancelBoardJob(mainRepo, wtHangId);
    assert.equal(cancelRes.ok, true);
    assert.equal(cancelRes.status, 'canceled');

    // Remove worktree on disk -> repo-index preserves wtDoneId & wtHangId in mainRepo board
    runGit(['worktree', 'remove', '--force', wtDir], mainRepo);
    clearRepoFamilyCaches();
    const afterRemove = listWorkspaceBoard(mainRepo, { callerSessionId: 'sess-shared' });
    assert.equal(afterRemove.jobs.length, 3);
    assert.ok(afterRemove.jobs.some((j) => j.id === wtDoneId));
  });
});

test('repo-family keeps CLI isolated, handles subdirs, and falls back cleanly', async () => {
  await withWorktreeFixture(async ({ tmp, home, mainRepo, wtDir }) => {
    const mainJobId = sendAndWaitAgy(mainRepo, home, 'Main CLI job', 'sess-a');
    const wtJobId = sendAndWaitAgy(wtDir, home, 'Worktree CLI job', 'sess-a');

    // CLI `status` remains strictly isolated per worktree so `--last` never crosses branches
    const mainStatus = runBraidInHome(['status'], { cwd: mainRepo, home });
    assert.equal(mainStatus.code, 0, mainStatus.stderr);
    assert.ok(mainStatus.stdout.includes(mainJobId));
    assert.ok(!mainStatus.stdout.includes(wtJobId));

    // Deleting repo-index still discovers active linked worktrees via `git worktree list`
    rmTree(path.join(home, 'repo-index'));
    clearRepoFamilyCaches();
    const nestedWtSubdir = path.join(wtDir, 'packages', 'sub');
    fs.mkdirSync(nestedWtSubdir, { recursive: true });
    const boardFromSubdir = listWorkspaceBoard(nestedWtSubdir, { callerSessionId: 'sess-a' });
    assert.equal(boardFromSubdir.jobs.length, 2);
    assert.equal(boardFromSubdir.jobs.find((j) => j.id === wtJobId).worktree_name, null);
    assert.equal(boardFromSubdir.jobs.find((j) => j.id === mainJobId).worktree_name, 'main-repo');

    // Non-git directory stays completely isolated with gitCommonDir === null
    const plainDir = path.join(tmp, 'plain-dir');
    fs.mkdirSync(plainDir, { recursive: true });
    assert.equal(gitCommonDir(plainDir), null);
    const plainJobId = sendAndWaitAgy(plainDir, home, 'Plain dir job', 'sess-a');
    const plainBoard = listWorkspaceBoard(plainDir, { callerSessionId: 'sess-a' });
    assert.deepEqual(
      plainBoard.jobs.map((j) => j.id),
      [plainJobId]
    );
  });
});

test('repo-index registration is idempotent and /braid-ctl surfaces worktree jobs', async () => {
  await withWorktreeFixture(async ({ home, mainRepo, wtDir }) => {
    const wtJobId = sendAndWaitAgy(wtDir, home, 'DSH worktree task', 'dsh-wt-sess');

    // Repeated registration never duplicates trajectory entries
    registerRepoTrajectory(wtDir);
    clearRepoFamilyCaches();
    registerRepoTrajectory(wtDir);
    const commonDir = gitCommonDir(mainRepo);
    const indexPayload = JSON.parse(fs.readFileSync(repoIndexFilePath(commonDir), 'utf8'));
    assert.equal(indexPayload.trajectories.length, 1);

    // DSH /braid-ctl called from mainRepo returns the worktree job and its detail
    const cmds = [];
    applyDshPlugin({
      inject(deps, fn) {
        if (deps[0] === 'commands') {
          fn({ get: () => null, commands: { register: (c) => cmds.push(c) } });
        }
      },
    });
    const ctl = cmds.find((c) => c.name === 'braid-ctl');
    const fakeMainAgent = { session: { id: 'dsh-wt-sess', header: { cwd: mainRepo } } };

    const listRes = await ctl.handler({ agent: fakeMainAgent, rawInput: '{"action":"list"}' });
    assert.equal(listRes.kind, 'success');
    const listBody = JSON.parse(listRes.text);
    assert.equal(listBody.jobs.length, 1);
    assert.equal(listBody.jobs[0].id, wtJobId);
    assert.equal(listBody.jobs[0].worktree_name, 'wt-feat');
    assert.equal(listBody.jobs[0].caller_match, true);

    const detailRes = await ctl.handler({
      agent: fakeMainAgent,
      rawInput: JSON.stringify({ action: 'detail', id: wtJobId }),
    });
    assert.equal(detailRes.kind, 'success');
    assert.match(JSON.parse(detailRes.text).result_text, /DSH worktree task/);
  });
});

test('explicit <job-id> CLI commands resolve sibling worktrees; no-ID stays isolated', async () => {
  await withWorktreeFixture(async ({ home, mainRepo, wtDir }) => {
    const wtDoneId = sendAndWaitAgy(wtDir, home, 'Sibling done task', 'sess-cli');
    const canonicalWt = fs.realpathSync.native(wtDir);

    // No-ID commands from mainRepo (0 jobs) stay strictly isolated and never cross branches
    assert.match(runBraidInHome(['status'], { cwd: mainRepo, home }).stdout, /No braid jobs/);
    assert.equal(runBraidInHome(['wait', '--timeout', '1s'], { cwd: mainRepo, home }).code, 1);
    assert.equal(runBraidInHome(['result'], { cwd: mainRepo, home }).code, 1);
    assert.equal(runBraidInHome(['observe'], { cwd: mainRepo, home }).code, 1);
    assert.equal(
      runBraidInHome(['continue', '--last', '--prompt', 'should fail'], { cwd: mainRepo, home })
        .code,
      1
    );

    // Explicit <wt-job-id> succeeds from mainRepo for observe, status, result
    const obs = runBraidInHome(['observe', wtDoneId], { cwd: mainRepo, home });
    assert.equal(obs.code, 0, obs.stderr);
    assert.equal(JSON.parse(obs.stdout).job_id, wtDoneId);

    const st = runBraidInHome(['status', wtDoneId], { cwd: mainRepo, home });
    assert.equal(st.code, 0, st.stderr);
    assert.equal(JSON.parse(st.stdout).id, wtDoneId);

    const res = runBraidInHome(['result', wtDoneId], { cwd: mainRepo, home });
    assert.equal(res.code, 0, res.stderr);
    assert.match(res.stdout, /Sibling done task/);

    // Explicit wait & cancel work from mainRepo on running sibling worktree jobs
    const sendDelay = runBraidInHome(
      ['send', '--to', 'agy', '--readonly', '--json', '--prompt', 'Sibling delayed task'],
      { cwd: wtDir, home, env: { FAKE_AGY_DELAY_MS: '250' } }
    );
    const wtDelayedId = JSON.parse(sendDelay.stdout).job_id;
    const waitRes = runBraidInHome(['wait', wtDelayedId, '--timeout', '25s'], {
      cwd: mainRepo,
      home,
    });
    assert.equal(waitRes.code, 0, waitRes.stderr);
    assert.match(waitRes.stdout, /Sibling delayed task/);

    const sendHang = runBraidInHome(['send', '--to', 'codex', '--json', '--prompt', 'Hang wt'], {
      cwd: wtDir,
      home,
      env: { FAKE_CODEX_HANG: '1' },
    });
    const wtHangId = JSON.parse(sendHang.stdout).job_id;
    const cancelRes = runBraidInHome(['cancel', wtHangId], { cwd: mainRepo, home });
    assert.equal(cancelRes.code, 0, cancelRes.stderr);
    assert.equal(
      JSON.parse(runBraidInHome(['status', wtHangId], { cwd: mainRepo, home }).stdout).status,
      'canceled'
    );

    // Explicit continue --id and restart preserve sibling worktree cwd and trajectory
    const contRes = runBraidInHome(
      ['continue', '--id', wtDoneId, '--json', '--prompt', 'Sibling follow-up'],
      { cwd: mainRepo, home }
    );
    assert.equal(contRes.code, 0, contRes.stderr);
    const contId = JSON.parse(contRes.stdout).job_id;
    const contWait = runBraidInHome(['wait', contId, '--timeout', '25s'], { cwd: mainRepo, home });
    assert.equal(contWait.code, 0, contWait.stderr);
    assert.match(contWait.stdout, /Sibling follow-up/);
    const contStatus = JSON.parse(
      runBraidInHome(['status', contId], { cwd: mainRepo, home }).stdout
    );
    assert.equal(fs.realpathSync.native(contStatus.cwd), canonicalWt);

    const restartRes = runBraidInHome(['restart', wtDoneId], { cwd: mainRepo, home });
    assert.equal(restartRes.code, 0, restartRes.stderr);
    const restartedId = /new job (agy-[^\s]+)/.exec(restartRes.stdout)?.[1];
    assert.ok(restartedId);
    assert.equal(
      runBraidInHome(['wait', restartedId, '--timeout', '25s'], { cwd: mainRepo, home }).code,
      0
    );
    assert.equal(
      fs.realpathSync.native(
        JSON.parse(runBraidInHome(['status', restartedId], { cwd: mainRepo, home }).stdout).cwd
      ),
      canonicalWt
    );

    // Main worktree still has 0 local jobs; adding a main job keeps --last pinned to mainRepo
    assert.match(runBraidInHome(['status'], { cwd: mainRepo, home }).stdout, /No braid jobs/);
    const mainJobId = sendAndWaitAgy(mainRepo, home, 'Main only task', 'sess-cli');
    const lastCont = runBraidInHome(
      ['continue', '--last', '--json', '--prompt', 'Main follow-up'],
      { cwd: mainRepo, home }
    );
    assert.equal(lastCont.code, 0, lastCont.stderr);
    const lastParsed = JSON.parse(lastCont.stdout);
    assert.equal(lastParsed.continued_from, mainJobId);
    assert.equal(
      runBraidInHome(['wait', lastParsed.job_id, '--timeout', '25s'], { cwd: mainRepo, home }).code,
      0
    );

    // Removed worktree jobs remain readable via explicit ID, while continue fails cleanly
    runGit(['worktree', 'remove', '--force', wtDir], mainRepo);
    assert.equal(runBraidInHome(['result', wtDoneId], { cwd: mainRepo, home }).code, 0);
    assert.equal(runBraidInHome(['observe', wtDoneId], { cwd: mainRepo, home }).code, 0);
    const deadCont = runBraidInHome(
      ['continue', '--id', wtDoneId, '--prompt', 'After wt removal'],
      { cwd: mainRepo, home }
    );
    assert.equal(deadCont.code, 1);
    assert.match(deadCont.stderr, /no longer exists/);
  });
});

test('terminateVerifiedWorker skips SIGTERM until worker_started_at is published', async () => {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    stdio: 'ignore',
  });
  try {
    const identity = processIdentity(child.pid);
    assert.ok(identity, 'expected live child processIdentity');

    terminateVerifiedWorker({ pid: child.pid, worker_identity: identity });
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(child.exitCode, null);
    assert.equal(pidAlive(child.pid), true);

    if (process.platform !== 'win32') {
      const exited = new Promise((resolve) => {
        child.once('exit', (code, sig) => resolve({ code, sig }));
      });
      terminateVerifiedWorker({
        pid: child.pid,
        worker_identity: identity,
        worker_started_at: new Date().toISOString(),
      });
      const res = await exited;
      assert.equal(res.sig, 'SIGTERM');
    }
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL');
    }
  }
});

test('M01-M03: worktree PID reuse, bounded recheck and one commit', async () => {
  await withWorktreeFixture(async ({ mainRepo, wtDir, home }) => {
    const prev = process.env.BRAID_CONFIG_DIR;
    process.env.BRAID_CONFIG_DIR = home;
    try {
      const { updateState, workspaceStateDir, loadState, refreshJobs } =
        await import('../../src/job-store.mjs');
      const { createWorkerProbe } = await import('../../src/process-tree.mjs');
      const { cancelTrajectoryJobTree } = await import('../../src/commands/cancel-tree.mjs');
      const dir = workspaceStateDir(wtDir);
      const file = path.join(dir, 'state.json');
      const pid = 1750000000;
      const a = new Date().toISOString();
      const b = new Date(Date.parse(a) + 60000).toISOString();
      let clock = Date.parse(b),
        queries = 0;
      const signals = [];
      const opts = {
        platform: 'linux',
        now: () => clock,
        kill: (n, sig) => {
          if (sig !== 0) signals.push([n, sig]);
        },
        table: () => {
          assert.equal(fs.existsSync(path.join(dir, 'state.lock')), false);
          queries++;
          return [
            { pid, born: b },
            { pid: pid + 1, parent: pid, born: b },
          ];
        },
        sleep: async (ms) => {
          clock += ms;
        },
      };
      const jobs = ['main', 'wt', 'legacy', 'crash', 'success', 'unknown', 'child', 'race'].map(
        (id) => ({
          id,
          target: 'agy',
          pid,
          status: 'running',
          worker_started_at: a,
          worker_identity: { pid, born: a },
          started_at: a,
          spec_file: path.join(dir, 'jobs', id + '.spec.json'),
          result_file: path.join(dir, 'jobs', id + '.result.md'),
          log_file: path.join(dir, 'jobs', id + '.log'),
          ...(['crash', 'unknown', 'race'].includes(id) ? {} : { cancel_requested_at: a }),
        })
      );
      for (const j of jobs) fs.writeFileSync(j.log_file, '');
      const unknown = jobs.find((j) => j.id === 'unknown');
      delete unknown.worker_identity;
      delete unknown.worker_started_at;
      const child = jobs.find((j) => j.id === 'child');
      child.parent_job_id = 'legacy';
      child.pid = pid + 2;
      child.worker_identity = { pid: pid + 2, born: 'unknown' };
      const success = jobs.find((j) => j.id === 'success');
      fs.writeFileSync(success.result_file, 'done');
      fs.writeFileSync(
        success.result_file + '.status.json',
        JSON.stringify({ status: 'done', finished_at: b })
      );
      updateState((s) => s.jobs.push(...jobs), wtDir);
      const before = fs.readFileSync(file);
      const view = loadState(wtDir);
      refreshJobs(view, createWorkerProbe(opts));
      assert.equal(queries, 1);
      assert.deepEqual(
        view.jobs.map((j) => j.status),
        ['canceled', 'canceled', 'canceled', 'crashed', 'done', 'running', 'running', 'crashed']
      );
      assert.equal(view.jobs[3].reason, 'worker_crashed');
      const board = listWorkspaceBoard(mainRepo, { probe: createWorkerProbe(opts) });
      assert.equal(board.jobs.find((j) => j.id === 'crash').worker_check.state, 'reused');
      assert.equal(queries, 2);
      assert.deepEqual(fs.readFileSync(file), before);
      for (const [root, id] of [
        [mainRepo, 'main'],
        [wtDir, 'wt'],
      ]) {
        const at = clock;
        const res = await cancelBoardJob(root, id, opts);
        assert.equal(res.ok, true, res.message);
        assert.equal(res.status, 'canceled');
        assert.match(res.message, /PID reused/);
        assert.equal(clock, at);
        const saved = loadState(wtDir).jobs.find((j) => j.id === id);
        assert.equal(saved.reason, 'canceled');
        assert.ok(saved.finished_at);
        const stamp = fs.statSync(file, { bigint: true }).mtimeNs;
        assert.equal((await cancelBoardJob(root, id, opts)).status, 'canceled');
        assert.equal(fs.statSync(file, { bigint: true }).mtimeNs, stamp);
      }
      assert.equal((await cancelBoardJob(mainRepo, 'success', opts)).status, 'done');
      const pending = await cancelTrajectoryJobTree(dir, 'legacy', { ...opts, waitMs: 0 });
      assert.equal(pending.ok, false);
      assert.equal(pending.status, 'canceled');
      assert.equal(pending.remaining[0].id, 'child');
      const start = clock;
      const req = await cancelBoardJob(mainRepo, 'unknown', { ...opts, waitMs: 200 });
      assert.equal(req.ok, false);
      assert.equal(req.status, 'running');
      assert.match(req.message, /unverified.*observe/);
      assert.equal(clock - start, 200);
      const recheck = await cancelBoardJob(mainRepo, 'unknown', {
        ...opts,
        kill: () => {
          throw Object.assign(new Error(), { code: 'ESRCH' });
        },
      });
      assert.equal(recheck.status, 'canceled');
      assert.equal(clock - start, 200);
      const race = await cancelBoardJob(mainRepo, 'race', {
        ...opts,
        table: () => {
          updateState((s) => {
            s.jobs.find((j) => j.id === 'race').workflow = { execution_seq: 2 };
          }, wtDir);
          return [{ pid, born: b }];
        },
      });
      assert.equal(race.ok, false);
      assert.equal(loadState(wtDir).jobs.at(-1).status, 'running');
      assert.deepEqual(signals, []);
    } finally {
      if (prev === undefined) delete process.env.BRAID_CONFIG_DIR;
      else process.env.BRAID_CONFIG_DIR = prev;
    }
  });
});
