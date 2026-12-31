import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { patchGlobalConfig, workspaceTrajectoryDir } from '../../src/config.mjs';
import { applyDoctorFixes, planDoctorFixes, pruneExpiredJobs } from '../../src/doctor-hygiene.mjs';
import { reconcileDeletedHostSessions } from '../../src/host-session-sync.mjs';
import { archiveWorkspaceJobs, deleteWorkspaceJobs } from '../../src/job-manage.mjs';
import {
  finishJob,
  loadState,
  updateJob,
  updateState,
  workspaceStateDir,
} from '../../src/job-store.mjs';
import { resetNativeCoreForTest } from '../../src/native-core.mjs';
import {
  readRoutingState,
  recordChannelOutcome,
  releaseSessionAutoDelegate,
  reserveSessionAutoDelegate,
  resetRoutingState,
} from '../../src/routing-state.mjs';
import { readSessionNotes, saveSessionNote } from '../../src/session-tree.mjs';
import { deleteTrajectoryById } from '../../src/trajectory-manage.mjs';
import {
  cleanupManagedWorktree,
  createManagedWorktree,
  preflightManagedWorktree,
} from '../../src/worktree.mjs';
import { makeTempGitRepo } from '../helpers/flow.mjs';
import { FAKE_FILES, ROOT_DIR } from '../helpers/paths.mjs';
import { withTempWorkspace } from '../helpers/sidebar.mjs';
import { rmTree } from '../helpers/windows.mjs';

const nodePath = path.join(ROOT_DIR, 'rust', 'target', 'release', 'braid_node.node');
const release = { skip: !fs.existsSync(nodePath) && process.env.BRAID_REQUIRE_RUST_NODE !== '1' };

function trace(t, home) {
  const env = process.env;
  process.env = {
    ...env,
    BRAID_HOME: home,
    BRAID_CONFIG_DIR: home,
    BRAID_CORE_BACKEND: 'rust',
    BRAID_RUST_NODE_PATH: nodePath,
  };
  delete process.env.BRAID_ROUTING_DEPTH;
  for (const [id, file] of Object.entries(FAKE_FILES))
    process.env[`${id.toUpperCase()}_BIN`] = file;
  resetNativeCoreForTest();
  t.after(() => {
    process.env = env;
    resetNativeCoreForTest();
  });
  const addon = createRequire(import.meta.url)(nodePath);
  const called = new Set();
  const invoke = addon.invokeStateOpJson;
  t.mock.method(addon, 'invokeStateOpJson', (raw) => {
    const response = invoke(raw);
    if (JSON.parse(response).ok) called.add(JSON.parse(raw).operation);
    return response;
  });
  return (...ops) => {
    for (const op of ops) assert.ok(called.has(op), `missing native operation: ${op}`);
    called.clear();
  };
}

test('P4: real addon owns callback locks, job commits and terminal publication', release, (t) =>
  withTempWorkspace(async ({ repo, home }) => {
    const hit = trace(t, home);
    assert.deepEqual(loadState(repo), { jobs: [], sessions: {} });
    assert.equal(fs.existsSync(workspaceTrajectoryDir(repo)), false);
    hit('state_read');
    const dir = workspaceStateDir(repo);
    const result = path.join(dir, 'jobs', 'one.result.md');
    const stamp = new Date().toISOString();
    const job = {
      id: 'one',
      target: 'agy',
      status: 'running',
      started_at: stamp,
      pid: process.pid,
      result_file: result,
    };
    updateState((state) => state.jobs.push(job), repo);
    hit('lock_acquire', 'job_register', 'lock_release');
    assert.throws(
      () =>
        updateState(() => {
          throw new Error('abort');
        }, repo),
      /abort/u
    );
    assert.equal(fs.existsSync(path.join(dir, 'state.lock')), false);
    updateJob('one', { worker_started_at: stamp }, repo);
    hit('job_publish_identity');
    updateJob('one', { branch: 'topic' }, repo);
    hit('job_patch');
    assert.equal(
      finishJob('one', 'ok', { status: 'done', usage: { input: 3 } }, repo).completed_seq,
      1
    );
    hit('job_publish_result', 'atomic_write');
    assert.equal(finishJob('one', 'late', { status: 'error' }, repo), null);
    assert.equal(fs.readFileSync(result, 'utf8'), 'ok');
    assert.equal(JSON.parse(fs.readFileSync(result + '.status.json', 'utf8')).status, 'done');
    assert.equal(loadState(repo).jobs[0].usage.input, 3);
    assert.deepEqual(archiveWorkspaceJobs(repo, { ids: ['one'] }).updated, ['one']);
    hit('job_archive');
    assert.deepEqual((await deleteWorkspaceJobs(repo, { ids: ['one'] })).deleted, ['one']);
    assert.equal(fs.existsSync(result), false);
    hit('job_delete');
  })
);

test(
  'P4: named policy transactions preserve quota, notes, config revisions and backup',
  release,
  (t) =>
    withTempWorkspace(({ home, repo }) => {
      const hit = trace(t, home);
      const dir = workspaceStateDir(repo);
      patchGlobalConfig({ maxRetainedDays: 0 });
      const { path: file } = patchGlobalConfig({ ui: { theme: 'dark' } });
      assert.equal(JSON.parse(fs.readFileSync(file + '.bak', 'utf8')).maxRetainedDays, 0);
      assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).ui.theme, 'dark');
      assert.throws(
        () => patchGlobalConfig({ maxRetainedDays: 1 }, { expectedRoutingRevision: 'old' }),
        { code: 'ROUTING_CONFLICT' }
      );
      hit('config_patch');
      assert.equal(saveSessionNote(dir, 'parent', 'note\ntext').ok, true);
      assert.deepEqual(readSessionNotes(dir), { parent: 'note text' });
      saveSessionNote(dir, 'parent', null);
      assert.deepEqual(readSessionNotes(dir), {});
      hit('session_note_set');
      const slot = { sessionKey: 'parent', maxPerSession: 1 };
      assert.equal(reserveSessionAutoDelegate(slot).count, 1);
      assert.equal(reserveSessionAutoDelegate(slot).ok, false);
      assert.equal(releaseSessionAutoDelegate(slot).count, 0);
      assert.equal(
        recordChannelOutcome({ target: 'agy', cooldownConfig: { failureThreshold: 1 } }).active,
        true
      );
      assert.equal(resetRoutingState({ all: true }).removed_cooldowns, 1);
      assert.deepEqual(readRoutingState().sessions, {});
      hit('routing_reserve', 'routing_release', 'routing_cooldown', 'routing_reset');
    })
);

test(
  'P4: host reconciliation, prune and doctor use native plans without mutating previews',
  release,
  (t) =>
    withTempWorkspace(async ({ home, repo }) => {
      const hit = trace(t, home);
      patchGlobalConfig({ maxRetainedDays: 0 });
      const done = { target: 'agy', status: 'done', finished_at: '2024-01-01T00:00:00.000Z' };
      updateState(
        (s) =>
          s.jobs.push(
            { ...done, id: 'old' },
            { ...done, id: 'gone', root_caller: { host: 'agy', session_id: 'missing' } }
          ),
        repo
      );
      const result = await reconcileDeletedHostSessions({
        workspace: repo,
        host: 'agy',
        probeDeleted: async (id) => id === 'missing',
      });
      assert.deepEqual(result.deleted, ['gone']);
      hit('host_sync_reconcile', 'job_delete');
      assert.deepEqual(pruneExpiredJobs(repo, { dryRun: true }).matched_ids, ['old']);
      hit('retention_prune');
      assert.equal(loadState(repo).jobs.length, 1);
      assert.deepEqual(pruneExpiredJobs(repo).deleted_ids, ['old']);
      hit('retention_prune');
      const other = path.join(home, 'trajectories', 'empty');
      fs.mkdirSync(other);
      fs.writeFileSync(
        path.join(other, 'state.json'),
        JSON.stringify({ jobs: [], workspace_root: path.join(home, 'old') })
      );
      assert.equal(
        deleteTrajectoryById('empty', { activeWorkspace: repo, dryRun: true }).can_delete,
        true
      );
      assert.equal(planDoctorFixes(repo).total_applied, 0);
      assert.equal(fs.existsSync(other), true);
      hit('doctor_fix_plan', 'trajectory_delete_plan');
      assert.deepEqual(applyDoctorFixes(repo).empty_trajectories.removed, ['empty']);
      assert.equal(fs.existsSync(other), false);
      hit('doctor_fix_plan', 'trajectory_delete');

      // A replaced artifact is not an empty workspace, even with a broken sibling index.
      fs.mkdirSync(path.join(other, 'jobs'), { recursive: true });
      fs.writeFileSync(path.join(other, 'state.json'), '{"jobs":[]}');
      const kept = path.join(other, 'jobs', 'replacement.log');
      fs.writeFileSync(kept, 'keep');
      fs.mkdirSync(path.join(home, 'repo-index'), { recursive: true });
      fs.writeFileSync(path.join(home, 'repo-index', 'broken.json'), '{');
      assert.equal(deleteTrajectoryById('empty', { activeWorkspace: repo }).deleted, false);
      assert.deepEqual(applyDoctorFixes(repo).empty_trajectories.removed, []);
      assert.equal(fs.readFileSync(kept, 'utf8'), 'keep');
      hit('trajectory_delete_plan', 'doctor_fix_plan');
    })
);

test('P4: managed worktree is preflighted and removed by the addon', release, (t) =>
  withTempWorkspace(({ home }) => {
    const hit = trace(t, home);
    const repo = makeTempGitRepo();
    try {
      const wt = createManagedWorktree(repo, { name: 'p4' });
      assert.equal(preflightManagedWorktree(repo, wt.name).status, 'clean');
      const cleaned = cleanupManagedWorktree(repo, wt.name);
      assert.equal(cleaned.branch_deleted, true);
      assert.equal(fs.existsSync(wt.path), false);
      hit('worktree_create', 'worktree_preflight', 'worktree_plan_cleanup');

      const broken = createManagedWorktree(repo, { name: 'damaged' });
      const gitfile = path.join(broken.path, '.git');
      fs.unlinkSync(gitfile);
      fs.mkdirSync(gitfile);
      const keep = path.join(gitfile, 'keep');
      fs.writeFileSync(keep, 'not empty');
      assert.equal(cleanupManagedWorktree(repo, broken.name, { force: true }).ok, false);
      assert.equal(fs.readFileSync(keep, 'utf8'), 'not empty');
      fs.unlinkSync(keep);
      assert.equal(cleanupManagedWorktree(repo, broken.name, { force: true }).branch_deleted, true);
      hit('worktree_plan_cleanup');
    } finally {
      rmTree(repo);
    }
  })
);
