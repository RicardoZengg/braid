import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { BUILTIN_CONFIG } from '../../src/config-defaults.mjs';
import { loadEffectiveConfig, patchGlobalConfig } from '../../src/config.mjs';
import { applyDoctorFixes, planDoctorFixes, pruneExpiredJobs } from '../../src/doctor-hygiene.mjs';
import { deleteWorkspaceJobs } from '../../src/job-manage.mjs';
import { maybePruneExpiredJobs, updateState, workspaceStateDir } from '../../src/job-store.mjs';
import { listWorkspaceBoard } from '../../src/sidebar-state.mjs';
import { withTempWorkspace } from '../helpers/sidebar.mjs';

const DAY_MS = 86_400_000;
const isoDaysAgo = (days) => new Date(Date.now() - days * DAY_MS).toISOString();

function writeWorkspaceConfig(repo, config) {
  fs.mkdirSync(path.join(repo, '.braid'), { recursive: true });
  fs.writeFileSync(path.join(repo, '.braid', 'config.json'), JSON.stringify(config));
}

function makeJob(id, extra = {}) {
  return {
    id,
    target: 'agy',
    status: 'done',
    started_at: isoDaysAgo(9),
    finished_at: isoDaysAgo(9),
    ...extra,
  };
}

function stateFile(repo) {
  return path.join(workspaceStateDir(repo), 'state.json');
}

function readState(repo) {
  return JSON.parse(fs.readFileSync(stateFile(repo), 'utf8'));
}

function writeRawState(repo, state) {
  fs.writeFileSync(stateFile(repo), JSON.stringify(state, null, 2) + '\n');
}

function seedFlow(repo) {
  const dir = path.join(workspaceStateDir(repo), 'jobs');
  const flow = makeJob('old', {
    target: 'flow',
    spec_file: path.join(dir, 'old.spec.json'),
    log_file: path.join(dir, 'old.log'),
    result_file: path.join(dir, 'old.result.md'),
    events_file: path.join(dir, 'old.events.jsonl'),
    progress_file: path.join(dir, 'old.progress.json'),
  });
  const files = [
    flow.spec_file,
    flow.log_file,
    flow.result_file,
    flow.events_file,
    flow.progress_file,
    flow.result_file + '.status.json',
    path.join(dir, 'old.trace.json'),
    path.join(dir, 'old.build.test.result.json'),
    path.join(dir, 'old-one.roster.json'),
  ];
  for (const file of files) fs.writeFileSync(file, 'original');
  const fresh = makeJob('fresh', { finished_at: isoDaysAgo(0) });
  writeRawState(repo, { jobs: [flow, fresh], sessions: { old: 'original' } });
  return { files, flow, fresh };
}

for (const mode of ['manual', 'trajectory', 'age', 'count', 'prune']) {
  for (const failure of ['ENOSPC', 'rename']) {
    test(`${mode} cleanup preserves committed artifacts after ${failure}`, async (t) => {
      await withTempWorkspace(async ({ repo }) => {
        writeWorkspaceConfig(repo, { maxRetainedDays: mode === 'age' ? 5 : 0, maxRetainedJobs: 1 });
        const { files } = seedFlow(repo);
        const original = readState(repo);
        const statePath = stateFile(repo);
        const method = failure === 'ENOSPC' ? 'writeFileSync' : 'renameSync';
        const native = fs[method];
        t.mock.method(fs, method, (from, to, ...args) => {
          if (method === 'renameSync' ? to === statePath : from.startsWith(statePath + '.tmp-')) {
            throw Object.assign(new Error(failure), { code: failure });
          }
          return native(from, to, ...args);
        });
        if (mode === 'manual' || mode === 'trajectory') {
          const trajectoryDir = mode === 'trajectory' ? workspaceStateDir(repo) : null;
          const receipt = await deleteWorkspaceJobs(repo, { ids: ['old'], trajectoryDir });
          assert.deepEqual(receipt.deleted, []);
          assert.deepEqual(receipt.failed, [{ id: 'old', error: failure }]);
          assert.equal(receipt.results[0].status, 'failed');
          assert.equal(receipt.results[0].reason, failure);
        } else {
          await assert.rejects(
            async () => {
              if (mode === 'prune') return pruneExpiredJobs(repo, { olderThan: '1d' });
              updateState(() => {}, repo);
            },
            { code: failure }
          );
        }
        assert.deepEqual(readState(repo), original);
        for (const file of files) assert.equal(fs.readFileSync(file, 'utf8'), 'original');
      });
    });
  }
}

test('doctor retries cleanup and protects replaced and shared files', async (t) => {
  await withTempWorkspace(async ({ repo }) => {
    const { files, flow, fresh } = seedFlow(repo);
    fresh.events_file = flow.events_file;
    fresh.workflow = { tasks: { test: { result_ref: files[7] } } };
    writeRawState(repo, { jobs: [flow, fresh] });
    const locked = new Set([flow.log_file, flow.result_file, flow.progress_file]);
    const unlink = fs.unlinkSync;
    const failure = t.mock.method(fs, 'unlinkSync', (file) => {
      if (locked.has(file)) throw Object.assign(new Error('locked'), { code: 'EBUSY' });
      return unlink(file);
    });
    const result = await deleteWorkspaceJobs(repo, { ids: [flow.id] });
    failure.mock.restore();
    assert.deepEqual(result.deleted, [flow.id]);
    assert.deepEqual(readState(repo).jobs, [fresh]);
    assert.equal(fs.existsSync(flow.spec_file), false);
    assert.equal(fs.readFileSync(flow.events_file, 'utf8'), 'original');
    assert.equal(fs.readFileSync(files[7], 'utf8'), 'original');
    assert.equal(planDoctorFixes(repo).job_artifacts.matched.length, 3);
    assert.equal(fs.existsSync(flow.log_file), true);
    fs.writeFileSync(flow.result_file, 'replacement');
    updateState((state) => {
      state.jobs[0].progress_file = flow.progress_file;
    }, repo);
    assert.equal(applyDoctorFixes(repo).job_artifacts.removed.length, 1);
    assert.equal(fs.existsSync(flow.log_file), false);
    assert.equal(fs.readFileSync(flow.result_file, 'utf8'), 'replacement');
    assert.equal(fs.readFileSync(flow.progress_file, 'utf8'), 'original');
    assert.equal(applyDoctorFixes(repo).total_applied, 0);
  });
});

test('maxRetainedDays defaults to 5 and accepts 0..365, null resets it', async () => {
  await withTempWorkspace(async ({ repo }) => {
    assert.equal(BUILTIN_CONFIG.maxRetainedDays, 5);
    assert.equal(loadEffectiveConfig({ workspaceRoot: repo }).config.maxRetainedDays, 5);

    patchGlobalConfig({ maxRetainedDays: 0 });
    const zero = loadEffectiveConfig({ workspaceRoot: repo });
    assert.equal(zero.config.maxRetainedDays, 0);
    assert.equal(zero.overrides.maxRetainedDays.scope, 'global');

    patchGlobalConfig({ maxRetainedDays: 365 });
    assert.equal(loadEffectiveConfig({ workspaceRoot: repo }).config.maxRetainedDays, 365);

    patchGlobalConfig({ maxRetainedDays: null });
    assert.equal(loadEffectiveConfig({ workspaceRoot: repo }).config.maxRetainedDays, 5);

    for (const bad of [-1, 366, 1.5, '5']) {
      assert.throws(
        () => patchGlobalConfig({ maxRetainedDays: bad }),
        /invalid maxRetainedDays \(expected integer 0\.\.365\)/u
      );
    }
  });
});

test('updateState prunes stale jobs with artifacts and sessions', async () => {
  await withTempWorkspace(async ({ repo }) => {
    const resultFile = path.join(workspaceStateDir(repo), 'jobs', 'old.result.json');
    fs.writeFileSync(resultFile, 'old result');
    fs.writeFileSync(`${resultFile}.status.json`, '{"status":"done"}');

    updateState((state) => {
      state.jobs.push(
        makeJob('old-job', { result_file: resultFile }),
        makeJob('fresh-job', { started_at: isoDaysAgo(1), finished_at: isoDaysAgo(1) })
      );
      state.sessions['old-job'] = { session_id: 'old' };
      state.sessions['fresh-job'] = { session_id: 'fresh' };
      state.steer_receipts = [{ job_id: 'old-job' }, { job_id: 'fresh-job' }];
    }, repo);

    const after = readState(repo);
    assert.deepEqual(
      after.jobs.map((job) => job.id),
      ['fresh-job']
    );
    assert.equal(after.sessions['old-job'], undefined);
    assert.equal(after.sessions['fresh-job'].session_id, 'fresh');
    assert.deepEqual(after.steer_receipts, [{ job_id: 'fresh-job' }]);
    assert.equal(fs.existsSync(resultFile), false);
    assert.equal(fs.existsSync(`${resultFile}.status.json`), false);
  });
});

test('archived, running and recently-finished threads survive the age sweep', async () => {
  await withTempWorkspace(async ({ repo }) => {
    updateState((state) => {
      state.jobs.push(
        makeJob('archived-1', { archived_at: isoDaysAgo(9) }),
        makeJob('running-1', { status: 'running', pid: process.pid }),
        makeJob('thread-old', { continued_from: 'thread-new' }),
        makeJob('thread-new', { started_at: isoDaysAgo(1), finished_at: isoDaysAgo(1) })
      );
    }, repo);

    const ids = readState(repo)
      .jobs.map((job) => job.id)
      .sort();
    assert.deepEqual(ids, ['archived-1', 'running-1', 'thread-new', 'thread-old']);
  });
});

test('maxRetainedDays: 0 disables the age sweep entirely', async () => {
  await withTempWorkspace(async ({ repo }) => {
    writeWorkspaceConfig(repo, { maxRetainedDays: 0 });
    updateState((state) => state.jobs.push(makeJob('very-old')), repo);
    assert.deepEqual(
      readState(repo).jobs.map((job) => job.id),
      ['very-old']
    );
    assert.equal(maybePruneExpiredJobs(repo, { minIntervalMs: 0 }), false);
  });
});

test('maybePruneExpiredJobs sweeps once, then reports no work', async () => {
  await withTempWorkspace(async ({ repo }) => {
    writeRawState(repo, { jobs: [makeJob('stale-2')], sessions: {} });
    assert.equal(maybePruneExpiredJobs(repo, { minIntervalMs: 0 }), true);
    assert.deepEqual(readState(repo).jobs, []);
    assert.equal(maybePruneExpiredJobs(repo, { minIntervalMs: 0 }), false);
  });
});

test('listWorkspaceBoard monitors jobs without pruning the trajectory', async () => {
  await withTempWorkspace(async ({ repo }) => {
    writeRawState(repo, {
      jobs: [
        makeJob('stale-1'),
        makeJob('fresh-1', { started_at: isoDaysAgo(1), finished_at: isoDaysAgo(1) }),
      ],
      sessions: { 'stale-1': { session_id: 'stale' } },
    });

    const board = listWorkspaceBoard(repo);
    assert.deepEqual(
      board.jobs.map((job) => job.id),
      ['fresh-1', 'stale-1']
    );
    const persisted = readState(repo);
    assert.deepEqual(persisted.jobs.map((job) => job.id).sort(), ['fresh-1', 'stale-1']);
    assert.equal(persisted.sessions['stale-1'].session_id, 'stale');
  });
});
