import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { computePorcelainDelta, gitPorcelain } from '../../src/envelope.mjs';
import { captureGitBaseline, collectGitFiles } from '../../src/flow/git-delta.mjs';
import { readJobWorkspaceDiff } from '../../src/job-manage.mjs';
import { mergeDeltaEntries } from '../../src/job-worker.mjs';
import { loadState, normalizeWorkspaceDeltaPath, updateState } from '../../src/job-store.mjs';
import { runBraidInHome, withTempWorkspace } from '../helpers/sidebar.mjs';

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

test('shared status preserves unborn HEAD, untracked names and non-repo results', async () => {
  await withTempWorkspace(({ repo, home }) => {
    const before = captureGitBaseline(repo);
    assert.equal(before.head, null);
    assert.equal(gitPorcelain(repo, before.statusMap), '');
    const file = process.platform === 'win32' ? '未跟踪 file.txt' : 'file -> "new"\nline';
    fs.writeFileSync(path.join(repo, file), 'new');
    const after = captureGitBaseline(repo);
    assert.equal(gitPorcelain(repo, after.statusMap), gitPorcelain(repo));
    const delta = computePorcelainDelta(before.statusMap, after.statusMap);
    assert.deepEqual(delta, [`?? ${JSON.stringify(file)}`]);
    assert.deepEqual(mergeDeltaEntries(delta, [file]).map(normalizeWorkspaceDeltaPath), [file]);
    assert.deepEqual(collectGitFiles(repo, before, after), [file]);
    const outside = captureGitBaseline(home);
    assert.equal(outside.head, null);
    assert.equal(gitPorcelain(home, outside.statusMap), null);
    assert.deepEqual(computePorcelainDelta(before.statusMap, outside.statusMap), []);
  });
});

test('quoted snapshot paths with literal arrows and newlines stay one entry', () => {
  const file = 'file -> "new"\nline';
  const delta = computePorcelainDelta(new Map(), new Map([[file, { status: '??' }]]));
  assert.equal(delta.join('\n').split('\n').length, 1);
  assert.deepEqual(mergeDeltaEntries(delta, [file]).map(normalizeWorkspaceDeltaPath), [file]);
});

test('worker scans once per phase and still detects edits to a dirty rename', async () => {
  await withTempWorkspace(async ({ repo, home }) => {
    git(repo, ['config', 'user.email', 'test@braid.local']);
    git(repo, ['config', 'user.name', 'Braid Test']);
    fs.writeFileSync(path.join(repo, 'old.txt'), 'before\n');
    git(repo, ['add', 'old.txt']);
    git(repo, ['commit', '-qm', 'init']);
    const file = '新 name.txt';
    git(repo, ['mv', 'old.txt', file]);
    fs.writeFileSync(path.join(repo, file), 'already edited\n');
    fs.writeFileSync(path.join(repo, 'leave alone.txt'), 'user edit\n');
    const trace = path.join(home, 'git.jsonl');
    const run = (args, env) => runBraidInHome(args, { cwd: repo, home, env });
    const sent = run(['send', '--to', 'agy', '--json', '--prompt', 'edit'], {
      GIT_TRACE2_EVENT: trace.replaceAll('\\', '/'),
      FAKE_AGY_TOUCH_FILE: file,
    });
    assert.equal(sent.code, 0, sent.stderr);
    const done = run(['wait', JSON.parse(sent.stdout).job_id, '--timeout', '30s']);
    assert.equal(done.code, 0, done.stderr);
    assert.match(done.stdout, /old\.txt -> "新 name\.txt"/u);
    const job = loadState(repo).jobs.at(-1);
    assert.deepEqual(job.workspace_delta.map(normalizeWorkspaceDeltaPath), [file]);
    const scans = fs
      .readFileSync(trace, 'utf8')
      .trim()
      .split('\n')
      .map(JSON.parse)
      .filter((entry) => entry.event === 'cmd_name' && entry.name === 'status');
    assert.equal(scans.length, 2);

    const verified = run([
      'send',
      '--to',
      'agy',
      '--json',
      '--prompt',
      'verify',
      '--verify',
      'git commit -qm verified --allow-empty',
    ]);
    assert.equal(verified.code, 0, verified.stderr);
    const result = run(['wait', JSON.parse(verified.stdout).job_id, '--timeout', '30s']);
    assert.equal(result.code, 0, result.stderr);
    const next = loadState(repo).jobs.at(-1);
    assert.equal(next.verification.ok, true);
    assert.notEqual(next.end_head, next.base_head);
    assert.equal(next.end_head, next.verification.git_head);
  });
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
