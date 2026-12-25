import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { deleteWorkspaceJobs, archiveWorkspaceJobs } from '../../src/job-manage.mjs';
import { updateState, workspaceStateDir } from '../../src/job-store.mjs';
import { clearRepoFamilyCaches, resolveFamilyTrajectories } from '../../src/repo-family.mjs';
import { listWorkspaceBoard, readBoardJobDetail } from '../../src/sidebar-state.mjs';
import { createManagedWorktree } from '../../src/worktree.mjs';
import { rmTree } from '../helpers/windows.mjs';

function initRepo(dir, { withCommit = false } = {}) {
  fs.mkdirSync(dir, { recursive: true });
  const init = spawnSync('git', ['-c', 'core.fsmonitor=false', 'init', '-q'], {
    cwd: dir,
    encoding: 'utf8',
    windowsHide: true,
  });
  assert.equal(init.status, 0, init.stderr || 'git init failed');
  if (withCommit) {
    fs.writeFileSync(path.join(dir, 'README.md'), 'init\n');
    const add = spawnSync('git', ['add', 'README.md'], {
      cwd: dir,
      encoding: 'utf8',
      windowsHide: true,
    });
    assert.equal(add.status, 0, add.stderr || 'git add failed');
    const commit = spawnSync(
      'git',
      ['-c', 'user.email=test@example.com', '-c', 'user.name=Test', 'commit', '-q', '-m', 'init'],
      { cwd: dir, encoding: 'utf8', windowsHide: true }
    );
    assert.equal(commit.status, 0, commit.stderr || 'git commit failed');
  }
  return fs.realpathSync.native(dir);
}

// A shell workspace that is not itself a Git repo, holding one nested repo plus a sibling.
async function withNestedEnv(fn) {
  const parent = fs.realpathSync.native(
    fs.mkdtempSync(path.join(os.tmpdir(), 'braid-nested-parent-'))
  );
  const child = initRepo(path.join(parent, 'gchgz-backend'));
  const sibling = initRepo(
    fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'braid-nested-sibling-')))
  );
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'braid-nested-home-')));
  const prevHome = process.env.BRAID_HOME;
  process.env.BRAID_HOME = home;
  clearRepoFamilyCaches();
  try {
    await fn({ parent, child, sibling });
  } finally {
    if (prevHome === undefined) delete process.env.BRAID_HOME;
    else process.env.BRAID_HOME = prevHome;
    clearRepoFamilyCaches();
    for (const dir of [parent, sibling, home]) {
      try {
        rmTree(dir);
      } catch {}
    }
  }
}

function makeJob(id, extra = {}) {
  return {
    id,
    target: 'agy',
    status: 'running',
    pid: process.pid,
    started_at: new Date().toISOString(),
    ...extra,
  };
}

function readState(repo) {
  return JSON.parse(fs.readFileSync(path.join(workspaceStateDir(repo), 'state.json'), 'utf8'));
}

test('nested child repo trajectories join the parent family without a worktree name', async () => {
  await withNestedEnv(async ({ parent, child, sibling }) => {
    updateState((state) => state.jobs.push(makeJob('child-run-1')), child);
    updateState((state) => state.jobs.push(makeJob('sibling-run-1')), sibling);

    const entries = resolveFamilyTrajectories(parent);
    const primary = entries.find((entry) => entry.is_primary);
    assert.equal(primary.workspace_root, parent, 'only the shell workspace stays primary');

    const nested = entries.find((entry) => entry.workspace_root === child);
    assert.ok(nested, 'the nested repo trajectory must join the parent family');
    assert.equal(nested.is_primary, false);
    assert.equal(nested.worktree_name, null, 'a nested repo is not a managed worktree');
    assert.equal(nested.nested_repo_name, 'gchgz-backend');

    assert.equal(
      entries.some((entry) => entry.workspace_root === sibling),
      false,
      'an unrelated sibling repo must stay out'
    );
    const childEntries = resolveFamilyTrajectories(child);
    assert.equal(
      childEntries.some((entry) => entry.workspace_root === parent),
      false,
      'an ancestor shell workspace must never be pulled in'
    );
  });
});

test('the parent board reads, archives and deletes nested child repo jobs', async () => {
  await withNestedEnv(async ({ parent, child }) => {
    updateState(
      (state) =>
        state.jobs.push(
          makeJob('child-run-1'),
          makeJob('child-done-1', { status: 'done', finished_at: new Date().toISOString() })
        ),
      child
    );

    const board = listWorkspaceBoard(parent);
    assert.deepEqual(board.jobs.map((job) => job.id).sort(), ['child-done-1', 'child-run-1']);
    const nestedJob = board.jobs.find((job) => job.id === 'child-run-1');
    assert.equal(nestedJob.status, 'running');
    assert.equal(nestedJob.workspace_root, child);
    assert.equal(nestedJob.worktree_name, null, 'no fake wt: badge for a nested repo');
    assert.equal(nestedJob.trajectory_id, path.basename(workspaceStateDir(child)));

    const detail = readBoardJobDetail(parent, 'child-run-1');
    assert.equal(detail.ok, true);
    assert.equal(detail.job_id, 'child-run-1');

    const archived = archiveWorkspaceJobs(parent, { ids: ['child-done-1'], archived: true });
    assert.deepEqual(archived.updated, ['child-done-1']);
    assert.ok(
      readState(child).jobs.find((job) => job.id === 'child-done-1').archived_at,
      'archive must land in the child trajectory state'
    );

    const deleted = await deleteWorkspaceJobs(parent, { ids: ['child-done-1'] });
    assert.deepEqual(deleted.deleted, ['child-done-1']);
    assert.deepEqual(
      readState(child).jobs.map((job) => job.id),
      ['child-run-1'],
      'delete must land in the child trajectory state'
    );
  });
});

test('parent workspace includes out-of-tree worktree jobs of nested child repos', async () => {
  await withNestedEnv(async ({ parent, sibling }) => {
    const child = initRepo(path.join(parent, 'nested-wt-repo'), { withCommit: true });
    const siblingCommitted = initRepo(path.join(sibling, 'sub'), { withCommit: true });

    // Create managed out-of-tree worktrees for both the nested child repo and an unrelated repo.
    // Note: `child` has NO direct trajectory of its own yet — only its linked worktree does!
    const childWt = createManagedWorktree(child, { name: 'wt-nested1' });
    assert.ok(childWt.path, 'child worktree creation must return path');
    const siblingWt = createManagedWorktree(siblingCommitted, { name: 'wt-other1' });
    assert.ok(siblingWt.path, 'sibling worktree creation must return path');

    updateState(
      (state) =>
        state.jobs.push(
          makeJob('dsh-nested-wt-1', {
            cwd: childWt.path,
            worktree_path: childWt.path,
            worktree_name: childWt.name,
            caller_session_id: 'sess-parent-1',
            caller_host: 'agy',
          }),
          makeJob('dsh-nested-wt-done', {
            status: 'done',
            finished_at: new Date().toISOString(),
            cwd: childWt.path,
            worktree_path: childWt.path,
            worktree_name: childWt.name,
            caller_session_id: 'sess-parent-1',
            caller_host: 'agy',
          })
        ),
      childWt.path
    );
    updateState(
      (state) =>
        state.jobs.push(
          makeJob('dsh-sibling-wt-1', {
            cwd: siblingWt.path,
            worktree_path: siblingWt.path,
            worktree_name: siblingWt.name,
          })
        ),
      siblingWt.path
    );

    const family = resolveFamilyTrajectories(parent);
    const wtEntry = family.find((entry) => entry.worktree_name === 'wt-nested1');
    assert.ok(wtEntry, 'nested child repo worktree must join parent family');
    assert.equal(wtEntry.is_primary, false);
    assert.equal(wtEntry.nested_repo_name, 'nested-wt-repo');
    assert.equal(
      family.some((entry) => entry.worktree_name === 'wt-other1'),
      false,
      'unrelated repo worktree must stay out of parent family'
    );

    const board = listWorkspaceBoard(parent, {
      callerSessionId: 'sess-parent-1',
      currentHost: 'agy',
    });
    assert.deepEqual(board.jobs.map((j) => j.id).sort(), ['dsh-nested-wt-1', 'dsh-nested-wt-done']);
    const liveItem = board.jobs.find((j) => j.id === 'dsh-nested-wt-1');
    assert.equal(liveItem.worktree_name, 'wt-nested1');
    assert.equal(liveItem.caller_match, true);

    const detail = readBoardJobDetail(parent, 'dsh-nested-wt-1');
    assert.equal(detail.ok, true);
    assert.equal(detail.job_id, 'dsh-nested-wt-1');

    const archived = archiveWorkspaceJobs(parent, { ids: ['dsh-nested-wt-done'], archived: true });
    assert.deepEqual(archived.updated, ['dsh-nested-wt-done']);

    const deleted = await deleteWorkspaceJobs(parent, { ids: ['dsh-nested-wt-done'] });
    assert.deepEqual(deleted.deleted, ['dsh-nested-wt-done']);
    assert.deepEqual(
      readState(childWt.path).jobs.map((j) => j.id),
      ['dsh-nested-wt-1']
    );
  });
});
