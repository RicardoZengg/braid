import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { jobLaunchContinuity } from '../../src/job-store.mjs';
import {
  cleanupManagedWorktree,
  createManagedWorktree,
  listManagedWorktrees,
} from '../../src/worktree.mjs';
import { withTempWorkspace } from '../helpers/sidebar.mjs';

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
