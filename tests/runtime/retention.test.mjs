import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { BUILTIN_CONFIG } from '../../src/config-defaults.mjs';
import { loadEffectiveConfig, patchGlobalConfig } from '../../src/config.mjs';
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
    }, repo);

    const after = readState(repo);
    assert.deepEqual(
      after.jobs.map((job) => job.id),
      ['fresh-job']
    );
    assert.equal(after.sessions['old-job'], undefined);
    assert.equal(after.sessions['fresh-job'].session_id, 'fresh');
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

test('listWorkspaceBoard sweeps expired jobs when the board is opened', async () => {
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
      ['fresh-1']
    );
    const persisted = readState(repo);
    assert.deepEqual(
      persisted.jobs.map((job) => job.id),
      ['fresh-1']
    );
    assert.equal(persisted.sessions['stale-1'], undefined);
  });
});
