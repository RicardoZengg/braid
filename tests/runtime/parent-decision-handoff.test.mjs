import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { updateState, workspaceStateDir } from '../helpers/state.mjs';
import { runBraidInHome, withTempWorkspace } from '../helpers/sidebar.mjs';

function decisionTag(payload) {
  return `<braid-decision>${JSON.stringify(payload)}</braid-decision>`;
}

function seedJob(repo, fields) {
  const jobsDir = path.join(workspaceStateDir(repo), 'jobs');
  fs.mkdirSync(jobsDir, { recursive: true });
  const paths = {
    spec_file: path.join(jobsDir, `${fields.id}.spec.json`),
    log_file: path.join(jobsDir, `${fields.id}.log`),
    result_file: path.join(jobsDir, `${fields.id}.result.md`),
    progress_file: path.join(jobsDir, `${fields.id}.progress.json`),
    events_file: path.join(jobsDir, `${fields.id}.events.jsonl`),
  };
  updateState((state) => {
    state.jobs.push({
      target: 'codex',
      cwd: repo,
      readonly: false,
      started_at: new Date(Date.now() - 30_000).toISOString(),
      ...paths,
      ...fields,
    });
  }, repo);
  return { id: fields.id, ...paths };
}

function writeProgress(job, snapshot) {
  fs.writeFileSync(job.progress_file, JSON.stringify(snapshot));
}

function runBraid(repo, home, args) {
  return runBraidInHome(args, { cwd: repo, home, env: { BRAID_STALL_WARN_MS: '' } });
}

test('braid wait exits 5 on a pending decision and prints the resume instruction', async () => {
  await withTempWorkspace(async ({ repo, home }) => {
    const job = seedJob(repo, { id: 'decision-1', status: 'running', pid: process.pid });
    writeProgress(job, {
      live_state: 'responding',
      last_event_at: new Date().toISOString(),
      latest_text: {
        text: `I need a choice.\n${decisionTag({
          kind: 'option',
          summary: 'Which transport should the client use?',
          options: ['A: HTTP/2', 'B: stdio'],
        })}\nEnding my turn here.`,
      },
    });

    const res = runBraid(repo, home, ['wait', 'decision-1', '--timeout', '30s']);
    assert.equal(res.code, 5, `${res.stdout}\n${res.stderr}`);
    assert.ok(Buffer.byteLength(res.stdout, 'utf8') <= 8192, 'wait body stays bounded');
    const body = JSON.parse(res.stdout);
    assert.equal(body.early_exit, true);
    assert.equal(body.early_exit_reason, 'pending_decision');
    assert.equal(body.pending_decision.kind, 'option');
    assert.deepEqual(body.pending_decision.options, ['A: HTTP/2', 'B: stdio']);
    assert.equal(body.pending_decision.resume, 'braid continue --id decision-1');
    assert.match(body.hint, /braid continue --id decision-1/u);
  });
});

test('batch wait names the pending decision of a running sibling', async () => {
  await withTempWorkspace(async ({ repo, home }) => {
    const decider = seedJob(repo, { id: 'batch-decision-1', status: 'running', pid: process.pid });
    const other = seedJob(repo, { id: 'batch-normal-1', status: 'running', pid: process.pid });
    writeProgress(decider, {
      live_state: 'responding',
      last_event_at: new Date().toISOString(),
      pending_decision: {
        kind: 'option',
        summary: 'Which branch should the release ship from?',
        options: ['A: main', 'B: release'],
      },
    });
    writeProgress(other, {
      live_state: 'thinking',
      last_event_at: new Date().toISOString(),
    });

    const res = runBraid(repo, home, [
      'wait',
      'batch-decision-1',
      'batch-normal-1',
      '--timeout',
      '30s',
    ]);
    assert.equal(res.code, 5, `${res.stdout}\n${res.stderr}`);
    const body = JSON.parse(res.stdout);
    assert.equal(body.early_exit, true);
    assert.equal(body.early_exit_reason, 'pending_decision');
    assert.deepEqual(body.trigger_job_ids, ['batch-decision-1']);
    assert.equal(body.pending_decisions[0].job_id, 'batch-decision-1');
    assert.equal(body.pending_decisions[0].kind, 'option');
    assert.equal(body.pending_decisions[0].resume, 'braid continue --id batch-decision-1');
  });
});

test('braid wait exits 5 on a stuck notice and on a sustained stall', async () => {
  await withTempWorkspace(async ({ repo, home }) => {
    const noticed = seedJob(repo, { id: 'stuck-1', status: 'running', pid: process.pid });
    writeProgress(noticed, {
      live_state: 'tool_running',
      last_event_at: new Date().toISOString(),
      stuck_notice: { pattern: 'repeated_error', count: 3, tool: 'bash' },
    });
    const notice = runBraid(repo, home, ['wait', 'stuck-1', '--timeout', '30s']);
    assert.equal(notice.code, 5, `${notice.stdout}\n${notice.stderr}`);
    assert.equal(JSON.parse(notice.stdout).early_exit_reason, 'stuck_notice');

    const stalled = seedJob(repo, { id: 'stalled-1', status: 'running', pid: process.pid });
    writeProgress(stalled, {
      live_state: 'stalled',
      last_event_at: new Date(Date.now() - 400_000).toISOString(),
    });
    const stall = runBraid(repo, home, ['wait', 'stalled-1', '--timeout', '30s']);
    assert.equal(stall.code, 5, `${stall.stdout}\n${stall.stderr}`);
    assert.equal(JSON.parse(stall.stdout).early_exit_reason, 'stalled');
  });
});

test('a normal running job keeps the plain wait budget without an early exit', async () => {
  await withTempWorkspace(async ({ repo, home }) => {
    const job = seedJob(repo, { id: 'normal-1', status: 'running', pid: process.pid });
    writeProgress(job, {
      live_state: 'thinking',
      last_event_at: new Date().toISOString(),
      latest_text: { text: 'working on the task' },
    });
    const res = runBraid(repo, home, ['wait', 'normal-1', '--timeout', '1200ms']);
    assert.equal(res.code, 2, `${res.stdout}\n${res.stderr}`);
    const body = JSON.parse(res.stdout);
    assert.equal(body.status, 'running');
    assert.equal(body.early_exit, undefined);
    assert.equal(body.pending_decision, undefined);
  });
});

test('observe carries the pending decision for a paused staged flow', async () => {
  await withTempWorkspace(async ({ repo, home }) => {
    const job = seedJob(repo, {
      id: 'flow-paused-1',
      target: 'flow',
      status: 'running',
      pid: process.pid,
      workflow: { phase: 'waiting_approval', waiting_stage: 'ship' },
    });
    writeProgress(job, { live_state: 'waiting_approval', last_event_at: new Date().toISOString() });

    const res = runBraid(repo, home, ['observe', 'flow-paused-1']);
    assert.equal(res.code, 2, `${res.stdout}\n${res.stderr}`);
    assert.ok(Buffer.byteLength(res.stdout, 'utf8') <= 8192, 'observe body stays bounded');
    const body = JSON.parse(res.stdout);
    assert.equal(body.pending_decision.kind, 'approval');
    assert.equal(body.pending_decision.resume, 'braid flow approve flow-paused-1 ship');
  });
});

test('a settled job keeps its exit code when its deliverable raised a decision', async () => {
  await withTempWorkspace(async ({ repo, home }) => {
    const job = seedJob(repo, { id: 'settled-1', status: 'done', pid: 0 });
    fs.writeFileSync(
      job.result_file,
      `Status: DONE_WITH_CONCERNS\nWaiting for a human.\n${decisionTag({
        kind: 'option',
        summary: 'Roll back or keep the migration?',
        options: ['A: roll back', 'B: keep'],
      })}\n`
    );
    fs.writeFileSync(`${job.result_file}.status.json`, JSON.stringify({ status: 'done' }));

    const res = runBraid(repo, home, ['wait', 'settled-1', '--timeout', '10s']);
    assert.equal(res.code, 0, `${res.stdout}\n${res.stderr}`);
    const res2 = runBraid(repo, home, ['observe', 'settled-1']);
    const body = JSON.parse(res2.stdout);
    assert.equal(body.status, 'done');
    assert.equal(body.pending_decision.kind, 'option');
    assert.equal(body.pending_decision.resume, 'braid continue --id settled-1');
  });
});
