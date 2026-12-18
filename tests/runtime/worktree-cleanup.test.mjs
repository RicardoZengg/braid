import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { jobLaunchContinuity, workspaceStateDir } from '../../src/job-store.mjs';
import {
  cleanupManagedWorktree,
  createManagedWorktree,
  listManagedWorktrees,
} from '../../src/worktree.mjs';
import { callTool } from '../../src/mcp/tools.mjs';
import { BRAID_BIN } from '../helpers/paths.mjs';
import { runBraidInHome, withTempWorkspace } from '../helpers/sidebar.mjs';

function git(repo, args) {
  const res = spawnSync('git', args, { cwd: repo, encoding: 'utf8', windowsHide: true });
  assert.equal(res.status, 0, res.stderr || `git ${args.join(' ')} failed`);
  return res.stdout.trim();
}

function initCommittedRepo(repo) {
  git(repo, ['config', 'user.email', 'test@braid.local']);
  git(repo, ['config', 'user.name', 'Braid Test']);
  fs.writeFileSync(path.join(repo, 'README.md'), 'init\n', 'utf8');
  git(repo, ['add', 'README.md']);
  git(repo, ['commit', '-m', 'init']);
}

test('BUG-19 cleanup from inside the worktree removes it and deletes its branch', async () => {
  await withTempWorkspace(async ({ repo }) => {
    initCommittedRepo(repo);
    const wt = createManagedWorktree(repo, { name: 'self-wt' });
    assert.ok(fs.existsSync(wt.path), 'worktree must be created');

    // The real self case: cleanup is invoked with the worktree itself as the workspace root.
    const res = cleanupManagedWorktree(wt.path, 'self-wt', { force: true });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(fs.existsSync(wt.path), false, 'worktree directory must be gone');
    assert.equal(res.branch_deleted, true, 'braid/<name> must not be left orphaned');
    assert.equal(git(repo, ['branch', '--list', 'braid/self-wt']), '');
    const listed = listManagedWorktrees(repo);
    assert.equal(
      listed.worktrees.some((entry) => entry.name === 'self-wt'),
      false
    );
  });
});

test('forced cleanup prunes worktree metadata only after the directory is gone', async () => {
  await withTempWorkspace(async ({ repo }) => {
    initCommittedRepo(repo);
    const wt = createManagedWorktree(repo, { name: 'prune-order' });
    assert.ok(fs.existsSync(wt.path), 'worktree must be created');

    // Make `git worktree remove` fail while the directory still exists: the admin entry is
    // still valid, so a prune that runs before the rm keeps it and the branch stays undeletable.
    fs.rmSync(path.join(wt.path, '.git'), { force: true });
    fs.mkdirSync(path.join(wt.path, '.git'));

    const res = cleanupManagedWorktree(repo, 'prune-order', { force: true });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(fs.existsSync(wt.path), false, 'worktree directory must be gone');
    assert.equal(res.branch_deleted, true, 'branch must be deletable after the prune');
    assert.equal(fs.existsSync(path.join(repo, '.git', 'worktrees', 'prune-order')), false);
    assert.equal(git(repo, ['branch', '--list', 'braid/prune-order']), '');
  });
});

test('failed --worktree dispatch cleans up the freshly created worktree', async () => {
  await withTempWorkspace(async ({ repo, home }) => {
    initCommittedRepo(repo);
    const res = runBraidInHome(
      ['send', '--to', 'nope', '--worktree', '--prompt', 'Should never launch'],
      { cwd: repo, home }
    );
    assert.notEqual(res.code, 0);
    assert.match(res.stderr, /unknown target/u);
    const bucketRoot = path.join(home, 'worktrees');
    const buckets = fs.existsSync(bucketRoot) ? fs.readdirSync(bucketRoot) : [];
    const leaked = buckets.flatMap((name) => fs.readdirSync(path.join(bucketRoot, name)));
    assert.deepEqual(leaked, [], `worktree must not leak: ${leaked.join(', ')}`);
    assert.equal(git(repo, ['branch', '--list', 'braid/*']), '');
  });
});

test('braid_worktree cleanup rejects dirty worktrees and removes them when forced', async () => {
  await withTempWorkspace(async ({ repo }) => {
    initCommittedRepo(repo);
    const wt = createManagedWorktree(repo, { name: 'dirty-wt' });
    fs.writeFileSync(path.join(wt.path, 'dirty.txt'), 'uncommitted\n', 'utf8');

    const refused = await callTool(BRAID_BIN, 'braid_worktree', {
      cwd: repo,
      action: 'cleanup',
      name: 'dirty-wt',
    });
    assert.equal(refused.isError, true);
    const refusedText = refused.content.map((part) => part.text).join('\n');
    assert.match(refusedText, /uncommitted change/u);
    assert.ok(fs.existsSync(wt.path), 'dirty worktree must survive without force');

    const forced = await callTool(BRAID_BIN, 'braid_worktree', {
      cwd: repo,
      action: 'cleanup',
      name: 'dirty-wt',
      force: true,
    });
    assert.equal(forced.isError, false);
    assert.equal(JSON.parse(forced.content[0].text).ok, true);
    assert.equal(fs.existsSync(wt.path), false, 'forced cleanup must remove the idle worktree');
  });
});

test('braid_worktree cleanup keeps worktrees with running jobs even when forced', async () => {
  await withTempWorkspace(async ({ repo }) => {
    initCommittedRepo(repo);
    const wt = createManagedWorktree(repo, { name: 'busy-wt' });
    const stateDir = workspaceStateDir(repo);
    fs.writeFileSync(
      path.join(stateDir, 'state.json'),
      JSON.stringify({
        workspace_root: repo,
        jobs: [
          {
            id: 'codex-busy',
            target: 'codex',
            status: 'running',
            cwd: repo,
            pid: process.pid,
            started_at: new Date().toISOString(),
            worktree_path: wt.path,
            worktree_name: 'busy-wt',
          },
        ],
      })
    );

    const refused = await callTool(BRAID_BIN, 'braid_worktree', {
      cwd: repo,
      action: 'cleanup',
      name: 'busy-wt',
      force: true,
    });
    assert.equal(refused.isError, true);
    const text = refused.content.map((part) => part.text).join('\n');
    assert.match(text, /running job\(s\) still active/u);
    assert.match(text, /codex-busy/u);
    assert.ok(fs.existsSync(wt.path), 'running worktree must survive force cleanup');

    const direct = cleanupManagedWorktree(repo, 'busy-wt', { force: true });
    assert.equal(direct.ok, false);
    assert.deepEqual(direct.active_jobs, ['codex-busy']);
  });
});

test('BUG-19 worktree and --verify continuity is inherited unless readonly', () => {
  const prev = {
    worktree_path: '/repo/worktrees/wt-1',
    worktree_branch: 'braid/wt-1',
    worktree_name: 'wt-1',
    verify_cmd: 'npm test',
  };
  assert.deepEqual(jobLaunchContinuity(prev), {
    worktreeMeta: { path: '/repo/worktrees/wt-1', branch: 'braid/wt-1', name: 'wt-1' },
    verifyCmd: 'npm test',
  });
  assert.deepEqual(jobLaunchContinuity(prev, { readonly: true }), {
    worktreeMeta: { path: '/repo/worktrees/wt-1', branch: 'braid/wt-1', name: 'wt-1' },
  });
  assert.deepEqual(jobLaunchContinuity({ verify_cmd: 'npm test', readonly: true }), {});
  assert.deepEqual(jobLaunchContinuity(null), {});
});
