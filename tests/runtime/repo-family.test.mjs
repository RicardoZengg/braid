import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { apply as applyDshPlugin } from '../../dsh/index.mjs';
import { cancelBoardJob, executeControlAction } from '../helpers/native.mjs';
import { FAKE_FILES } from '../helpers/paths.mjs';
import { runBraidInHome } from '../helpers/sidebar.mjs';
import { rmTree } from '../helpers/windows.mjs';

const { agy: FAKE_AGY, codex: FAKE_CODEX } = FAKE_FILES;

function runGit(args, cwd) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
  assert.equal(r.status, 0, `git ${args.join(' ')} failed: ${r.stderr}`);
}

async function withWorktreeFixture(fn) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'braid-wt-'));
  const home = path.join(tmp, 'home');
  const mainRepo = path.join(tmp, 'main-repo');
  const wtDir = path.join(tmp, 'wt-feat');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(mainRepo, { recursive: true });

  const prevEnv = {
    BRAID_HOME: process.env.BRAID_HOME,
    BRAID_CONFIG_DIR: process.env.BRAID_CONFIG_DIR,
    BRAID_ROUTING_DEPTH: process.env.BRAID_ROUTING_DEPTH,
    ANTIGRAVITY_CONVERSATION_ID: process.env.ANTIGRAVITY_CONVERSATION_ID,
    AGY_BIN: process.env.AGY_BIN,
    CODEX_BIN: process.env.CODEX_BIN,
  };
  process.env.BRAID_HOME = home;
  process.env.BRAID_CONFIG_DIR = home;
  process.env.BRAID_ROUTING_DEPTH = '0';
  process.env.ANTIGRAVITY_CONVERSATION_ID = '';
  process.env.AGY_BIN = FAKE_AGY;
  process.env.CODEX_BIN = FAKE_CODEX;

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
    for (const [key, value] of Object.entries(prevEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmTree(tmp);
  }
}

function sendAndWaitAgy(cwd, home, prompt, sessionId = 'sess-shared', host = 'agy') {
  const sendRes = runBraidInHome(
    ['send', '--to', 'agy', '--readonly', '--json', '--prompt', prompt],
    {
      cwd,
      home,
      env: { BRAID_CALLER_HOST: host, BRAID_CALLER_SESSION_ID: sessionId },
    }
  );
  assert.equal(sendRes.code, 0, sendRes.stderr);
  const jobId = JSON.parse(sendRes.stdout).job_id;
  assert.equal(runBraidInHome(['wait', jobId, '--timeout', '25s'], { cwd, home }).code, 0);
  return jobId;
}

function outsideGitTempDir(prefix) {
  let candidate = os.tmpdir();
  for (let i = 0; i < 8; i += 1) {
    const r = spawnSync('git', ['rev-parse', '--show-toplevel'], {
      cwd: candidate,
      encoding: 'utf8',
      windowsHide: true,
    });
    if (r.status !== 0) return fs.mkdtempSync(path.join(candidate, prefix));
    candidate = path.dirname(r.stdout.trim());
  }
  throw new Error('could not find a directory outside any git repository');
}

async function sidecarBoard(workspace, sessionId) {
  const res = await executeControlAction({ action: 'list', workspace, sessionId });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.ok, true);
  return res.body;
}

async function sidecarDetail(workspace, sessionId, id) {
  const res = await executeControlAction({
    action: 'detail',
    workspace,
    sessionId,
    payload: { id },
  });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return res.body;
}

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
    const boardFromMain = await sidecarBoard(mainRepo, 'sess-shared');
    assert.equal(boardFromMain.jobs.length, 3);
    const mainItem = boardFromMain.jobs.find((j) => j.id === mainJobId);
    const wtDoneItem = boardFromMain.jobs.find((j) => j.id === wtDoneId);
    assert.equal(mainItem.worktree_name, null);
    assert.equal(mainItem.caller_match, true);
    assert.equal(wtDoneItem.worktree_name, 'wt-feat');
    assert.equal(wtDoneItem.caller_match, true);

    // Query from wtDir sees mainRepo job too
    const boardFromWt = await sidecarBoard(wtDir, 'sess-shared');
    assert.equal(boardFromWt.jobs.length, 3);
    assert.equal(boardFromWt.jobs.find((j) => j.id === mainJobId).worktree_name, 'main-repo');
    assert.equal(boardFromWt.jobs.find((j) => j.id === wtDoneId).worktree_name, null);

    // Detail & cancel work across worktrees from mainRepo
    const detail = await sidecarDetail(mainRepo, 'sess-shared', wtDoneId);
    assert.equal(detail.ok, true);
    assert.match(detail.result_text, /Worktree task/);
    const cancelRes = await cancelBoardJob(mainRepo, wtHangId);
    assert.equal(cancelRes.ok, true);
    assert.equal(cancelRes.status, 'canceled');

    // Remove worktree on disk -> the family still preserves wtDoneId in mainRepo board
    runGit(['worktree', 'remove', '--force', wtDir], mainRepo);
    const afterRemove = await sidecarBoard(mainRepo, 'sess-shared');
    assert.equal(afterRemove.jobs.length, 3);
    assert.ok(afterRemove.jobs.some((j) => j.id === wtDoneId));
  });
});

test('repo-family keeps CLI isolated, handles subdirs, and falls back cleanly', async () => {
  await withWorktreeFixture(async ({ home, mainRepo, wtDir }) => {
    const mainJobId = sendAndWaitAgy(mainRepo, home, 'Main CLI job', 'sess-a');
    const wtJobId = sendAndWaitAgy(wtDir, home, 'Worktree CLI job', 'sess-a');

    // CLI `status` remains strictly isolated per worktree so `--last` never crosses branches
    const mainStatus = runBraidInHome(['status'], { cwd: mainRepo, home });
    assert.equal(mainStatus.code, 0, mainStatus.stderr);
    assert.ok(mainStatus.stdout.includes(mainJobId));
    assert.ok(!mainStatus.stdout.includes(wtJobId));

    // Deleting the repo-index still discovers active linked worktrees via `git worktree list`
    rmTree(path.join(home, 'repo-index'));
    const nestedWtSubdir = path.join(wtDir, 'packages', 'sub');
    fs.mkdirSync(nestedWtSubdir, { recursive: true });
    const boardFromSubdir = await sidecarBoard(nestedWtSubdir, 'sess-a');
    assert.equal(boardFromSubdir.jobs.length, 2);
    assert.equal(boardFromSubdir.jobs.find((j) => j.id === wtJobId).worktree_name, null);
    assert.equal(boardFromSubdir.jobs.find((j) => j.id === mainJobId).worktree_name, 'main-repo');

    // Non-git directory stays completely isolated
    const plainRoot = outsideGitTempDir('braid-repo-family-plain-');
    try {
      const plainDir = path.join(plainRoot, 'plain-dir');
      fs.mkdirSync(plainDir, { recursive: true });
      const plainJobId = sendAndWaitAgy(plainDir, home, 'Plain dir job', 'sess-a');
      const plainBoard = await sidecarBoard(plainDir, 'sess-a');
      assert.deepEqual(
        plainBoard.jobs.map((j) => j.id),
        [plainJobId]
      );
    } finally {
      rmTree(plainRoot);
    }
  });
});

test('/braid-ctl surfaces worktree jobs from the main worktree', async () => {
  await withWorktreeFixture(async ({ home, mainRepo, wtDir }) => {
    const wtJobId = sendAndWaitAgy(wtDir, home, 'DSH worktree task', 'dsh-wt-sess', 'dsh');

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
