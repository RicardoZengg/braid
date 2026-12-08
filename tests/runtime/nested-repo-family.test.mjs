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
import { rmTree } from '../helpers/windows.mjs';

function initRepo(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const init = spawnSync('git', ['-c', 'core.fsmonitor=false', 'init', '-q'], {
    cwd: dir,
    encoding: 'utf8',
    windowsHide: true,
  });
  assert.equal(init.status, 0, init.stderr || 'git init failed');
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
