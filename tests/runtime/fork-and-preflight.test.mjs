import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { Readable } from 'node:stream';
import { executeControlAction } from '../../src/control-actions.mjs';
import { servePostRoute } from '../../src/sidecar/routes.mjs';
import { workspaceStateDir } from '../../src/job-store.mjs';
import { callTool, TOOLS } from '../../src/mcp/tools.mjs';
import { appTools } from '../../src/mcp/codex-app.mjs';
import { runInProcess } from '../../src/mcp/in-process.mjs';
import { listWorkspaceBoard } from '../../src/sidebar-state.mjs';
import {
  buildWorktreeDeliverySummary,
  createManagedWorktree,
  listManagedWorktrees,
  preflightManagedWorktree,
} from '../../src/worktree.mjs';
import { BRAID_BIN } from '../helpers/paths.mjs';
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
      worker_identity: (await import('../../src/process-tree.mjs')).workerIdentity(process.pid),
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
    assert.match(ctl.body.error, /still running/u);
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
      listManagedWorktrees(repo).worktrees.some((item) => item.name === 'bad-wt'),
      false
    );
  });
});

test('preflight separates commit-tree cleanliness from dirty working-tree state', async () => {
  await withTempWorkspace(async ({ repo }) => {
    const shaBase = initRepo(repo);
    const clean = createManagedWorktree(repo, { name: 'wt-clean', baseCommit: shaBase });
    commitFile(clean.path, 'feature.txt', 'feature\n', 'add feature');
    const merged = createManagedWorktree(repo, { name: 'wt-merged', baseCommit: shaBase });
    const old = createManagedWorktree(repo, { name: 'wt-old', baseCommit: shaBase });
    commitFile(old.path, 'old.txt', 'old\n', 'old work', {
      GIT_AUTHOR_DATE: '2020-01-01T00:00:00Z',
      GIT_COMMITTER_DATE: '2020-01-01T00:00:00Z',
    });
    commitFile(repo, 'main.txt', 'main\n', 'main change');

    const initial = preflightManagedWorktree(repo, 'wt-clean');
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
    const dirtyPreflight = preflightManagedWorktree(repo, 'wt-clean');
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

    const listed = listManagedWorktrees(repo).worktrees;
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

test('preflight reports conflicts, detached HEAD and unsupported merge-tree', async () => {
  await withTempWorkspace(async ({ repo }) => {
    const shaBase = initRepo(repo);
    const mainBranch = git(repo, ['rev-parse', '--abbrev-ref', 'HEAD']);
    fs.writeFileSync(path.join(repo, 'shared.txt'), 'base\n');
    git(repo, ['add', 'shared.txt']);
    git(repo, ['commit', '-q', '-m', 'add shared']);
    const base = git(repo, ['rev-parse', 'HEAD']);
    assert.ok(shaBase);
    const wt = createManagedWorktree(repo, { name: 'wt-conflict', baseCommit: base });
    commitFile(wt.path, 'shared.txt', 'worktree\n', 'worktree side');
    commitFile(repo, 'shared.txt', 'main\n', 'main side');

    const conflict = preflightManagedWorktree(repo, 'wt-conflict');
    assert.equal(conflict.ok, true);
    assert.equal(conflict.status, 'conflict');
    assert.ok(conflict.conflicts.includes('shared.txt'), JSON.stringify(conflict.conflicts));
    assert.equal(conflict.dirty, false);
    assert.equal(conflict.target_ref, mainBranch);

    git(repo, ['checkout', '-q', '--detach', 'HEAD']);
    const detached = preflightManagedWorktree(repo, 'wt-conflict');
    assert.equal(detached.ok, true);
    assert.equal(detached.status, 'unavailable');
    assert.equal(detached.reason, 'detached_head_requires_target_ref');
    assert.equal(detached.target_ref, null);
    assert.deepEqual(detached.conflicts, []);
    const explicit = preflightManagedWorktree(repo, 'wt-conflict', { targetRef: mainBranch });
    assert.equal(explicit.status, 'conflict');
    assert.equal(explicit.target_ref, mainBranch);
    assert.ok(explicit.target_head);
    git(repo, ['checkout', '-q', mainBranch]);

    const realGit = (args, cwd) => {
      const res = spawnSync('git', args, {
        cwd,
        encoding: 'utf8',
        windowsHide: true,
        maxBuffer: 16 * 1024 * 1024,
      });
      return {
        code: res.status ?? -1,
        out: (res.stdout || '').trim(),
        err: (res.stderr || '').trim(),
      };
    };
    const oldGit = (args, cwd) =>
      args[0] === '--version'
        ? { code: 0, out: 'git version 2.37.0', err: '' }
        : realGit(args, cwd);
    const oldRes = preflightManagedWorktree(repo, 'wt-conflict', { git: oldGit });
    assert.equal(oldRes.ok, true);
    assert.equal(oldRes.status, 'unavailable');
    assert.equal(oldRes.reason, 'git_merge_tree_unsupported');

    const noWriteTree = (args, cwd) =>
      args[0] === 'merge-tree'
        ? { code: 129, out: '', err: 'error: unknown option `write-tree`' }
        : realGit(args, cwd);
    const unsupported = preflightManagedWorktree(repo, 'wt-conflict', {
      git: noWriteTree,
    });
    assert.equal(unsupported.ok, true);
    assert.equal(unsupported.status, 'unavailable');
    assert.equal(unsupported.reason, 'git_merge_tree_unsupported');
  });
});

test('worktree delivery summary is redacted with verify evidence', async () => {
  await withTempWorkspace(async ({ repo }) => {
    const shaBase = initRepo(repo);
    const mainBranch = git(repo, ['rev-parse', '--abbrev-ref', 'HEAD']);
    const wt = createManagedWorktree(repo, { name: 'wt-summary', baseCommit: shaBase });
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
    const res = buildWorktreeDeliverySummary(repo, wt.name);
    assert.equal(res.ok, true);
    assert.equal(res.preflight.status, 'clean');
    assert.equal(res.preflight.dirty, true);
    assert.equal(res.job_id, job.id);
    assert.match(res.summary, /Worktree Delivery Summary/u);
    assert.match(res.summary, /braid\/wt-summary/u);
    assert.match(res.summary, /add summary feature/u);
    assert.match(res.summary, /feature\.txt/u);
    assert.match(res.summary, /Commit-tree preflight: clean/u);
    assert.match(res.summary, /Working tree: dirty/u);
    assert.match(res.summary, /PASS/u);
    assert.match(res.summary, /\[REDACTED:GITHUB_TOKEN\]/u);
    assert.equal(res.summary.includes(SECRET), false, 'delivery summary must be redacted');
    assert.match(res.summary, /object database/u);

    const ctl = await executeControlAction({
      action: 'worktree:preflight',
      workspace: repo,
      payload: { name: wt.name, target_ref: mainBranch },
    });
    assert.equal(ctl.status, 200, JSON.stringify(ctl.body));
    assert.equal(ctl.body.preflight.status, 'clean');
    assert.equal(ctl.body.preflight.dirty, true);
    assert.match(ctl.body.summary, /\[REDACTED:GITHUB_TOKEN\]/u);
    assert.deepEqual(readState(repo), before);
    assert.equal(fs.readFileSync(path.join(wt.path, 'untracked.txt'), 'utf8'), 'dirty\n');

    const inv = await executeControlAction({ action: 'worktree:list', workspace: repo });
    assert.equal(inv.status, 200);
    const item = inv.body.worktrees.find((entry) => entry.name === wt.name);
    assert.equal(typeof item.merged_into_head, 'boolean');
    assert.equal(typeof item.idle_days, 'number');
  });
});

test('MCP braid_worktree preflight uses the in-process hot path within schema budget', async () => {
  await withTempWorkspace(async ({ repo, home }) => {
    const shaBase = initRepo(repo);
    const wt = createManagedWorktree(repo, { name: 'wt-mcp', baseCommit: shaBase });
    commitFile(wt.path, 'mcp.txt', 'mcp\n', 'mcp commit');
    commitFile(repo, 'other.txt', 'other\n', 'other main');

    const direct = await runInProcess(
      BRAID_BIN,
      'braid_worktree',
      { action: 'preflight', name: wt.name },
      repo,
      null
    );
    assert.ok(direct, 'preflight must run in-process, not spawn the CLI');
    assert.equal(direct.exitCode, 0);
    const directJson = JSON.parse(direct.stdout);
    assert.equal(directJson.status, 'clean');
    const cli = runBraidInHome(['worktree', 'preflight', wt.name, '--json'], { cwd: repo, home });
    assert.equal(cli.code, 0, cli.stderr);
    assert.deepEqual(directJson, JSON.parse(cli.stdout));

    const toolRes = await callTool(BRAID_BIN, 'braid_worktree', {
      cwd: repo,
      action: 'preflight',
      name: wt.name,
    });
    assert.equal(toolRes.isError, false);
    assert.equal(JSON.parse(toolRes.content[0].text).status, 'clean');

    const bytes = Buffer.byteLength(JSON.stringify(TOOLS));
    const appBytes = Buffer.byteLength(JSON.stringify(appTools));
    assert.ok(bytes <= 7800, `TOOLS ${bytes} bytes must stay <= 7800`);
    assert.ok(appBytes <= 7800, `appTools ${appBytes} bytes must stay <= 7800`);
    const tool = TOOLS.find((entry) => entry.name === 'braid_worktree');
    assert.deepEqual(tool.inputSchema.properties.action.enum, ['list', 'cleanup', 'preflight']);
    assert.equal(tool.inputSchema.properties.target_ref.type, 'string');
  });
});

test('preflight refuses out-of-bucket paths and cross-family workspaces', async () => {
  await withTempWorkspace(async ({ repo: repoA }) => {
    const repoB = path.join(path.dirname(repoA), 'other-repo-b');
    fs.mkdirSync(repoB, { recursive: true });
    try {
      initRepo(repoA);
      git(repoB, ['init']);
      const shaB = initRepo(repoB);
      fs.writeFileSync(path.join(repoB, 'secret-untracked.txt'), 'private\n');
      const wtB = createManagedWorktree(repoB, { name: 'wt-b-only', baseCommit: shaB });
      commitFile(wtB.path, 'b.txt', 'b\n', 'b commit');

      // Out-of-bucket path must not inspect or leak dirty files.
      const outside = preflightManagedWorktree(repoA, repoB);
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

      // Codex B2: bucket symlink to external repo must not leak dirty state.
      const wtA = createManagedWorktree(repoA, { name: 'wt-a-valid' });
      const bucketA = path.dirname(wtA.path);
      const unregDir = path.join(bucketA, 'unreg-dirty');
      fs.mkdirSync(unregDir, { recursive: true });
      git(unregDir, ['init']);
      fs.writeFileSync(path.join(unregDir, 'unreg-secret.txt'), 'secret\n');
      const unregRes = preflightManagedWorktree(repoA, 'unreg-dirty');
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
        const symRes = preflightManagedWorktree(repoA, 'escape-link');
        assert.equal(symRes.ok, false);
        assert.equal(symRes.reason, 'worktree_outside_managed_bucket');
        assert.equal(symRes.dirty, false);
        assert.deepEqual(symRes.dirty_files, []);
      }

      // Neon B2a: AGY sidecar worktree:preflight must stay bound to workspaceFallback.
      const req = Readable.from([
        Buffer.from(
          JSON.stringify({
            action: 'worktree:preflight',
            workspace: repoB,
            trajectoryId: trajB,
            name: wtB.name,
          }),
          'utf8'
        ),
      ]);
      req.method = 'POST';
      req.headers = { 'content-type': 'application/json' };
      let sidecarStatus = 0;
      let sidecarRaw = '';
      const res = {
        writeHead(code) {
          sidecarStatus = code;
        },
        end(chunk) {
          sidecarRaw += String(chunk || '');
        },
      };
      await servePostRoute(req, res, new URL('http://127.0.0.1/api/ctl'), repoA, null);
      const sidecarBody = JSON.parse(sidecarRaw);
      assert.equal(sidecarStatus, 400);
      assert.equal(sidecarBody.ok, false);
      assert.match(sidecarBody.error || '', /repo family/u);
    } finally {
      fs.rmSync(repoB, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });
});
