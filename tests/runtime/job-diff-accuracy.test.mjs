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

function gitOut(repo, args) {
  return execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
}

function headSha(repo) {
  return gitOut(repo, ['rev-parse', 'HEAD']);
}

function writeFile(repo, relPath, content) {
  const abs = path.join(repo, relPath);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content, 'utf8');
}

function commitAll(repo, message) {
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-q', '-m', message]);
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

function initRepo(repo) {
  git(repo, ['init', '-q']);
  git(repo, ['symbolic-ref', 'HEAD', 'refs/heads/main']);
  git(repo, ['config', 'user.email', 'test@braid.local']);
  git(repo, ['config', 'user.name', 'Braid Test']);
}

async function withDiffRepo(fn) {
  await withTempWorkspace(async ({ repo }) => {
    initRepo(repo);
    writeFile(repo, 'tracked.txt', 'v1\n');
    writeFile(repo, 'existing.txt', 'keep\n');
    commitAll(repo, 'init');
    await fn({ repo, baseHead: headSha(repo) });
  });
}

test('workspace mode keeps the legacy staged + unstaged + untracked preview', async () => {
  await withDiffRepo(async ({ repo }) => {
    writeFile(repo, 'staged.txt', 'base\n');
    git(repo, ['add', 'staged.txt']);
    git(repo, ['commit', '-q', '-m', 'add staged base']);
    writeFile(repo, 'staged.txt', 'staged change\n');
    git(repo, ['add', 'staged.txt']);
    writeFile(repo, 'tracked.txt', 'unstaged change\n');
    writeFile(repo, 'fresh.txt', 'hello\nworld\n');
    const workspaceBase = headSha(repo);
    addJob(repo, {
      id: 'diff-workspace',
      cwd: repo,
      base_head: workspaceBase,
      workspace_delta: ['M  staged.txt', 'M  tracked.txt', '?? fresh.txt'],
    });

    const byDefault = readJobWorkspaceDiff(repo, 'diff-workspace');
    const explicit = readJobWorkspaceDiff(repo, 'diff-workspace', { mode: 'workspace' });
    const unknown = readJobWorkspaceDiff(repo, 'diff-workspace', { mode: 'bogus' });
    for (const res of [byDefault, explicit, unknown]) {
      assert.equal(res.ok, true);
      assert.equal(res.diff_mode, 'workspace');
      assert.equal(res.diff_scope, 'workspace_vs_base');
      assert.equal(res.end_head, null);
      assert.deepEqual(res.files, ['staged.txt', 'tracked.txt', 'fresh.txt']);
      assert.match(res.diff, /^\+\+\+ b\/staged\.txt$/mu);
      assert.match(res.diff, /^\+\+\+ b\/tracked\.txt$/mu);
      assert.match(res.diff, /^new file$/mu);
      assert.match(res.diff, /^\+hello$/mu);
    }
    assert.equal(byDefault.diff, explicit.diff);
    assert.equal(byDefault.diff, unknown.diff);
    assert.deepEqual(byDefault.totals, { files: 3, added: 4, removed: 2 });
  });
});

test('branch mode shows the full repository diff from merge-base plus working tree', async () => {
  await withDiffRepo(async ({ repo }) => {
    const mainHead = headSha(repo);
    git(repo, ['checkout', '-q', '-b', 'feature']);
    writeFile(repo, 'feature.txt', 'feature\n');
    writeFile(repo, 'tracked.txt', 'committed change\n');
    commitAll(repo, 'feature work');
    const endHead = headSha(repo);

    // Unstaged + staged + untracked workspace changes must also join the branch baseline.
    writeFile(repo, 'tracked.txt', 'unstaged change\n');
    writeFile(repo, 'staged.txt', 'staged change\n');
    git(repo, ['add', 'staged.txt']);
    writeFile(repo, 'untracked.txt', 'untracked\n');
    writeFile(repo, '说明.txt', '中文\n');
    addJob(repo, {
      id: 'diff-branch',
      cwd: repo,
      branch: 'feature',
      base_head: endHead,
      // The job candidate list is deliberately unrelated: branch mode must not filter by it.
      workspace_delta: ['M  existing.txt'],
    });

    const res = readJobWorkspaceDiff(repo, 'diff-branch', { mode: 'branch' });
    assert.equal(res.ok, true);
    assert.equal(res.diff_mode, 'branch');
    assert.equal(res.diff_scope, 'branch_vs_merge_base');
    assert.equal(res.is_git, true);
    assert.equal(res.base_ref, 'main');
    assert.equal(res.merge_base, mainHead);
    assert.equal(res.base_head, mainHead);
    for (const file of ['feature.txt', 'tracked.txt', 'staged.txt', 'untracked.txt', '说明.txt']) {
      assert.ok(res.files.includes(file), `expected branch diff to include ${file}`);
      assert.match(res.diff, new RegExp(`diff --git a/${file} b/${file}`, 'u'));
    }
    assert.ok(
      !res.files.includes('existing.txt'),
      'job candidate list must not constrain branch mode'
    );
    assert.match(res.diff, /^new file$/mu);
    assert.match(res.diff, /\+中文/mu);
    assert.ok(res.totals.files >= 5);
  });
});

test('branch mode returns no_base_branch when only HEAD itself can be a baseline', async () => {
  await withDiffRepo(async ({ repo, baseHead }) => {
    addJob(repo, { id: 'diff-no-branch-base', cwd: repo, base_head: baseHead });
    const res = readJobWorkspaceDiff(repo, 'diff-no-branch-base', { mode: 'branch' });
    assert.equal(res.ok, true);
    assert.equal(res.diff_mode, 'branch');
    assert.equal(res.diff_scope, 'branch_vs_merge_base');
    assert.equal(res.is_git, true);
    assert.equal(res.base_ref, null);
    assert.equal(res.merge_base, null);
    assert.equal(res.base_head, null);
    assert.equal(res.unavailable_reason, 'no_base_branch');
    assert.equal(res.diff, '');
    assert.deepEqual(res.files, []);
    assert.deepEqual(res.file_stats, []);
    assert.deepEqual(res.totals, { files: 0, added: 0, removed: 0 });
    assert.equal(res.truncated, false);
  });
});

test('turn mode attributes isolated worktrees and shows only the commit range', async () => {
  await withDiffRepo(async ({ repo, baseHead }) => {
    git(repo, ['checkout', '-q', '-b', 'feature']);
    writeFile(repo, 'committed.txt', 'committed\n');
    commitAll(repo, 'feature commit');
    const endHead = headSha(repo);
    writeFile(repo, 'dirty.txt', 'uncommitted\n');
    addJob(repo, {
      id: 'diff-turn-isolated',
      cwd: repo,
      base_head: baseHead,
      end_head: endHead,
      worktree_path: path.join(repo, '..', 'isolated-worktree'),
    });

    const res = readJobWorkspaceDiff(repo, 'diff-turn-isolated', { mode: 'turn' });
    assert.equal(res.ok, true);
    assert.equal(res.diff_mode, 'turn');
    assert.equal(res.diff_scope, 'turn_commit_range');
    assert.equal(res.base_head, baseHead);
    assert.equal(res.end_head, endHead);
    assert.equal(res.shared_workspace, false);
    assert.equal(res.attribution, 'isolated_worktree');
    assert.deepEqual(res.files, ['committed.txt']);
    assert.match(res.diff, /\+committed/mu);
    assert.doesNotMatch(res.diff, /dirty\.txt/u);
  });
});

test('turn mode flags shared workspaces and excludes later commits', async () => {
  await withDiffRepo(async ({ repo, baseHead }) => {
    git(repo, ['checkout', '-q', '-b', 'feature']);
    writeFile(repo, 'job.txt', 'job commit\n');
    commitAll(repo, 'job commit');
    const endHead = headSha(repo);
    writeFile(repo, 'concurrent.txt', 'concurrent commit\n');
    commitAll(repo, 'concurrent commit');
    addJob(repo, { id: 'diff-turn-shared', cwd: repo, base_head: baseHead, end_head: endHead });

    const res = readJobWorkspaceDiff(repo, 'diff-turn-shared', { mode: 'turn' });
    assert.equal(res.ok, true);
    assert.equal(res.diff_mode, 'turn');
    assert.equal(res.shared_workspace, true);
    assert.equal(res.attribution, 'shared_workspace_range');
    assert.match(res.diff, /\+job commit/mu);
    assert.doesNotMatch(res.diff, /concurrent\.txt/u);
  });
});

test('turn mode reports missing, GC-able and empty commit ranges honestly', async () => {
  await withDiffRepo(async ({ repo, baseHead }) => {
    addJob(repo, { id: 'diff-turn-missing', cwd: repo, base_head: baseHead });
    const missing = readJobWorkspaceDiff(repo, 'diff-turn-missing', { mode: 'turn' });
    assert.equal(missing.unavailable_reason, 'missing_commit_range');
    assert.equal(missing.end_head, null);

    addJob(repo, {
      id: 'diff-turn-gone',
      cwd: repo,
      base_head: baseHead,
      end_head: 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef',
    });
    const gone = readJobWorkspaceDiff(repo, 'diff-turn-gone', { mode: 'turn' });
    assert.equal(gone.unavailable_reason, 'commit_not_found');

    addJob(repo, { id: 'diff-turn-same', cwd: repo, base_head: baseHead, end_head: baseHead });
    const same = readJobWorkspaceDiff(repo, 'diff-turn-same', { mode: 'turn' });
    assert.equal(same.unavailable_reason, 'no_commits_in_turn');
    assert.equal(same.diff, '');
    assert.deepEqual(same.files, []);
    assert.deepEqual(same.file_stats, []);
    assert.deepEqual(same.totals, { files: 0, added: 0, removed: 0 });
    assert.equal(same.truncated, false);
  });
});

test('CJK paths and >600-line diffs stay intact in workspace mode', async () => {
  await withDiffRepo(async ({ repo, baseHead }) => {
    writeFile(repo, '文档/说明.txt', '第一行\n第二行\n');
    const large = Array.from({ length: 720 }, (_, i) => `line ${i + 1}`).join('\n');
    writeFile(repo, 'large.txt', `${large}\n`);
    addJob(repo, {
      id: 'diff-cjk-large',
      cwd: repo,
      base_head: baseHead,
      workspace_delta: ['?? 文档/说明.txt', 'M  large.txt'],
    });

    const res = readJobWorkspaceDiff(repo, 'diff-cjk-large');
    assert.equal(res.ok, true);
    assert.equal(res.diff_mode, 'workspace');
    assert.ok(res.files.includes('文档/说明.txt'));
    assert.ok(res.files.includes('large.txt'));
    assert.match(res.diff, /diff --git a\/文档\/说明\.txt b\/文档\/说明\.txt/u);
    assert.match(res.diff, /第三行|第一行/u);
    assert.ok(res.diff.split(/\r?\n/u).length > 600, 'expected a >600-line diff payload');
    assert.ok(res.totals.added > 600);
    assert.equal(res.truncated, false);
  });
});

test('a tracked file edited back to its base state never renders as `new file`', async () => {
  await withDiffRepo(async ({ repo, baseHead }) => {
    // The job touched the file and restored it: identical to base_head, still in the delta.
    writeFile(repo, 'tracked.txt', 'v2\n');
    writeFile(repo, 'tracked.txt', 'v1\n');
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
    writeFile(repo, 'fresh.txt', 'hello\nworld\n');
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
