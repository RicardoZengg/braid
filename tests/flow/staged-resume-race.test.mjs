import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  attachStagedFlowResumePid,
  cancelStagedWorkflowCheckpoint,
  claimStagedFlowResume,
  releaseStagedFlowResumeClaim,
  saveWorkflowCheckpoint,
} from '../../src/flow/checkpoint.mjs';
import { resumeStagedFlowWorker } from '../../src/flow/staged-runner.mjs';
import { loadState, updateState, workspaceStateDir } from '../../src/job-store.mjs';
import { withTempWorkspace } from '../helpers/sidebar.mjs';

function saveFlowJob(repo, id, overrides = {}) {
  const dir = path.join(workspaceStateDir(repo), 'jobs');
  fs.mkdirSync(dir, { recursive: true });
  const specFile = path.join(dir, `${id}.spec.json`);
  fs.writeFileSync(specFile, '{}');
  const job = {
    id,
    target: 'flow',
    status: 'canceled',
    cwd: repo,
    started_at: new Date(Date.now() - 60_000).toISOString(),
    finished_at: new Date().toISOString(),
    spec_file: specFile,
    result_file: path.join(dir, `${id}.result.md`),
    log_file: path.join(dir, `${id}.log`),
    workflow: { phase: 'running', waiting_stage: null, execution_seq: 1, stages: [], tasks: {} },
    ...overrides,
  };
  updateState((state) => state.jobs.push(job), repo);
  return job;
}

const readJob = (repo, id) => loadState(repo).jobs.find((job) => job.id === id);

// A PID no OS can hand out, so the superseded child's `signalGroup` call is a no-op.
const UNREACHABLE_PID = 9_999_999;

test('a stale generation never overwrites the newest checkpoint', async () => {
  await withTempWorkspace(async ({ repo }) => {
    saveFlowJob(repo, 'flow-cas');
    const before = readJob(repo, 'flow-cas');
    assert.equal(before.workflow.execution_seq, 1);

    // A second resume bumps the generation while the old parent worker still runs.
    const claim = claimStagedFlowResume('flow-cas', repo);
    assert.equal(claim.claimed, true);
    assert.equal(claim.execution_seq, 2);

    const staleWf = { ...before.workflow, phase: 'failed', error: 'stale write' };
    assert.deepEqual(saveWorkflowCheckpoint('flow-cas', staleWf, repo, { expectedSeq: 1 }), {
      stale: true,
    });
    const untouched = readJob(repo, 'flow-cas');
    assert.equal(untouched.workflow.phase, 'running');
    assert.equal(untouched.workflow.error, undefined);
    assert.equal(untouched.workflow.execution_seq, 2);

    // The generation that owns the claim still writes.
    const saved = saveWorkflowCheckpoint(
      'flow-cas',
      { ...untouched.workflow, phase: 'done' },
      repo,
      { expectedSeq: 2 }
    );
    assert.equal(saved.phase, 'done');
    assert.equal(readJob(repo, 'flow-cas').workflow.phase, 'done');
  });
});

test('a resume superseded mid-spawn reports already_running without a pid', async () => {
  await withTempWorkspace(async ({ repo }) => {
    saveFlowJob(repo, 'flow-supersede');
    const res = resumeStagedFlowWorker('flow-supersede', repo, {
      spawnWorker: () => {
        // A newer generation takes over while this child is still spawning.
        updateState((state) => {
          const job = state.jobs.find((entry) => entry.id === 'flow-supersede');
          job.status = 'error';
          job.pid = null;
        }, repo);
        const takeover = claimStagedFlowResume('flow-supersede', repo);
        assert.equal(takeover.claimed, true);
        return { pid: UNREACHABLE_PID };
      },
    });

    assert.equal(res.ok, true);
    assert.equal(res.already_running, true);
    assert.equal(res.pid, undefined, 'the superseded child is never reported as the running pid');
    const job = readJob(repo, 'flow-supersede');
    assert.equal(job.pid, null, 'the stale pid is not attached');
    assert.equal(job.workflow.execution_seq, 3, 'the newer generation owns the record');
  });
});

test('a second resume never spawns a second parent worker', async () => {
  await withTempWorkspace(async ({ repo }) => {
    saveFlowJob(repo, 'flow-race');
    const spawns = [];
    // A live PID keeps `liveJobStatus` honest, exactly like a real spawned worker.
    const spawnWorker = (id) => {
      spawns.push(id);
      return { pid: process.pid };
    };

    const first = resumeStagedFlowWorker('flow-race', repo, { spawnWorker });
    assert.equal(first.ok, true, first.error);
    assert.equal(first.pid, process.pid);
    assert.equal(first.status, 'running');

    const second = resumeStagedFlowWorker('flow-race', repo, { spawnWorker });
    assert.equal(second.ok, true);
    assert.equal(second.already_running, true);
    assert.equal(second.pid, undefined);

    assert.deepEqual(spawns, ['flow-race'], 'only the first resume spawns');
    const job = readJob(repo, 'flow-race');
    assert.equal(job.pid, process.pid);
    assert.equal(job.workflow.execution_seq, 2, 'one generation bump per resume');
    assert.equal(job.workflow.resume_claim_token, undefined, 'the claim is consumed by the PID');
  });
});

test('the claim is single-generation even before the PID is attached', async () => {
  await withTempWorkspace(async ({ repo }) => {
    saveFlowJob(repo, 'flow-claim');

    const first = claimStagedFlowResume('flow-claim', repo);
    assert.equal(first.ok, true);
    assert.equal(first.claimed, true);
    assert.equal(first.execution_seq, 2);
    assert.ok(first.claim_token);

    const second = claimStagedFlowResume('flow-claim', repo);
    assert.equal(second.ok, true);
    assert.equal(second.claimed, false);
    assert.equal(second.already_running, true);
    assert.equal(readJob(repo, 'flow-claim').workflow.execution_seq, 2);
  });
});

test('a stale generation can never overwrite the newest PID', async () => {
  await withTempWorkspace(async ({ repo }) => {
    saveFlowJob(repo, 'flow-gen');

    const first = claimStagedFlowResume('flow-gen', repo);
    assert.equal(first.claimed, true);
    // The claimed worker died before its PID landed: the next resume starts a new generation.
    updateState((state) => {
      const job = state.jobs.find((entry) => entry.id === 'flow-gen');
      job.status = 'error';
      job.pid = null;
    }, repo);
    const second = claimStagedFlowResume('flow-gen', repo);
    assert.equal(second.claimed, true);
    assert.equal(second.execution_seq, first.execution_seq + 1);

    const stale = attachStagedFlowResumePid('flow-gen', repo, {
      claimToken: first.claim_token,
      executionSeq: first.execution_seq,
      pid: 1111,
    });
    assert.deepEqual(stale, { ok: false, stale: true });
    const untouched = readJob(repo, 'flow-gen');
    assert.equal(untouched.pid, null);
    assert.equal(untouched.workflow.execution_seq, second.execution_seq);

    const fresh = attachStagedFlowResumePid('flow-gen', repo, {
      claimToken: second.claim_token,
      executionSeq: second.execution_seq,
      pid: 2222,
    });
    assert.equal(fresh.ok, true);
    assert.equal(readJob(repo, 'flow-gen').pid, 2222);

    // A release after the claim was consumed is stale too: it must not rewrite the record.
    const lateRelease = releaseStagedFlowResumeClaim('flow-gen', repo, {
      claimToken: second.claim_token,
      executionSeq: second.execution_seq,
      error: 'late failure',
    });
    assert.deepEqual(lateRelease, { ok: false, stale: true });
    assert.equal(readJob(repo, 'flow-gen').status, 'running');
  });
});

test('a failed spawn rolls the claim back so a retry can spawn', async () => {
  await withTempWorkspace(async ({ repo }) => {
    saveFlowJob(repo, 'flow-retry');

    const failed = resumeStagedFlowWorker('flow-retry', repo, {
      spawnWorker: () => {
        throw new Error('spawn exploded');
      },
    });
    assert.equal(failed.ok, false);
    assert.match(failed.error, /spawn exploded/u);

    const afterFailure = readJob(repo, 'flow-retry');
    assert.equal(afterFailure.status, 'error');
    assert.equal(afterFailure.reason, 'spawn exploded');
    assert.equal(afterFailure.workflow.phase, 'failed');
    assert.equal(afterFailure.workflow.resume_claim_token, undefined);

    const spawns = [];
    const retried = resumeStagedFlowWorker('flow-retry', repo, {
      spawnWorker: () => {
        spawns.push(1);
        return { pid: process.pid };
      },
    });
    assert.equal(retried.ok, true, retried.error);
    assert.equal(spawns.length, 1);
    const final = readJob(repo, 'flow-retry');
    assert.equal(final.status, 'running');
    assert.equal(final.pid, process.pid);
    assert.equal(final.workflow.phase, 'running');
  });
});

test('approval inside the claim keeps approved_stage, already_approved and one bump', async () => {
  await withTempWorkspace(async ({ repo }) => {
    saveFlowJob(repo, 'flow-approve', {
      status: 'attention',
      reason: 'waiting_approval',
      workflow: {
        phase: 'waiting_approval',
        waiting_stage: 'ship',
        execution_seq: 3,
        stages: [
          {
            key: 'ship',
            title: 'Ship',
            requires_approval: true,
            phase: 'waiting_approval',
            approved_at: null,
            approved_via: null,
          },
        ],
        tasks: {},
      },
    });

    const first = resumeStagedFlowWorker('flow-approve', repo, {
      approveStageKey: 'ship',
      spawnWorker: () => ({ pid: process.pid }),
    });
    assert.equal(first.ok, true, first.error);
    assert.equal(first.approved_stage, 'ship');
    const approved = readJob(repo, 'flow-approve');
    assert.equal(approved.workflow.execution_seq, 4, 'approval and resume bump once in total');
    assert.equal(approved.workflow.waiting_stage, null);
    assert.ok(approved.workflow.stages[0].approved_at);
    assert.equal(approved.workflow.stages[0].approved_via, 'ui');

    const second = resumeStagedFlowWorker('flow-approve', repo, {
      approveStageKey: 'ship',
      spawnWorker: () => {
        throw new Error('a duplicate approval must not spawn');
      },
    });
    assert.equal(second.ok, true);
    assert.equal(second.already_running, true);
    assert.equal(second.already_approved, true);
    assert.equal(second.approved_stage, 'ship');
    assert.equal(readJob(repo, 'flow-approve').workflow.execution_seq, 4);
  });
});

test('replaying an approval after cancel cannot reclaim the parent worker', async () => {
  await withTempWorkspace(async ({ repo }) => {
    const id = 'flow-canceled-approval';
    saveFlowJob(repo, id, {
      status: 'attention',
      workflow: {
        phase: 'waiting_approval',
        waiting_stage: 'publish',
        execution_seq: 2,
        stages: [
          { key: 'ship', phase: 'done', approved_at: new Date().toISOString() },
          { key: 'publish', phase: 'waiting_approval' },
        ],
        tasks: {},
      },
    });
    const canceled = cancelStagedWorkflowCheckpoint(id, repo);
    assert.equal(canceled.ok, true);
    const replay = claimStagedFlowResume(id, repo, { approveStageKey: 'ship' });
    assert.equal(replay.ok, false);
    assert.match(replay.error, /canceled/u);
    const saved = readJob(repo, id);
    assert.equal(saved.status, 'canceled');
    assert.equal(saved.workflow.execution_seq, canceled.execution_seq);
  });
});

test('M03/M05: unknown Flow cancellation keeps the generation and report barrier', async () => {
  await withTempWorkspace(async ({ repo }) => {
    const { cancelStagedFlowRun } = await import('../../src/flow/staged-runner.mjs');
    const { finishJob } = await import('../../src/job-store.mjs');
    const job = saveFlowJob(repo, 'flow-unregistered', {
      status: 'running',
      pid: null,
      finished_at: null,
    });
    const res = await cancelStagedFlowRun(job.id, repo, { graceMs: 0 });
    assert.equal(res.ok, false);
    assert.match(res.error, /unverified/);
    const saved = readJob(repo, job.id);
    assert.equal(saved.workflow.execution_seq, 1);
    assert.equal(saved.workflow.phase, 'running');
    assert.ok(saved.cancel_requested_at);
    assert.equal(
      finishJob(job.id, 'old', { status: 'done' }, repo, {
        expectedWorker: { ...job, started_at: 'old' },
      }),
      null
    );
    assert.equal(fs.existsSync(job.result_file), false);
    assert.equal(fs.existsSync(job.result_file + '.status.json'), false);
  });
});
