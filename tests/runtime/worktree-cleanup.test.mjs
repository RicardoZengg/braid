import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { executeControlAction } from '../helpers/native.mjs';
import { callTool } from '../helpers/mcp.mjs';
import { workspaceStateDir } from '../helpers/state.mjs';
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

// Replicate the native managed-worktree bucket layout so tests can seed fixtures
// without reaching into the retired JS backend.
function createManagedWorktreeForTest(repo, home, name) {
  const canonical = fs.realpathSync.native(repo);
  const slug =
    path
      .basename(canonical)
      .replace(/[^a-zA-Z0-9._-]+/gu, '-')
      .replace(/^-+|-+$/gu, '') || 'workspace';
  const digest = createHash('sha256').update(canonical).digest('hex').slice(0, 10);
  const bucket = path.join(home, 'worktrees', `${slug}-${digest}`);
  const wtPath = path.join(bucket, name);
  fs.mkdirSync(bucket, { recursive: true });
  const added = spawnSync('git', ['worktree', 'add', '-b', `braid/${name}`, wtPath, 'HEAD'], {
    cwd: canonical,
    encoding: 'utf8',
    windowsHide: true,
  });
  assert.equal(added.status, 0, added.stderr || added.stdout);
  return { name, path: wtPath, branch: `braid/${name}` };
}

function writeTrajectoryJobs(repo, jobs) {
  const stateDir = workspaceStateDir(repo);
  fs.writeFileSync(
    path.join(stateDir, 'state.json'),
    JSON.stringify({ workspace_root: repo, jobs })
  );
  return stateDir;
}

function listManagedNames(repo, home) {
  const res = runBraidInHome(['worktree', 'list', '--json'], { cwd: repo, home });
  assert.equal(res.code, 0, res.stderr);
  return JSON.parse(res.stdout).worktrees.map((entry) => entry.name);
}

test('BUG-19 cleanup removes a managed worktree and deletes its branch', async () => {
  await withTempWorkspace(async ({ repo, home }) => {
    initCommittedRepo(repo);
    const wt = createManagedWorktreeForTest(repo, home, 'self-wt');
    assert.ok(fs.existsSync(wt.path), 'worktree must be created');

    const res = runBraidInHome(['worktree', 'cleanup', 'self-wt', '--force', '--json'], {
      cwd: repo,
      home,
    });
    assert.equal(res.code, 0, res.stderr || res.stdout);
    const body = JSON.parse(res.stdout);
    assert.equal(body.ok, true, JSON.stringify(body));
    assert.equal(fs.existsSync(wt.path), false, 'worktree directory must be gone');
    assert.equal(body.branch_deleted, true, 'braid/<name> must not be left orphaned');
    assert.equal(git(repo, ['branch', '--list', 'braid/self-wt']), '');
    assert.equal(listManagedNames(repo, home).includes('self-wt'), false);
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
  await withTempWorkspace(async ({ repo, home }) => {
    initCommittedRepo(repo);
    const wt = createManagedWorktreeForTest(repo, home, 'dirty-wt');
    fs.writeFileSync(path.join(wt.path, 'dirty.txt'), 'uncommitted\n', 'utf8');

    const refused = await callTool('braid', 'braid_worktree', {
      cwd: repo,
      action: 'cleanup',
      name: 'dirty-wt',
    });
    assert.equal(refused.isError, true);
    const refusedText = refused.content.map((part) => part.text).join('\n');
    assert.match(refusedText, /uncommitted change/u);
    assert.ok(fs.existsSync(wt.path), 'dirty worktree must survive without force');

    const forced = await callTool('braid', 'braid_worktree', {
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
  await withTempWorkspace(async ({ repo, home }) => {
    initCommittedRepo(repo);
    const wt = createManagedWorktreeForTest(repo, home, 'busy-wt');
    writeTrajectoryJobs(repo, [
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
    ]);

    const refused = await callTool('braid', 'braid_worktree', {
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
  });
});

test('worktree:list returns an empty inventory for a repo without managed worktrees', async () => {
  await withTempWorkspace(async ({ repo }) => {
    initCommittedRepo(repo);
    const res = await executeControlAction({ action: 'worktree:list', workspace: repo });
    assert.equal(res.status, 200);
    assert.equal(res.body.ok, true);
    assert.deepEqual(res.body.worktrees, []);
    assert.ok(res.body.repo_root, 'single workspace lists its repo root');
  });
});

test('worktree:list correlates family jobs and merge commands for all scopes', async () => {
  await withTempWorkspace(async ({ repo, home }) => {
    initCommittedRepo(repo);
    const wt = createManagedWorktreeForTest(repo, home, 'inventory-wt');
    const stateDir = writeTrajectoryJobs(repo, [
      {
        id: 'done-inventory',
        target: 'codex',
        status: 'done',
        cwd: repo,
        started_at: '2026-12-06T01:00:00Z',
        finished_at: '2026-12-06T02:00:00Z',
        worktree_path: wt.path,
        worktree_name: wt.name,
      },
      {
        id: 'running-inventory',
        target: 'codex',
        status: 'running',
        cwd: repo,
        pid: process.pid,
        started_at: '2026-12-06T03:00:00Z',
        worktree_name: wt.name,
      },
    ]);
    const trajectoryId = path.basename(stateDir);

    for (const opts of [
      { action: 'worktree:list', workspace: repo },
      { action: 'worktree:list', payload: { trajectoryId } },
    ]) {
      const res = await executeControlAction(opts);
      assert.equal(res.status, 200, JSON.stringify(res.body));
      const item = res.body.worktrees.find((entry) => entry.name === 'inventory-wt');
      assert.ok(item, 'managed worktree must be listed');
      assert.equal(item.job_count, 2);
      assert.equal(item.running_count, 1);
      assert.deepEqual(item.running_job_ids, ['running-inventory']);
      assert.equal(item.latest_job_id, 'running-inventory');
      assert.equal(item.latest_job_status, 'running');
      assert.equal(item.latest_job_at, '2026-12-06T03:00:00Z');
      assert.equal(item.trajectory_id, trajectoryId);
      assert.equal(item.merge_diff_cmd, 'git diff HEAD...braid/inventory-wt');
      assert.equal(item.merge_cmd, 'git merge --no-ff braid/inventory-wt');
    }

    // A linked worktree also owns a trajectory dir; allWorkspaces must still dedupe its repo root.
    const wtStateDir = workspaceStateDir(wt.path);
    fs.writeFileSync(
      path.join(wtStateDir, 'state.json'),
      JSON.stringify({ workspace_root: wt.path, jobs: [] })
    );
    const all = await executeControlAction({
      action: 'worktree:list',
      payload: { allWorkspaces: true },
    });
    assert.equal(all.status, 200);
    assert.equal(all.body.ok, true);
    assert.equal(all.body.worktrees.length, 1);
    assert.equal(all.body.worktrees[0].name, 'inventory-wt');
    assert.ok(all.body.worktrees[0].repo_root);
  });
});

test('worktree:cleanup removes a clean non-active workspace worktree by trajectoryId', async () => {
  await withTempWorkspace(async ({ repo, home }) => {
    initCommittedRepo(repo);
    const wt = createManagedWorktreeForTest(repo, home, 'clean-nonactive');
    const stateDir = writeTrajectoryJobs(repo, []);
    const res = await executeControlAction({
      action: 'worktree:cleanup',
      payload: { name: wt.name, trajectoryId: path.basename(stateDir), force: false },
    });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.ok, true);
    assert.equal(fs.existsSync(wt.path), false);
  });
});

test('worktree:cleanup rejects dirty worktrees with 409 until force is explicit', async () => {
  await withTempWorkspace(async ({ repo, home }) => {
    initCommittedRepo(repo);
    const wt = createManagedWorktreeForTest(repo, home, 'dirty-action');
    fs.writeFileSync(path.join(wt.path, 'dirty.txt'), 'uncommitted\n', 'utf8');

    const refused = await executeControlAction({
      action: 'worktree:cleanup',
      workspace: repo,
      payload: { name: wt.name, force: false },
    });
    assert.equal(refused.status, 409);
    assert.equal(refused.body.dirty, true);
    assert.ok(fs.existsSync(wt.path));

    const forced = await executeControlAction({
      action: 'worktree:cleanup',
      workspace: repo,
      payload: { name: wt.name, force: true },
    });
    assert.equal(forced.status, 200, JSON.stringify(forced.body));
    assert.equal(fs.existsSync(wt.path), false);
  });
});

test('worktree:cleanup blocks running jobs with 409 even when force is sent', async () => {
  await withTempWorkspace(async ({ repo, home }) => {
    initCommittedRepo(repo);
    const wt = createManagedWorktreeForTest(repo, home, 'busy-action');
    writeTrajectoryJobs(repo, [
      {
        id: 'running-action',
        target: 'codex',
        status: 'running',
        cwd: repo,
        pid: process.pid,
        started_at: new Date().toISOString(),
        worktree_path: wt.path,
        worktree_name: wt.name,
      },
    ]);

    const res = await executeControlAction({
      action: 'worktree:cleanup',
      workspace: repo,
      payload: { name: wt.name, force: true },
    });
    assert.equal(res.status, 409);
    assert.equal(res.body.ok, false);
    assert.deepEqual(res.body.active_jobs, ['running-action']);
    assert.ok(fs.existsSync(wt.path), 'running worktree must survive forced cleanup');
  });
});
