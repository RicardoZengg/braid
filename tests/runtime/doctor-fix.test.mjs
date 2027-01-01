import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pidAlive, workspaceTrajectoryDir } from '../helpers/state.mjs';
import { rpcSync } from '../helpers/mcp.mjs';
import { FAKE_FILES } from '../helpers/paths.mjs';
import { runBraidInHome, withTempWorkspace } from '../helpers/sidebar.mjs';

const APP_CAPABILITIES = { extensions: { 'io.modelcontextprotocol/ui': {} } };
const APP_CLIENT = { name: 'codex-mcp-client', version: '2.0.0' };

function write(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value));
}

function snapshot(dir) {
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((entry) => {
      const file = path.join(dir, entry.name);
      return [entry.name, entry.isDirectory() ? snapshot(file) : fs.readFileSync(file, 'hex')];
    });
}

function makeFixture(repo, home) {
  let deadPid = 2147483647;
  while (pidAlive(deadPid)) deadPid -= 1;
  const active = workspaceTrajectoryDir(repo);
  const otherRoot = path.join(home, 'other-root');
  const trajectory = (id, state = { workspace_root: otherRoot, jobs: [] }) => {
    const dir = path.join(home, 'trajectories', id);
    write(path.join(dir, 'state.json'), state);
    return dir;
  };
  write(path.join(active, 'state.json'), { workspace_root: repo, jobs: [] });
  write(path.join(active, 'state.lock', `owner-${deadPid}-dead`), '');
  const empty = trajectory('empty');
  const configured = trajectory('configured');
  write(path.join(configured, 'config.json'), { custom: true });
  const extras = trajectory('extras');
  write(path.join(extras, 'unknown.txt'), 'keep');
  const live = trajectory('live');
  write(path.join(live, 'state.lock', `owner-${process.pid}-abcd`), '');
  const unknown = trajectory('unknown-owner');
  write(path.join(unknown, 'state.lock', 'unknown'), '');
  trajectory('history', { jobs: [{ id: 'done', status: 'done' }] });
  trajectory('running', { jobs: [{ id: 'run', status: 'running', worker_pid: process.pid }] });
  trajectory('flow', { jobs: [{ id: 'flow', target: 'flow', status: 'running' }] });
  const launching = trajectory('launching');
  write(path.join(launching, 'jobs', 'job.spec.json'), {});
  write(path.join(home, 'trajectories', 'corrupt', 'state.json'), '{');
  const worktree = path.join(home, 'worktrees', 'repo', 'dirty');
  write(path.join(worktree, 'uncommitted.txt'), 'do not delete');
  const globalConfig = path.join(home, 'config.json');
  write(globalConfig, { defaults: { codex: { model: 'gpt-6.1-sol' } } });
  const liveEntry = { trajectory_dir: active, workspace_root: repo, extra: 'preserve' };
  const deadEntry = { trajectory_dir: path.join(home, 'missing') };
  const mixedIndex = path.join(home, 'repo-index', 'mixed.json');
  const deadIndex = path.join(home, 'repo-index', 'dead.json');
  write(mixedIndex, { trajectories: [deadEntry, liveEntry], custom: true });
  write(deadIndex, { trajectories: [null, {}] });
  write(path.join(home, 'repo-index', 'corrupt.json'), '{');
  write(path.join(home, 'repo-index', 'invalid.json'), { trajectories: 'invalid' });
  return {
    active,
    empty,
    configured,
    extras,
    live,
    worktree,
    globalConfig,
    mixedIndex,
    deadIndex,
    liveEntry,
  };
}

function doctorEnv(home) {
  const env = {
    BRAID_HOME: home,
    BRAID_CONFIG_DIR: home,
    DSH_HOME: path.join(home, 'dsh'),
    BRAID_NO_UPDATE_CHECK: '1',
  };
  for (const [id, file] of Object.entries(FAKE_FILES)) env[`${id.toUpperCase()}_BIN`] = file;
  return env;
}

function doctorArgs(opts = {}) {
  const args = ['doctor'];
  if (opts.fix) args.push('--fix');
  if (opts.dryRun) args.push('--dry-run');
  if (opts.json) args.push('--json');
  return args;
}

// CLI doctor and the settings/board doctor must both expose the same DSH drift
// without touching disk. Pure JS cmdDoctor / runEnvironmentDoctor internals are gone.
function runDoctor(repo, home, opts = {}, environment = false) {
  const env = doctorEnv(home);
  if (environment) {
    const result = rpcSync(
      'tools/call',
      {
        name: 'braid_board',
        arguments: { surface: 'global', action: 'doctor', payload: {} },
      },
      {
        capabilities: APP_CAPABILITIES,
        clientInfo: APP_CLIENT,
        env: { ...process.env, ...env },
        cwd: repo,
        timeout: 60000,
      }
    );
    assert.equal(result.isError, undefined, result.content?.[0]?.text);
    return JSON.stringify(result.structuredContent);
  }
  const res = runBraidInHome(doctorArgs(opts), { cwd: repo, home, env });
  assert.equal(res.code, 0, res.stderr || res.stdout);
  return res.stdout;
}

function doctorFixes(repo, home, opts = {}) {
  return JSON.parse(runDoctor(repo, home, { ...opts, json: true })).fixes;
}

test('doctor --fix --dry-run previews three fixes without changing disk content', async () => {
  await withTempWorkspace(async ({ repo, home }) => {
    makeFixture(repo, home);
    const before = snapshot(home);
    const report = doctorFixes(repo, home, { fix: true, dryRun: true });
    assert.equal(report.dry_run, true);
    assert.equal(report.total_fixable, 5);
    assert.equal(report.total_applied, 0);
    assert.equal(report.empty_trajectories.matched.length, 1);
    assert.equal(report.stale_locks.matched.length, 1);
    assert.equal(report.dead_repo_indexes.matched_entries, 3);
    assert.deepEqual(snapshot(home), before);
    const json = JSON.parse(runDoctor(repo, home, { fix: true, dryRun: true, json: true }));
    assert.equal(json.fixes.total_fixable, 5);
    assert.equal(json.dsh_config_drift.ok, true);
    assert.equal(json.stale_overrides.length, 1);
    assert.match(runDoctor(repo, home, { fix: true, dryRun: true }), /\[dry-run\] Would fix/);
    assert.deepEqual(snapshot(home), before);
  });
});

test('BUG-20 doctor --fix clears a dead lock before deleting its empty trajectory', async () => {
  await withTempWorkspace(async ({ repo, home }) => {
    makeFixture(repo, home);
    const otherRepo = path.join(home, 'other-repo');
    fs.mkdirSync(otherRepo, { recursive: true });
    const locked = path.join(home, 'trajectories', 'empty-locked');
    fs.mkdirSync(locked, { recursive: true });
    fs.writeFileSync(
      path.join(locked, 'state.json'),
      JSON.stringify({ workspace_root: otherRepo, jobs: [], sessions: {} })
    );
    const lockDir = path.join(locked, 'state.lock');
    fs.mkdirSync(lockDir);
    fs.writeFileSync(path.join(lockDir, `owner-999999-${process.pid}`), '');

    const report = doctorFixes(repo, home, { fix: true });
    assert.equal(fs.existsSync(locked), false);
    assert.ok(report.stale_locks.removed.some((entry) => entry.includes('empty-locked')));
  });
});

test('doctor --fix preserves live entries and data requiring manual action', async () => {
  await withTempWorkspace(async ({ repo, home }) => {
    const fixture = makeFixture(repo, home);
    const protectedBefore = [
      fixture.configured,
      fixture.extras,
      fixture.live,
      fixture.worktree,
    ].map(snapshot);
    const configBefore = fs.readFileSync(fixture.globalConfig, 'utf8');
    const report = doctorFixes(repo, home, { fix: true });
    assert.equal(report.dry_run, false);
    assert.equal(report.total_applied, 5);
    assert.equal(report.total_fixable, 5);
    assert.equal(fs.existsSync(fixture.empty), false);
    assert.equal(fs.existsSync(fixture.active), true);
    assert.equal(fs.existsSync(path.join(fixture.active, 'state.lock')), false);
    assert.equal(fs.existsSync(fixture.deadIndex), false);
    assert.deepEqual(JSON.parse(fs.readFileSync(fixture.mixedIndex, 'utf8')), {
      trajectories: [fixture.liveEntry],
      custom: true,
    });
    assert.equal(report.dead_repo_indexes.removed_entries, 3);
    assert.deepEqual(report.dead_repo_indexes.removed_files, [fixture.deadIndex]);
    assert.deepEqual(report.dead_repo_indexes.updated_files, [fixture.mixedIndex]);
    assert.deepEqual(
      [fixture.configured, fixture.extras, fixture.live, fixture.worktree].map(snapshot),
      protectedBefore
    );
    assert.equal(fs.readFileSync(fixture.globalConfig, 'utf8'), configBefore);
    for (const id of ['unknown-owner', 'history', 'running', 'flow', 'launching', 'corrupt']) {
      assert.ok(
        report.empty_trajectories.skipped.some((entry) => entry.id === id),
        id
      );
    }
    assert.ok(report.manual_guidance.some((line) => line.includes('worktree')));
    assert.ok(report.manual_guidance.some((line) => line.includes('config')));
    assert.equal(doctorFixes(repo, home, { fix: true }).total_applied, 0);
    assert.match(runDoctor(repo, home, { fix: true }), /Fixed 0 empty trajectories/);
    assert.match(runDoctor(repo, home, { fix: true }), /manual/i);
  });
});

test('preview on a fresh workspace creates no trajectory or repo-index', async () => {
  await withTempWorkspace(async ({ repo, home }) => {
    const before = snapshot(home);
    assert.equal(doctorFixes(repo, home, { fix: true, dryRun: true }).total_fixable, 0);
    runDoctor(repo, home, { fix: true, dryRun: true, json: true });
    assert.deepEqual(snapshot(home), before);
  });
});

test('live and unknown current workspace lock owners are protected', async () => {
  await withTempWorkspace(async ({ repo, home }) => {
    const dir = workspaceTrajectoryDir(repo);
    write(path.join(dir, 'state.json'), { jobs: [] });
    for (const marker of [`owner-${process.pid}-abcd`, 'unknown', 'owner-1-abcd']) {
      const file = path.join(dir, 'state.lock', marker);
      write(file, '');
      const before = snapshot(home);
      assert.equal(doctorFixes(repo, home, { fix: true }).stale_locks.removed.length, 0);
      assert.deepEqual(snapshot(home), before);
      fs.unlinkSync(file);
    }
  });
});

test('CLI and settings doctor both expose DSH drift without changing its files', async () => {
  await withTempWorkspace(async ({ repo, home }) => {
    write(
      path.join(home, 'dsh', 'profiles', 'desktop', 'cordis.patch.yml'),
      'providers:\n  custom: {}\n'
    );
    write(path.join(home, 'config.json'), { defaults: { dsh: { provider: 'custom' } } });
    const before = snapshot(home);
    for (const environment of [false, true]) {
      const report = JSON.parse(runDoctor(repo, home, { json: true }, environment));
      assert.ok(
        report.dsh_config_drift.findings.some(
          (f) => f.code === 'configured_provider_missing_in_headless'
        )
      );
      assert.equal(report.fixes, undefined);
    }
    assert.match(runDoctor(repo, home, {}), /--profile headless/);
    assert.deepEqual(snapshot(home), before);
  });
});

function git(cwd, args) {
  const res = spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true });
  assert.equal(res.status, 0, res.stderr || `git ${args.join(' ')} failed`);
  return res.stdout.trim();
}

function worktreeBucket(repo, home) {
  const name = path.basename(workspaceTrajectoryDir(repo));
  const split = name.lastIndexOf('-');
  const slug = name.slice(0, split);
  const digest = name.slice(split + 1).slice(0, 10);
  return path.join(home, 'worktrees', `${slug}-${digest}`);
}

function createWorktree(repo, home, name) {
  const bucket = worktreeBucket(repo, home);
  fs.mkdirSync(bucket, { recursive: true });
  const wtPath = path.join(bucket, name);
  git(repo, ['worktree', 'add', '-b', `braid/${name}`, wtPath, 'HEAD']);
  return { name, path: wtPath, branch: `braid/${name}` };
}

function listWorktrees(repo, home) {
  const res = runBraidInHome(['worktree', 'list', '--json'], { cwd: repo, home });
  assert.equal(res.code, 0, res.stderr || res.stdout);
  return JSON.parse(res.stdout);
}

test('doctor preserves a registered dirty managed Git worktree', async () => {
  await withTempWorkspace(async ({ repo, home }) => {
    const commit = spawnSync(
      'git',
      [
        '-c',
        'user.name=Doctor Test',
        '-c',
        'user.email=doctor@braid.local',
        'commit',
        '--allow-empty',
        '-m',
        'fixture',
      ],
      {
        cwd: repo,
        encoding: 'utf8',
        windowsHide: true,
      }
    );
    assert.equal(commit.status, 0, commit.stderr);
    const worktree = createWorktree(repo, home, 'doctor-protected');
    write(path.join(worktree.path, 'dirty.txt'), 'uncommitted work');
    const before = snapshot(path.join(home, 'worktrees'));
    assert.equal(listWorktrees(repo, home).worktrees[0].dirty, true);
    doctorFixes(repo, home, { fix: true });
    assert.deepEqual(snapshot(path.join(home, 'worktrees')), before);
    assert.equal(listWorktrees(repo, home).worktrees[0].dirty, true);
  });
});
