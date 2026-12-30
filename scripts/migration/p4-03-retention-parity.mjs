// Exercise the real state writers, lstat identities and Git registry in a disposable Braid home.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { basename, join } from 'node:path';
import { workspaceTrajectoryDir } from '../../src/config.mjs';
import { applyDoctorFixes, pruneExpiredJobs } from '../../src/doctor-hygiene.mjs';
import {
  clearHostSessionSyncCache,
  createAgyDeletedProbe,
  createCodexDeletedProbe,
  createDshDeletedProbe,
  reconcileDeletedHostSessions,
} from '../../src/host-session-sync.mjs';
import { cleanJobArtifacts, planArtifactCleanup } from '../../src/job-artifacts.mjs';
import { archiveWorkspaceJobs, deleteWorkspaceJobs } from '../../src/job-manage.mjs';
import { retryArtifactCleanup, updateState, workspaceStateDir } from '../../src/job-store.mjs';
import { inspectTrajectoryDeletion } from '../../src/trajectory-manage.mjs';
import { cleanupManagedWorktree, createManagedWorktree } from '../../src/worktree.mjs';
import { FAKE_FILES, ROOT_DIR } from '../../tests/helpers/paths.mjs';

const target = join(ROOT_DIR, 'rust', 'target');
const base = join(target, 'tmp');
const opts = { cwd: ROOT_DIR, encoding: 'utf8', windowsHide: true, timeout: 60000 };
const output = execFileSync(
  'cargo',
  [
    'test',
    '--manifest-path',
    'rust/Cargo.toml',
    '--target-dir',
    target,
    '--locked',
    '-p',
    'braid-core',
    '--test',
    'retention',
    '--no-run',
    '--message-format=json',
  ],
  { ...opts, timeout: 180000 }
);
const worker = output
  .trim()
  .split('\n')
  .map((v) => JSON.parse(v))
  .find((row) => row.target?.name === 'retention' && row.executable)?.executable;
assert.ok(worker);
fs.mkdirSync(base, { recursive: true });
const home = fs.mkdtempSync(join(base, 'p4-03-'));
const repo = join(home, 'repo');
const now = Date.now();
const daysAgo = (days) => new Date(now - days * 86400000).toISOString();
const job = (id, fields = {}) => ({
  id,
  target: 'agy',
  status: 'done',
  started_at: daysAgo(9),
  ...fields,
});
const write = (file, data) => fs.writeFileSync(file, JSON.stringify(data));
const read = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
let count = 0;
function equal(actual, expected, label) {
  assert.deepEqual(actual, expected, label);
  count++;
}

function diskSnapshot() {
  return ['trajectories', 'repo-index'].flatMap((name) => {
    const root = join(home, name);
    if (!fs.existsSync(root)) return [];
    return ['', ...fs.readdirSync(root, { recursive: true })].sort().map((file) => {
      const s = fs.lstatSync(join(root, file), { bigint: true });
      return [name, file, s.ino, s.size, s.mtimeNs, s.ctimeNs];
    });
  });
}

function rust(op, request = {}) {
  const id = basename(workspaceTrajectoryDir(repo));
  write(join(home, 'case.json'), { op, id, now, ...request });
  const before = request.dry_run && diskSnapshot();
  const stdout = execFileSync(
    worker,
    ['--ignored', '--exact', 'parity_worker', '--nocapture'],
    opts
  );
  assert.match(stdout, /1 passed/u);
  if (before) equal(diskSnapshot(), before, `${op} preview must not touch disk`);
  return JSON.parse(stdout.match(/^p4=(.+)$/mu)[1]);
}

function retention(file) {
  const jobs = [
    job('old', { completed_seq: 5 }),
    job('tie', { completed_seq: 1 }),
    job('unknown', { started_at: null }),
    job('recent', { finished_at: daysAgo(1) }),
    job('archive', { archived_at: daysAgo(6) }),
    job('a', { continued_from: 'archive' }),
    job('b', { handed_off_from: 'a' }),
    job('c', { restarted_from: 'b', thread_id: 't' }),
    job('d', { thread_id: 't' }),
    job('live', { status: 'running' }),
    job('old-turn', { conversation_id: 'conv' }),
    job('new-turn', { conversation_id: 'conv', finished_at: daysAgo(1) }),
    job('other-target', { conversation_id: 'conv', target: 'dsh' }),
    job('flow', { workflow: { phase: 'waiting_approval' }, target: 'flow' }),
    job('child', { parent_job_id: 'flow' }),
    job('task', { workflow_task: { flow_id: 'flow' } }),
    job('running-flow', { workflow: { phase: 'running' } }),
  ];
  for (const maxRetainedDays of [undefined, 0, null, 5, 365]) {
    for (const maxRetainedJobs of [1, 4, 50]) {
      const config = { maxRetainedJobs, maxRetainedDays };
      // null at the operation boundary is off; a JS config-patch null instead resets the key.
      write(
        join(home, 'config.json'),
        maxRetainedDays === null ? { ...config, maxRetainedDays: 0 } : config
      );
      write(file, { jobs, sessions: {} });
      updateState(() => {}, repo);
      const kept = new Set(read(file).jobs.map((j) => j.id));
      const ids = jobs.filter((j) => !kept.has(j.id)).map((j) => j.id);
      equal(rust('retention', { jobs, config }), ids, JSON.stringify(config));
    }
  }
  write(join(home, 'config.json'), { maxRetainedDays: 0 });
}

async function batches(dir, file) {
  const jobs = [job('a'), job('b', { continued_from: 'a' }), job('c', { archived_at: daysAgo(3) })];
  for (const archive of [true, false]) {
    const ids = [' a ', 'a', 'missing', 'c'];
    const options = { ids, includeThread: true, trajectoryDir: dir };
    write(file, { jobs });
    const js = archive
      ? archiveWorkspaceJobs(repo, options)
      : await deleteWorkspaceJobs(repo, options);
    write(file, { jobs });
    const actual = rust('batch', { ids, thread: true, archive });
    equal(actual.results, js.results, 'per-item status, reason, requested, target, next');
    equal(archive ? actual.updated : actual.deleted_ids, archive ? js.updated : js.deleted);
  }
}

function artifacts(dir, file) {
  const path = (name) => join(dir, 'jobs', name);
  const flow = job('f', {
    target: 'flow',
    spec_file: path('f.spec.json'),
    result_file: path('f.result.md'),
    log_file: path('f.log'),
    events_file: path('shared'),
    progress_file: path('progress'),
  });
  const survivor = job('kept', {
    events_file: flow.events_file,
    workflow: { tasks: { a: { result_ref: path('f.step.result.json') } } },
  });
  const files = [
    flow.spec_file,
    flow.result_file,
    flow.log_file,
    flow.events_file,
    flow.progress_file,
    `${flow.spec_file}.cancel`,
    `${flow.result_file}.status.json`,
    path('f.trace.json'),
    path('f.step.result.json'),
    path('f-one.roster.json'),
  ];
  for (const p of files) fs.writeFileSync(p, 'original');
  const state = { jobs: [flow, survivor], sessions: { f: 'old' }, extra: { v: 1 } };
  write(file, state);
  const plan = planArtifactCleanup(dir, [flow]);
  const ids = ['f'];
  const failed = rust('batch', { ids, fail: true });
  equal(failed.results[0].status, 'failed');
  equal(read(file), state);
  equal(fs.readFileSync(flow.result_file, 'utf8'), 'original');
  const committed = rust('batch', { ids });
  equal(committed.planned_artifacts, plan, 'six-field identities and plan order');
  equal(read(file), { jobs: [survivor], sessions: {}, extra: { v: 1 }, pending_artifacts: plan });
  const preview = cleanJobArtifacts(dir, [survivor], plan, true);
  equal(rust('retry', { dry_run: true }), { ...preview, bookkeeping_failed: false });
  equal(rust('doctor', { dry_run: true }).job_artifacts, preview.matched);
  equal(applyDoctorFixes(repo, { dryRun: true }).job_artifacts.matched, preview.matched);
  // The same basename and bytes are insufficient. Swap the file and add a late reference.
  const other = path('new');
  fs.writeFileSync(other, 'original');
  fs.renameSync(other, flow.result_file);
  survivor.progress_file = flow.progress_file;
  write(file, { ...read(file), jobs: [survivor] });
  const current = cleanJobArtifacts(dir, [survivor], plan, true);
  const applied = rust('doctor');
  equal(applied.job_artifacts, current.matched);
  equal(applied.total_applied, current.matched.length);
  equal(
    files.filter((p) => fs.existsSync(p)),
    [flow.result_file, flow.events_file, flow.progress_file, path('f.step.result.json')]
  );
  equal(rust('doctor').total_applied, 0);
  // Old JS can also finish a Rust interruption, and Rust accepts a JS-origin plan.
  const pending = job('retry', { log_file: path('retry.log') });
  fs.writeFileSync(pending.log_file, 'again');
  write(file, { jobs: [pending, survivor] });
  rust('batch', { ids: ['retry'] });
  equal(retryArtifactCleanup(dir).removed, [pending.log_file]);
  fs.writeFileSync(pending.log_file, 'again');
  write(file, { jobs: [survivor], pending_artifacts: planArtifactCleanup(dir, [pending]) });
  equal(rust('retry').removed, [pending.log_file]);

  const trap = join(home, 'trajectories', 'trap');
  fs.mkdirSync(trap);
  const redirected = join(trap, 'jobs');
  fs.symlinkSync(join(dir, 'jobs'), redirected, process.platform === 'win32' ? 'junction' : 'dir');
  const victim = job('trap', { log_file: join(redirected, 'shared') });
  write(join(trap, 'state.json'), { jobs: [victim] });
  equal(planArtifactCleanup(trap, [victim]), []);
  const blocked = rust('batch', { id: 'trap', ids: ['trap'] });
  equal(blocked.results[0].status, 'failed');
  equal(fs.readFileSync(flow.events_file, 'utf8'), 'original');
  fs.unlinkSync(redirected);
}

function trajectories(file) {
  const id = 'legacy';
  const dir = join(home, 'trajectories', id);
  const state = join(dir, 'state.json');
  fs.mkdirSync(join(dir, 'jobs'), { recursive: true });
  const check = (confirmed = false, key = id) => {
    const js = inspectTrajectoryDeletion(key, { activeWorkspace: repo, includeExtras: confirmed });
    const result = rust('trajectory', { id: key, dry_run: true, confirmed });
    equal([result.can_delete, result.reason_code], [js.can_delete, js.reason_code]);
  };
  check(false, '../bad');
  check(false, 'missing');
  const alias = join(home, 'trajectories', 'alias');
  fs.symlinkSync(dir, alias, process.platform === 'win32' ? 'junction' : 'dir');
  check(true, 'alias');
  fs.unlinkSync(alias);
  check();
  fs.writeFileSync(state, '{');
  check();
  write(state, { jobs: {} });
  check();
  write(state, { workspace_root: repo, jobs: [] });
  check();
  write(state, { jobs: [job('job')] });
  check();
  write(state, { jobs: [job('active', { status: 'running' })] });
  check();
  write(state, { jobs: [job('flow', { workflow: { phase: 'waiting_approval' } })] });
  check();
  write(state, { jobs: [] });
  check();
  const spec = join(dir, 'jobs', 'x.spec.json');
  fs.writeFileSync(spec, '{}');
  check(true);
  equal(rust('trajectory', { id, confirmed: true }).reason_code, 'launching_job');
  fs.unlinkSync(spec);
  write(join(dir, 'note'), {});
  check();
  write(join(dir, 'config.json'), {});
  check();
  check(true);
  equal(rust('trajectory', { id, confirmed: true }).deleted, true);
  const jobs = [
    job('stale'),
    job('recent', { finished_at: daysAgo(0) }),
    job('pinned', { archived_at: daysAgo(1) }),
  ];
  write(file, { jobs });
  const dry = pruneExpiredJobs(repo, { olderThan: '1d', dryRun: true });
  const original = fs.statSync(file, { bigint: true });
  const preview = rust('prune', { dry_run: true });
  for (const k of ['dry_run', 'matched_ids', 'deleted_ids', 'protected_count'])
    equal(preview[k], dry[k]);
  equal(fs.statSync(file, { bigint: true }).mtimeNs, original.mtimeNs);
  jobs[0].archived_at = daysAgo(0);
  write(file, { jobs });
  equal(rust('prune').deleted_ids, []);
  equal(read(file).jobs, jobs);
  const restore = join(home, 'trajectories', 'restored');
  const index = join(home, 'repo-index', 'parity.json');
  fs.mkdirSync(join(home, 'repo-index'), { recursive: true });
  write(index, { trajectories: [{ trajectory_dir: restore }] });
  equal(rust('doctor', { dry_run: true }).dead_index_entries, 1);
  fs.mkdirSync(restore);
  equal(rust('doctor').dead_index_entries, 0);
  assert.ok(fs.existsSync(index));
}

async function probes() {
  const cases = [];
  const expected = [];
  const session = 'session-a';
  const add = async (host, fact, probe) => {
    cases.push({ host, fact });
    expected.push(await probe(session));
  };
  for (const [status, body] of [
    [404, 'not_found'],
    [200, 'not_found'],
    [404, 'unknown'],
    [503, ''],
  ]) {
    await add(
      'agy',
      { status, body },
      createAgyDeletedProbe({
        lsAddr: 'fixture.invalid',
        csrf: 'fixture',
        fetchImpl: async () => ({ status, text: async () => body }),
      })
    );
  }
  for (const [live, list, stat] of [
    [false, true, 'empty'],
    [true, true, 'empty'],
    [false, false, 'empty'],
    [false, true, 'ENOENT'],
    [false, true, 'error'],
    [false, true, 'stored'],
    [false, true, 'unavailable'],
  ]) {
    const store = {};
    if (list) store.list = () => [];
    if (stat !== 'unavailable')
      store.stat = () => {
        if (['ENOENT', 'error'].includes(stat))
          throw Object.assign(new Error('fixture'), { code: stat });
        return stat === 'stored' ? {} : null;
      };
    const ctx = new Map([
      ['sessions', new Set(live ? [session] : [])],
      ['sessionPersistence', store],
    ]);
    await add('dsh', { live, list, stat }, createDshDeletedProbe(ctx));
  }
  const db = { readable: true, has_id: true, has_rows: true, contains: false };
  for (const [databases, rollout = false] of [
    [[]],
    [[db]],
    [[{ ...db, has_rows: false }]],
    [[db, { ...db, contains: true }]],
    [[db, { ...db, readable: false }]],
    [[{ ...db, has_id: false }]],
    [[db], true],
  ]) {
    const codexHome = fs.mkdtempSync(join(home, 'db-'));
    databases.forEach((_, i) => write(join(codexHome, `state_${i}.sqlite`), i));
    if (rollout) {
      fs.mkdirSync(join(codexHome, 'archived_sessions'));
      write(join(codexHome, 'archived_sessions', `rollout-${session}.jsonl`), {});
    }
    class FixtureDB {
      constructor(file) {
        this.row = databases[read(file)];
        if (!this.row.readable) throw new Error('busy');
      }
      exec() {}
      close() {}
      prepare(sql) {
        return {
          all: () => (this.row.has_id ? [{ name: 'id' }] : []),
          get: () => (sql.includes('WHERE') ? this.row.contains : this.row.has_rows),
        };
      }
    }
    await add(
      'codex',
      { databases, rollout_exists: rollout, rollout_error: false },
      createCodexDeletedProbe({ codexHome, databaseSync: FixtureDB })
    );
  }
  equal(rust('probe', { cases }), expected, 'AGY / DSH / Codex verdicts');
  equal(expected.filter(Boolean).length, 4);
}

async function sync(dir, file) {
  const root = { host: 'agy', session_id: 'session-a' };
  const jobs = [
    job('expired', { root_caller: root, archived_at: daysAgo(2) }),
    job('unknown'),
    job('other', { caller_host: 'dsh', caller_session_id: 'session-a' }),
    job('live', { root_caller: { ...root, session_id: 'live' } }),
  ];
  const facts = {
    host: 'agy',
    live: ['live'],
    sessions: { 'session-a': { status: 404, body: 'not_found' } },
  };
  for (const raw of ['{', '{"pruneDeletedHostSessions":false}', '{}']) {
    fs.writeFileSync(join(dir, 'config.json'), raw);
    clearHostSessionSyncCache();
    const before = { jobs, workspace_root: repo };
    write(file, before);
    const js = await reconcileDeletedHostSessions({
      host: 'agy',
      trajectoryDir: dir,
      workspace: repo,
      liveSessionIds: new Set(facts.live),
      probeDeleted: async () => true,
    });
    const kept = read(file).jobs;
    write(file, before);
    equal(rust('sync', { facts }).deleted_ids, js.deleted);
    equal(read(file).jobs, kept);
  }
  equal(
    read(file).jobs.map((j) => j.id),
    ['unknown', 'other', 'live']
  );
}

function worktree(file) {
  const outside = join(home, 'outside');
  fs.mkdirSync(outside);
  equal(cleanupManagedWorktree(repo, outside, { force: true }).ok, false);
  equal(rust('worktree', { path: outside }), 'outside_managed_bucket');
  const wt = createManagedWorktree(repo, { name: 'parity' });
  const redirect = join(wt.path, '..', 'redirect');
  fs.symlinkSync(outside, redirect, process.platform === 'win32' ? 'junction' : 'dir');
  equal(rust('worktree', { path: redirect }), 'unsafe_path');
  fs.unlinkSync(redirect);
  const active = job('active', {
    status: 'running',
    worktree_name: wt.name,
    worktree_path: wt.path,
  });
  write(file, { jobs: [active], workspace_root: repo });
  equal(rust('worktree', { path: wt.path }), 'active_jobs');
  equal(cleanupManagedWorktree(repo, wt.path, { force: true }).active_jobs, ['active']);
  assert.ok(fs.existsSync(wt.path));
  write(file, { jobs: [], workspace_root: repo });
  equal(rust('worktree', { path: wt.path }), null);
  equal(cleanupManagedWorktree(repo, wt.path, { force: true }).branch_deleted, true);
}

try {
  Object.assign(process.env, {
    BRAID_HOME: home,
    BRAID_CONFIG_DIR: home,
    P4_RETENTION: basename(home),
  });
  for (const [key, fake] of Object.entries(FAKE_FILES))
    process.env[`${key.toUpperCase()}_BIN`] = fake;
  execFileSync(
    'git',
    ['clone', '-q', '--shared', '--no-checkout', '--single-branch', ROOT_DIR, repo],
    opts
  );
  const dir = workspaceStateDir(repo);
  const file = join(dir, 'state.json');
  retention(file);
  await batches(dir, file);
  artifacts(dir, file);
  trajectories(file);
  await probes();
  await sync(dir, file);
  worktree(file);
  console.log(`P4-03: ${count} assertions passed (15 retention combinations, 18 host probes)`);
} finally {
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
