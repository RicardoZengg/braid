import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { readJobWorkspaceDiff } from '../../src/job-manage.mjs';
import { mergeDeltaEntries } from '../../src/job-worker.mjs';
import { normalizeWorkspaceDeltaPath, updateState } from '../../src/job-store.mjs';
import { withTempWorkspace } from '../helpers/sidebar.mjs';

function git(repo, args) {
  execFileSync('git', args, { cwd: repo, stdio: 'ignore' });
}

test('normalizeWorkspaceDeltaPath strips 1-column, 2-column, rename and revert prefixes', () => {
  const cases = [
    ['M src/app.mjs', 'src/app.mjs'],
    ['A src/new.mjs', 'src/new.mjs'],
    ['D src/old.mjs', 'src/old.mjs'],
    ['R a.mjs -> b.mjs', 'b.mjs'],
    ['reverted/cleaned foo.mjs', 'foo.mjs'],
    [' M src/spaced.mjs', 'src/spaced.mjs'],
    ['M README.md', 'README.md'],
    ['M  src/two-col.mjs', 'src/two-col.mjs'],
    ['MM src/both.mjs', 'src/both.mjs'],
    ['?? src/untracked.mjs', 'src/untracked.mjs'],
    ['R  old.mjs -> new.mjs', 'new.mjs'],
    ['A  "quoted path.mjs"', 'quoted path.mjs'],
    ['src/plain.mjs', 'src/plain.mjs'],
    ['中文笔记.md', '中文笔记.md'],
    ['M 中文笔记.md', '中文笔记.md'],
  ];
  for (const [raw, expected] of cases) {
    assert.equal(normalizeWorkspaceDeltaPath(raw), expected, `raw=${JSON.stringify(raw)}`);
  }
});

test('mergeDeltaEntries dedupes 1-column deltas against manifest paths', () => {
  const merged = mergeDeltaEntries(
    ['M README.md', 'M  src/app.mjs', 'reverted/cleaned src/old.mjs'],
    ['README.md', 'src/app.mjs', 'src/new.mjs']
  );
  assert.deepEqual(merged, [
    'M README.md',
    'M  src/app.mjs',
    'reverted/cleaned src/old.mjs',
    'M  src/new.mjs',
  ]);
});

test('readJobWorkspaceDiff resolves 1-column and CJK delta paths', async () => {
  await withTempWorkspace(async ({ repo }) => {
    git(repo, ['init', '-q']);
    git(repo, ['config', 'user.email', 'test@braid.local']);
    git(repo, ['config', 'user.name', 'Braid Test']);
    fs.writeFileSync(path.join(repo, 'README.md'), '# base\n', 'utf8');
    fs.writeFileSync(path.join(repo, '中文.md'), '初始\n', 'utf8');
    git(repo, ['add', 'README.md', '中文.md']);
    git(repo, ['commit', '-q', '-m', 'init']);

    fs.writeFileSync(path.join(repo, 'README.md'), '# base\nmore\n', 'utf8');
    fs.writeFileSync(path.join(repo, '中文.md'), '修改\n', 'utf8');

    const job = {
      id: 'delta-1col',
      target: 'codex',
      status: 'done',
      cwd: repo,
      started_at: new Date(Date.now() - 60_000).toISOString(),
      finished_at: new Date().toISOString(),
      workspace_delta: ['M README.md', 'M 中文.md'],
    };
    updateState((state) => state.jobs.push(job), repo);

    const res = readJobWorkspaceDiff(repo, job.id);
    assert.equal(res.ok, true);
    assert.deepEqual(res.files, ['README.md', '中文.md']);
    assert.match(res.diff, /diff --git a\/README\.md b\/README\.md/u);
    // `core.quotepath=false` keeps the CJK path literal instead of octal-escaping it.
    assert.match(res.diff, /diff --git a\/中文\.md b\/中文\.md/u);
    assert.ok(res.totals.files >= 2);
  });
});
