import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { loadState, updateState } from '../helpers/state.mjs';
import { runBraidInHome, withTempWorkspace } from '../helpers/sidebar.mjs';

function git(repo, args) {
  const res = spawnSync('git', args, { cwd: repo, encoding: 'utf8', windowsHide: true });
  assert.equal(res.status, 0, res.stderr || `git ${args.join(' ')} failed`);
  return res.stdout.trim();
}

function initMonorepo(repo) {
  git(repo, ['config', 'user.email', 'test@braid.local']);
  git(repo, ['config', 'user.name', 'Braid Test']);
  fs.mkdirSync(path.join(repo, 'packages', 'app'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'packages', 'app', 'index.js'), '// app\n', 'utf8');
  git(repo, ['add', '.']);
  git(repo, ['commit', '-m', 'init monorepo']);
}

function findJob(repo, worktreePath, id) {
  return (
    loadState(worktreePath).jobs.find((j) => j.id === id) ||
    loadState(repo).jobs.find((j) => j.id === id)
  );
}

test('send --worktree from a monorepo package keeps the package subdirectory', async () => {
  await withTempWorkspace(async ({ repo, home }) => {
    initMonorepo(repo);
    const appDir = path.join(repo, 'packages', 'app');
    const sendRes = runBraidInHome(
      ['send', '--to', 'codex', '--readonly', '--json', '--worktree', '--prompt', 'MONOREPO_APP'],
      { cwd: appDir, home }
    );
    assert.equal(sendRes.code, 0, sendRes.stderr);
    const sent = JSON.parse(sendRes.stdout);
    assert.ok(sent.worktree_path, 'a worktree must be created');

    const job = findJob(repo, sent.worktree_path, sent.job_id);
    assert.ok(job, 'job must be recorded');
    assert.equal(job.cwd, path.join(sent.worktree_path, 'packages', 'app'));
    assert.notEqual(job.cwd, sent.worktree_path, 'never silently drop to the worktree root');
    assert.equal(fs.existsSync(job.cwd), true);

    const waited = runBraidInHome(['wait', sent.job_id, '--timeout', '25s'], { cwd: repo, home });
    assert.equal(waited.code, 0, waited.stderr);
    assert.match(waited.stdout, /MONOREPO_APP/u);
  });
});

test('send --worktree from an uncommitted subdirectory uses the worktree root', async () => {
  await withTempWorkspace(async ({ repo, home }) => {
    initMonorepo(repo);
    const newDir = path.join(repo, 'packages', 'new-uncommitted');
    fs.mkdirSync(newDir, { recursive: true });
    fs.writeFileSync(path.join(newDir, 'draft.js'), '// draft\n', 'utf8');

    const sendRes = runBraidInHome(
      ['send', '--to', 'codex', '--readonly', '--json', '--worktree', '--prompt', 'UNCOMMITTED'],
      { cwd: newDir, home }
    );
    assert.equal(sendRes.code, 0, sendRes.stderr);
    const sent = JSON.parse(sendRes.stdout);
    assert.match(
      sendRes.stderr,
      /does not contain "packages[/\\]new-uncommitted" at HEAD; using worktree root\./u
    );

    const job = findJob(repo, sent.worktree_path, sent.job_id);
    assert.ok(job, 'job must be recorded');
    assert.equal(job.cwd, sent.worktree_path);

    const waited = runBraidInHome(['wait', sent.job_id, '--timeout', '25s'], { cwd: repo, home });
    assert.equal(waited.code, 0, waited.stderr);
    assert.match(waited.stdout, /UNCOMMITTED/u);
  });
});

test('handoff refuses a deleted recorded cwd instead of using the repo root', async () => {
  await withTempWorkspace(async ({ repo, home }) => {
    initMonorepo(repo);
    const goneDir = path.join(repo, 'packages', 'app');
    updateState((state) => {
      state.jobs.push({
        id: 'handoff-gone-cwd',
        target: 'agy',
        status: 'done',
        cwd: goneDir,
        started_at: new Date(Date.now() - 60_000).toISOString(),
        finished_at: new Date(Date.now() - 30_000).toISOString(),
      });
    }, repo);
    fs.rmSync(goneDir, { recursive: true, force: true });

    const res = runBraidInHome(['handoff', 'handoff-gone-cwd', '--to', 'codex', '--json'], {
      cwd: repo,
      home,
    });
    assert.notEqual(res.code, 0, 'handoff must refuse a deleted cwd');
    assert.match(res.stderr, /no longer exists/u);
    assert.ok(res.stderr.includes(goneDir), res.stderr);
  });
});
