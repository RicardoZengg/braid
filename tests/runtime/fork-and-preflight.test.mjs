import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { executeControlAction, listWorkspaceBoard } from '../helpers/native.mjs';
import { callTool, appTools, rpcSync } from '../helpers/mcp.mjs';
import { workspaceStateDir } from '../helpers/state.mjs';
import { recoveryTarget, runBraidInHome, withTempWorkspace } from '../helpers/sidebar.mjs';

const SECRET = 'ghp_' + 'b'.repeat(24);

function git(cwd, args, env = null) {
  const res = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    env: env ? { ...process.env, ...env } : process.env,
  });
  assert.equal(res.status, 0, res.stderr || `git ${args.join(' ')} failed`);
  return res.stdout.trim();
}

function initRepo(repo) {
  git(repo, ['symbolic-ref', 'HEAD', 'refs/heads/main']);
  git(repo, ['config', 'user.email', 'test@braid.local']);
  git(repo, ['config', 'user.name', 'Braid Test']);
  fs.writeFileSync(path.join(repo, 'README.md'), '# fork test\n');
  git(repo, ['add', 'README.md']);
  git(repo, ['commit', '-q', '-m', 'init']);
  return git(repo, ['rev-parse', 'HEAD']);
}

function commitFile(cwd, file, content, message, env = null) {
  fs.writeFileSync(path.join(cwd, file), content);
  git(cwd, ['add', '-A']);
  git(cwd, ['commit', '-q', '-m', message], env);
  return git(cwd, ['rev-parse', 'HEAD']);
}

function createManagedWorktreeForTest(repo, home, name, baseCommit = 'HEAD') {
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
  const added = spawnSync('git', ['worktree', 'add', '-b', `braid/${name}`, wtPath, baseCommit], {
    cwd: canonical,
    encoding: 'utf8',
    windowsHide: true,
  });
  assert.equal(added.status, 0, added.stderr || added.stdout);
  return { name, path: wtPath, branch: `braid/${name}` };
}

function preflight(repo, home, name, extra = []) {
  const res = runBraidInHome(['worktree', 'preflight', name, '--json', ...extra], {
    cwd: repo,
    home,
  });
  return { res, body: JSON.parse(res.stdout) };
}

function listWorktrees(repo, home) {
  const res = runBraidInHome(['worktree', 'list', '--json'], { cwd: repo, home });
  assert.equal(res.code, 0, res.stderr);
  return JSON.parse(res.stdout).worktrees;
}

function writeState(repo, jobs) {
  const stateDir = workspaceStateDir(repo);
  const file = path.join(stateDir, 'state.json');
  let state = { workspace_root: repo, jobs: [] };
  if (fs.existsSync(file)) {
    try {
      state = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {}
  }
  state.workspace_root = repo;
  state.jobs = [...(Array.isArray(state.jobs) ? state.jobs : []), ...jobs];
  fs.writeFileSync(file, JSON.stringify(state, null, 2));
  return stateDir;
}

function readState(repo) {
  const file = path.join(workspaceStateDir(repo), 'state.json');
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function makeFinishedJob(repo, id, overrides = {}) {
  const jobsDir = path.join(workspaceStateDir(repo), 'jobs');
  fs.mkdirSync(jobsDir, { recursive: true });
  const resultFile = path.join(jobsDir, `${id}.result.md`);
  fs.writeFileSync(resultFile, `Finished work token ${SECRET}\n\n- M  src/a.mjs\n`);
  const now = Date.now();
  return {
    id,
    target: 'agy',
    status: 'done',
    cwd: repo,
    readonly: false,
    permissions: 'restricted',
    model: 'gemini-4-neon',
    effort: 'high',
    caller_host: 'cli',
    started_at: new Date(now - 60_000).toISOString(),
    finished_at: new Date(now).toISOString(),
    prompt_preview: 'Investigate fork evidence',
    result_file: resultFile,
    workspace_delta: ['M  src/a.mjs'],
    verify_cmd: 'npm test',
    verification: { ok: true, command: 'npm test', exit_code: 0 },
    ...overrides,
  };
}

function waitJob(home, cwd, id) {
  const res = runBraidInHome(['wait', id, '--timeout', '20s'], { cwd, home });
  assert.equal(res.code, 0, res.stderr || res.stdout);
  return res;
}

test('braid fork launches cross-target and same-target jobs as independent threads', async () => {
  await withTempWorkspace(async ({ repo, home }) => {
    initRepo(repo);
    const source = makeFinishedJob(repo, 'agy-source-fork');
    writeState(repo, [source]);

    const cross = runBraidInHome(['fork', source.id, '--to', 'codex', '--json'], {
      cwd: repo,
      home,
    });
    assert.equal(cross.code, 0, cross.stderr);
    const crossBody = JSON.parse(cross.stdout);
    assert.equal(crossBody.ok, true);
    assert.equal(crossBody.forked_from, source.id);
    assert.equal(crossBody.from_target, 'agy');
    assert.equal(crossBody.target, 'codex');
    assert.match(crossBody.job_id, /^codex-/u);
    const stateAfterCross = readState(repo);
    const crossRec = stateAfterCross.jobs.find((j) => j.id === crossBody.job_id);
    assert.equal(crossRec.forked_from, source.id);
    assert.equal(crossRec.continued_from, undefined);
    assert.equal(crossRec.handed_off_from, undefined);
    assert.equal(crossRec.conversation_id, null);
    assert.notEqual(crossRec.thread_id, source.id);
    assert.equal(crossRec.permissions, 'restricted');
    const crossSpec = JSON.parse(fs.readFileSync(crossRec.spec_file, 'utf8'));
    assert.match(crossSpec.prompt, /\[braid fork — independent new thread/u);
    assert.match(crossSpec.prompt, /Verification: PASS — npm test/u);
    assert.match(crossSpec.prompt, /\[REDACTED:GITHUB_TOKEN\]/u);
    assert.equal(crossSpec.prompt.includes(SECRET), false, 'fork prompt must be redacted');
    assert.equal(crossSpec.conversation_id, null, 'fork must not replay a native thread');
    waitJob(home, repo, crossBody.job_id);

    const same = runBraidInHome(['fork', source.id, '--json'], { cwd: repo, home });
    assert.equal(same.code, 0, same.stderr);
    const sameBody = JSON.parse(same.stdout);
    assert.equal(sameBody.ok, true);
    assert.equal(sameBody.target, 'agy');
    assert.equal(sameBody.forked_from, source.id);
    waitJob(home, repo, sameBody.job_id);

    const board = listWorkspaceBoard(repo);
    const threads = board.session_tree.sessions.flatMap((sess) => sess.threads);
    const sourceThread = threads.find((th) => th.turn_ids.includes(source.id));
    const crossThread = threads.find((th) => th.turn_ids.includes(crossBody.job_id));
    const sameThread = threads.find((th) => th.turn_ids.includes(sameBody.job_id));
    assert.ok(sourceThread && crossThread && sameThread);
    assert.notEqual(sourceThread.thread_key, crossThread.thread_key);
    assert.notEqual(sourceThread.thread_key, sameThread.thread_key);
    assert.deepEqual(sourceThread.turn_ids, [source.id]);
    assert.equal(crossThread.turn_ids.includes(source.id), false);
    assert.equal(sameThread.turn_ids.includes(source.id), false);
  });
});

test('braid fork rejects a running source job via CLI and control action', async () => {
  await withTempWorkspace(async ({ repo, home }) => {
    initRepo(repo);
    const running = makeFinishedJob(repo, 'codex-running-fork', {
      status: 'running',
      pid: process.pid,
      worker_identity: { pid: process.pid },
      target: 'codex',
      finished_at: null,
      started_at: new Date().toISOString(),
    });
    writeState(repo, [running]);
    const before = readState(repo).jobs.length;
    const res = runBraidInHome(['fork', running.id, '--json'], { cwd: repo, home });
    assert.notEqual(res.code, 0);
    assert.match(res.stderr, /still running/u);
    assert.equal(readState(repo).jobs.length, before, 'rejected fork must not launch a job');

    const ctl = await executeControlAction({
      action: 'fork',
      workspace: repo,
      payload: { id: running.id, ...recoveryTarget(listWorkspaceBoard(repo).jobs[0]) },
    });
    assert.equal(ctl.ok, false);
    assert.equal(ctl.status, 409);
    // The recovery gate refuses a live worker rather than launching a fork; without a
    // real OS process birth stamp it reports worker_unverified instead of "still running".
    assert.match(ctl.body.error, /still running|worker_unverified|unverified/u);
  });
});

test('braid fork --worktree inherits base commit and rejects bad commits', async () => {
  await withTempWorkspace(async ({ repo, home }) => {
    const shaBase = initRepo(repo);
    const shaEnd = commitFile(repo, 'feature.txt', 'v2\n', 'second commit');
    const source = makeFinishedJob(repo, 'codex-worktree-fork', {
      target: 'codex',
      base_head: shaBase,
      end_head: shaEnd,
    });
    writeState(repo, [source]);

    const inherited = runBraidInHome(
      ['fork', source.id, '--to', 'codex', '--worktree', 'fork-wt', '--json'],
      { cwd: repo, home }
    );
    assert.equal(inherited.code, 0, inherited.stderr);
    const inheritedBody = JSON.parse(inherited.stdout);
    assert.equal(inheritedBody.worktree_base_commit, shaEnd);
    const wtRec = readState(inheritedBody.worktree_path).jobs.find(
      (j) => j.id === inheritedBody.job_id
    );
    assert.equal(wtRec.forked_from, source.id);
    assert.equal(wtRec.worktree_base_commit, shaEnd);
    assert.equal(wtRec.worktree_name, 'fork-wt');
    assert.equal(wtRec.worktree_branch, 'braid/fork-wt');
    assert.ok(fs.existsSync(wtRec.worktree_path));
    assert.equal(git(repo, ['rev-parse', 'braid/fork-wt']), shaEnd);
    waitJob(home, wtRec.worktree_path, inheritedBody.job_id);

    const explicit = runBraidInHome(
      [
        'fork',
        source.id,
        '--to',
        'codex',
        '--worktree',
        'explicit-wt',
        '--base-commit',
        shaBase,
        '--json',
      ],
      { cwd: repo, home }
    );
    assert.equal(explicit.code, 0, explicit.stderr);
    const explicitBody = JSON.parse(explicit.stdout);
    assert.equal(explicitBody.worktree_base_commit, shaBase);
    assert.equal(git(repo, ['rev-parse', 'braid/explicit-wt']), shaBase);
    const explicitRec = readState(explicitBody.worktree_path).jobs.find(
      (j) => j.id === explicitBody.job_id
    );
    waitJob(home, explicitRec.worktree_path, explicitBody.job_id);

    const invalid = runBraidInHome(
      [
        'fork',
        source.id,
        '--to',
        'codex',
        '--worktree',
        'bad-wt',
        '--base-commit',
        'deadbeefdeadbeef',
        '--json',
      ],
      { cwd: repo, home }
    );
    assert.notEqual(invalid.code, 0);
    assert.match(invalid.stderr, /base-commit|not resolvable/iu);
    assert.equal(git(repo, ['branch', '--list', 'braid/bad-wt']), '');
    assert.equal(
      listWorktrees(repo, home).some((item) => item.name === 'bad-wt'),
      false
    );
  });
});

test('preflight separates commit-tree cleanliness from dirty working-tree state', async () => {
  await withTempWorkspace(async ({ repo, home }) => {
    const shaBase = initRepo(repo);
    const clean = createManagedWorktreeForTest(repo, home, 'wt-clean', shaBase);
    commitFile(clean.path, 'feature.txt', 'feature\n', 'add feature');
    const merged = createManagedWorktreeForTest(repo, home, 'wt-merged', shaBase);
    const old = createManagedWorktreeForTest(repo, home, 'wt-old', shaBase);
    commitFile(old.path, 'old.txt', 'old\n', 'old work', {
      GIT_AUTHOR_DATE: '2020-01-01T00:00:00Z',
      GIT_COMMITTER_DATE: '2020-01-01T00:00:00Z',
    });
    commitFile(repo, 'main.txt', 'main\n', 'main change');

    const initial = preflight(repo, home, 'wt-clean').body;
    assert.equal(initial.ok, true);
    assert.equal(initial.status, 'clean');
    assert.deepEqual(initial.conflicts, []);
    assert.equal(initial.dirty, false);
    assert.equal(initial.dirty_count, 0);
    assert.match(initial.note, /moves no refs/u);
    assert.match(initial.note, /object database/u);

    fs.writeFileSync(path.join(clean.path, 'staged.txt'), 'staged\n');
    git(clean.path, ['add', 'staged.txt']);
    fs.writeFileSync(path.join(clean.path, 'feature.txt'), 'modified\n');
    fs.writeFileSync(path.join(clean.path, 'untracked.txt'), 'untracked\n');
    const dirtyPreflight = preflight(repo, home, 'wt-clean').body;
    assert.equal(dirtyPreflight.ok, true);
    assert.equal(dirtyPreflight.status, 'clean', 'commit-tree result stays clean');
    assert.equal(dirtyPreflight.dirty, true, 'working-tree dirtiness is reported separately');
    assert.equal(dirtyPreflight.dirty_count, 3);
    assert.ok(dirtyPreflight.dirty_files.includes('feature.txt'));
    assert.ok(dirtyPreflight.dirty_files.includes('staged.txt'));
    assert.ok(dirtyPreflight.dirty_files.includes('untracked.txt'));
    assert.deepEqual(dirtyPreflight.dirty_breakdown.staged, ['staged.txt']);
    assert.deepEqual(dirtyPreflight.dirty_breakdown.unstaged, ['feature.txt']);
    assert.deepEqual(dirtyPreflight.dirty_breakdown.untracked, ['untracked.txt']);

    const listed = listWorktrees(repo, home);
    const mergedItem = listed.find((item) => item.name === merged.name);
    const cleanItem = listed.find((item) => item.name === clean.name);
    const oldItem = listed.find((item) => item.name === old.name);
    assert.equal(mergedItem.merged_into_head, true);
    assert.equal(cleanItem.merged_into_head, false);
    assert.equal(typeof cleanItem.idle_days, 'number');
    assert.equal(typeof oldItem.merged_into_head, 'boolean');
    assert.ok(oldItem.idle_days >= 7, `expected old worktree idle, got ${oldItem.idle_days}`);
  });
});

test('preflight reports conflicts and detached HEAD', async () => {
  await withTempWorkspace(async ({ repo, home }) => {
    const shaBase = initRepo(repo);
    const mainBranch = git(repo, ['rev-parse', '--abbrev-ref', 'HEAD']);
    fs.writeFileSync(path.join(repo, 'shared.txt'), 'base\n');
    git(repo, ['add', 'shared.txt']);
    git(repo, ['commit', '-q', '-m', 'add shared']);
    const base = git(repo, ['rev-parse', 'HEAD']);
    assert.ok(shaBase);
    const wt = createManagedWorktreeForTest(repo, home, 'wt-conflict', base);
    commitFile(wt.path, 'shared.txt', 'worktree\n', 'worktree side');
    commitFile(repo, 'shared.txt', 'main\n', 'main side');

    const conflict = preflight(repo, home, 'wt-conflict').body;
    assert.equal(conflict.ok, true);
    assert.equal(conflict.status, 'conflict');
    assert.ok(conflict.conflicts.includes('shared.txt'), JSON.stringify(conflict.conflicts));
    assert.equal(conflict.dirty, false);
    assert.equal(conflict.target_ref, mainBranch);

    git(repo, ['checkout', '-q', '--detach', 'HEAD']);
    const detached = preflight(repo, home, 'wt-conflict').body;
    assert.equal(detached.ok, true);
    assert.equal(detached.status, 'unavailable');
    assert.equal(detached.reason, 'detached_head_requires_target_ref');
    assert.equal(detached.target_ref, null);
    assert.deepEqual(detached.conflicts, []);
    const explicit = preflight(repo, home, 'wt-conflict', ['--target', mainBranch]).body;
    assert.equal(explicit.status, 'conflict');
    assert.equal(explicit.target_ref, mainBranch);
    assert.ok(explicit.target_head);
    git(repo, ['checkout', '-q', mainBranch]);
  });
});

test('worktree delivery summary is redacted with verify evidence', async () => {
  await withTempWorkspace(async ({ repo, home }) => {
    const shaBase = initRepo(repo);
    const mainBranch = git(repo, ['rev-parse', '--abbrev-ref', 'HEAD']);
    const wt = createManagedWorktreeForTest(repo, home, 'wt-summary', shaBase);
    commitFile(wt.path, 'feature.txt', 'summary feature\n', 'add summary feature');
    commitFile(repo, 'main.txt', 'main\n', 'advance main');
    fs.writeFileSync(path.join(wt.path, 'untracked.txt'), 'dirty\n');
    const job = makeFinishedJob(repo, 'codex-summary-job', {
      target: 'codex',
      worktree_path: wt.path,
      worktree_name: wt.name,
      worktree_branch: wt.branch,
      verify_cmd: `npm test && echo ${SECRET}`,
      verification: {
        ok: true,
        command: `npm test && echo ${SECRET}`,
        exit_code: 0,
      },
      finished_at: new Date().toISOString(),
    });
    writeState(repo, [job]);

    const before = readState(repo);
    const res = await executeControlAction({
      action: 'worktree:preflight',
      workspace: repo,
      payload: { name: wt.name, target_ref: mainBranch },
    });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.preflight.status, 'clean');
    assert.equal(res.body.preflight.dirty, true);
    assert.equal(res.body.delivery_summary.job_id, job.id);
    assert.match(res.body.summary, /Worktree Delivery Summary/u);
    assert.match(res.body.summary, /braid\/wt-summary/u);
    assert.match(res.body.summary, /add summary feature/u);
    assert.match(res.body.summary, /feature\.txt/u);
    assert.match(res.body.summary, /Commit-tree preflight: clean/u);
    assert.match(res.body.summary, /Working tree: dirty/u);
    assert.match(res.body.summary, /PASS/u);
    assert.match(res.body.summary, /\[REDACTED:GITHUB_TOKEN\]/u);
    assert.equal(res.body.summary.includes(SECRET), false, 'delivery summary must be redacted');
    assert.match(res.body.summary, /object database/u);
    assert.deepEqual(readState(repo), before);
    assert.equal(fs.readFileSync(path.join(wt.path, 'untracked.txt'), 'utf8'), 'dirty\n');

    const inv = await executeControlAction({ action: 'worktree:list', workspace: repo });
    assert.equal(inv.status, 200);
    const item = inv.body.worktrees.find((entry) => entry.name === wt.name);
    assert.equal(typeof item.merged_into_head, 'boolean');
    assert.equal(typeof item.idle_days, 'number');
  });
});

test('MCP braid_worktree preflight stays within schema budget and matches the CLI', async () => {
  await withTempWorkspace(async ({ repo, home }) => {
    const shaBase = initRepo(repo);
    const wt = createManagedWorktreeForTest(repo, home, 'wt-mcp', shaBase);
    // One-edge ancestry (worktree ahead of an unchanged main) lets the pure-Rust MCP
    // reader resolve "clean" without shelling out to git merge-tree.
    commitFile(wt.path, 'mcp.txt', 'mcp\n', 'mcp commit');

    const cli = runBraidInHome(['worktree', 'preflight', wt.name, '--json'], { cwd: repo, home });
    assert.equal(cli.code, 0, cli.stderr);
    const cliJson = JSON.parse(cli.stdout);
    assert.equal(cliJson.status, 'clean');

    const toolRes = await callTool('braid', 'braid_worktree', {
      cwd: repo,
      action: 'preflight',
      name: wt.name,
    });
    assert.equal(toolRes.isError, false);
    assert.equal(JSON.parse(toolRes.content[0].text).status, 'clean');

    const tools = rpcSync('tools/list', {}).tools;
    const appToolList = appTools();
    const bytes = Buffer.byteLength(JSON.stringify(tools));
    const appBytes = Buffer.byteLength(JSON.stringify(appToolList));
    assert.ok(bytes <= 7800, `tools ${bytes} bytes must stay <= 7800`);
    assert.ok(appBytes <= 7800, `appTools ${appBytes} bytes must stay <= 7800`);
    const tool = tools.find((entry) => entry.name === 'braid_worktree');
    assert.deepEqual(tool.inputSchema.properties.action.enum, ['list', 'cleanup', 'preflight']);
    assert.equal(tool.inputSchema.properties.target_ref.type, 'string');
  });
});

test('preflight refuses out-of-bucket paths and cross-family workspaces', async () => {
  await withTempWorkspace(async ({ repo: repoA, home }) => {
    const repoB = path.join(path.dirname(repoA), 'other-repo-b');
    fs.mkdirSync(repoB, { recursive: true });
    try {
      initRepo(repoA);
      git(repoB, ['init']);
      const shaB = initRepo(repoB);
      fs.writeFileSync(path.join(repoB, 'secret-untracked.txt'), 'private\n');
      const wtB = createManagedWorktreeForTest(repoB, home, 'wt-b-only', shaB);
      commitFile(wtB.path, 'b.txt', 'b\n', 'b commit');

      // Out-of-bucket path must not inspect or leak dirty files.
      const outside = preflight(repoA, home, repoB).body;
      assert.equal(outside.ok, false);
      assert.equal(outside.reason, 'worktree_outside_managed_bucket');
      assert.equal(outside.dirty, false);
      assert.equal(outside.dirty_count, 0);
      assert.deepEqual(outside.dirty_files, []);

      // Blocker 2 regression: payload.repoRoot / payload.workspace cannot override bound workspace.
      const crossRepoPayload = await executeControlAction({
        action: 'worktree:preflight',
        workspace: repoA,
        payload: { name: wtB.name, repoRoot: repoB, workspace: repoB },
      });
      assert.equal(crossRepoPayload.status, 400);
      assert.equal(crossRepoPayload.body.ok, false);

      // Forged cross-family trajectoryId must also be rejected when workspace is bound.
      const stateDirB = workspaceStateDir(repoB);
      fs.mkdirSync(stateDirB, { recursive: true });
      fs.writeFileSync(
        path.join(stateDirB, 'state.json'),
        JSON.stringify({ workspace_root: repoB, jobs: [] })
      );
      const trajB = path.basename(stateDirB);
      const crossTraj = await executeControlAction({
        action: 'worktree:preflight',
        workspace: repoA,
        payload: { name: wtB.name, trajectoryId: trajB },
      });
      assert.equal(crossTraj.status, 400);
      assert.match(crossTraj.body.error || '', /repo family/u);

      // Codex B2: bucket directory symlink to external repo must not leak dirty state.
      const wtA = createManagedWorktreeForTest(repoA, home, 'wt-a-valid');
      const bucketA = path.dirname(wtA.path);
      const unregDir = path.join(bucketA, 'unreg-dirty');
      fs.mkdirSync(unregDir, { recursive: true });
      git(unregDir, ['init']);
      fs.writeFileSync(path.join(unregDir, 'unreg-secret.txt'), 'secret\n');
      const unregRes = preflight(repoA, home, 'unreg-dirty').body;
      assert.equal(unregRes.ok, false);
      assert.equal(unregRes.reason, 'worktree_not_registered');
      assert.equal(unregRes.dirty, false);
      assert.deepEqual(unregRes.dirty_files, []);

      const escapeLink = path.join(bucketA, 'escape-link');
      let symlinkCreated = false;
      try {
        fs.symlinkSync(repoB, escapeLink, process.platform === 'win32' ? 'junction' : 'dir');
        symlinkCreated = true;
      } catch {
        /* symlink permission unavailable */
      }
      if (symlinkCreated) {
        const symRes = preflight(repoA, home, 'escape-link').body;
        assert.equal(symRes.ok, false);
        assert.equal(symRes.reason, 'worktree_outside_managed_bucket');
        assert.equal(symRes.dirty, false);
        assert.deepEqual(symRes.dirty_files, []);
      }
    } finally {
      fs.rmSync(repoB, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });
});
