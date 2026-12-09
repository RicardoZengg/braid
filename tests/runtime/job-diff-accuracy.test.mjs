import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { readJobWorkspaceDiff } from '../../src/job-manage.mjs';
import { updateState } from '../../src/job-store.mjs';
import { withTempWorkspace } from '../helpers/sidebar.mjs';

function git(repo, args) {
  execFileSync('git', args, { cwd: repo, stdio: 'ignore' });
}

function headSha(repo) {
  return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();
}

function addJob(repo, job) {
  updateState((state) => {
    state.jobs.push({
      target: 'codex',
      status: 'done',
      started_at: new Date(Date.now() - 60_000).toISOString(),
      finished_at: new Date().toISOString(),
      ...job,
    });
  }, repo);
}

async function withDiffRepo(fn) {
  await withTempWorkspace(async ({ repo }) => {
    git(repo, ['init', '-q']);
    git(repo, ['config', 'user.email', 'test@braid.local']);
    git(repo, ['config', 'user.name', 'Braid Test']);
    fs.writeFileSync(path.join(repo, 'tracked.txt'), 'v1\n', 'utf8');
    git(repo, ['add', 'tracked.txt']);
    git(repo, ['commit', '-q', '-m', 'init']);
    await fn({ repo, baseHead: headSha(repo) });
  });
}

test('a tracked file edited back to its base state never renders as `new file`', async () => {
  await withDiffRepo(async ({ repo, baseHead }) => {
    // The job touched the file and restored it: identical to base_head, still in the delta.
    fs.writeFileSync(path.join(repo, 'tracked.txt'), 'v2\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'tracked.txt'), 'v1\n', 'utf8');
    addJob(repo, {
      id: 'diff-restored',
      cwd: repo,
      base_head: baseHead,
      workspace_delta: ['M  tracked.txt'],
    });

    const res = readJobWorkspaceDiff(repo, 'diff-restored');
    assert.equal(res.ok, true);
    assert.deepEqual(res.files, ['tracked.txt']);
    assert.equal(res.diff, '');
    assert.equal(res.totals.files, 0);
    assert.equal(res.totals.added, 0);
    assert.equal(res.diff_scope, 'workspace_vs_base');
    assert.doesNotMatch(res.diff, /new file/u);
    assert.doesNotMatch(res.diff, /--- \/dev\/null/u);
  });
});

test('a really untracked text file still renders as `new file` with `+` lines', async () => {
  await withDiffRepo(async ({ repo, baseHead }) => {
    fs.writeFileSync(path.join(repo, 'fresh.txt'), 'hello\nworld\n', 'utf8');
    addJob(repo, {
      id: 'diff-untracked',
      cwd: repo,
      base_head: baseHead,
      workspace_delta: ['?? fresh.txt'],
    });

    const res = readJobWorkspaceDiff(repo, 'diff-untracked');
    assert.equal(res.ok, true);
    assert.match(res.diff, /diff --git a\/fresh\.txt b\/fresh\.txt/u);
    assert.match(res.diff, /^new file$/mu);
    assert.match(res.diff, /^\+\+\+ b\/fresh\.txt$/mu);
    assert.match(res.diff, /^\+hello$/mu);
    assert.match(res.diff, /^\+world$/mu);
    assert.equal(res.totals.files, 1);
    assert.equal(res.totals.added, 2);
    assert.equal(res.diff_scope, 'workspace_vs_base');
  });
});

test('a binary untracked file is skipped instead of polluting the patch', async () => {
  await withDiffRepo(async ({ repo, baseHead }) => {
    fs.writeFileSync(path.join(repo, 'blob.bin'), Buffer.from([0, 1, 2, 3]));
    addJob(repo, {
      id: 'diff-binary',
      cwd: repo,
      base_head: baseHead,
      workspace_delta: ['?? blob.bin'],
    });

    const res = readJobWorkspaceDiff(repo, 'diff-binary');
    assert.equal(res.ok, true);
    assert.equal(res.diff, '');
    assert.equal(res.totals.files, 0);
    assert.doesNotMatch(res.diff, /new file/u);
  });
});
