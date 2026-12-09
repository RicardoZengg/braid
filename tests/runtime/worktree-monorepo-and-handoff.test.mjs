import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { resolveWorktreeAnchoredCwd } from '../../src/worktree.mjs';
import { launchHandoffJob } from '../../src/handoff.mjs';
import { lookupJob, updateState } from '../../src/job-store.mjs';
import { runBraidInHome, withTempWorkspace } from '../helpers/sidebar.mjs';
import { rmTree } from '../helpers/windows.mjs';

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

test('resolveWorktreeAnchoredCwd anchors the caller subdirectory inside the worktree', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'braid-anchor-'));
  const repo = path.join(base, 'repo');
  const wt = path.join(base, 'wt');
  for (const dir of ['packages/app', 'packages/new-uncommitted']) {
    fs.mkdirSync(path.join(repo, dir), { recursive: true });
  }
  fs.mkdirSync(path.join(wt, 'packages', 'app'), { recursive: true });
  fs.mkdirSync(path.join(base, 'outside'), { recursive: true });
  try {
    assert.deepEqual(
      resolveWorktreeAnchoredCwd(repo, repo, wt),
      { cwd: wt, rel_subdir: null, anchored: false, missing_in_head: false },
      'the repo root maps to the worktree root'
    );
    assert.deepEqual(
      resolveWorktreeAnchoredCwd(path.join(repo, 'packages', 'app'), repo, wt),
      {
        cwd: path.join(wt, 'packages', 'app'),
        rel_subdir: path.join('packages', 'app'),
        anchored: true,
        missing_in_head: false,
      },
      'a committed subdirectory keeps its package anchor'
    );
    assert.deepEqual(
      resolveWorktreeAnchoredCwd(path.join(repo, 'packages', 'new-uncommitted'), repo, wt),
      {
        cwd: wt,
        rel_subdir: path.join('packages', 'new-uncommitted'),
        anchored: false,
        missing_in_head: true,
      },
      'a subdirectory missing from HEAD falls back to the worktree root'
    );
    assert.deepEqual(
      resolveWorktreeAnchoredCwd(path.join(base, 'outside'), repo, wt),
      { cwd: wt, rel_subdir: null, anchored: false, missing_in_head: false },
      'a directory outside the repo never anchors'
    );
  } finally {
    rmTree(base);
  }
});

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

    const job = lookupJob(sent.job_id, repo)?.job;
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

    const job = lookupJob(sent.job_id, repo)?.job;
    assert.ok(job, 'job must be recorded');
    assert.equal(job.cwd, sent.worktree_path);

    const waited = runBraidInHome(['wait', sent.job_id, '--timeout', '25s'], { cwd: repo, home });
    assert.equal(waited.code, 0, waited.stderr);
    assert.match(waited.stdout, /UNCOMMITTED/u);
  });
});

test('handoff refuses a deleted recorded cwd instead of using the repo root', async () => {
  await withTempWorkspace(async ({ repo }) => {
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

    const res = launchHandoffJob({ workspace: repo, jobId: 'handoff-gone-cwd', to: 'codex' });
    assert.equal(res.ok, false, JSON.stringify(res.body));
    assert.equal(res.status, 400);
    assert.match(res.body.error, /no longer exists/u);
    assert.ok(res.body.error.includes(goneDir), res.body.error);
  });
});
