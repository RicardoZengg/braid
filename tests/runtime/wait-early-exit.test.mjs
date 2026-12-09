import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  boundBatchRunningSummary,
  buildBatchEarlyExitSummary,
  findEarlyExitTrigger,
} from '../../src/batch-wait.mjs';
import { updateState, workspaceStateDir } from '../../src/job-store.mjs';
import { callTool, TOOLS } from '../../src/mcp/tools.mjs';
import { parseCliArgs } from '../../src/cli-args.mjs';
import { runBraidInHome, withTempWorkspace } from '../helpers/sidebar.mjs';

const WAIT_SCHEMA_BUDGET_BYTES = 2048;

function entry(id, status, workflow = null) {
  return { id, job: { id, ...(workflow ? { workflow } : {}) }, status };
}

test('findEarlyExitTrigger blocks on attention/approval, widens to errors with failFast', () => {
  const running = entry('a', 'running');
  const attention = entry('b', 'attention');
  const approval = entry('c', 'running', { phase: 'waiting_approval' });
  const failed = entry('d', 'error');
  const crashed = entry('e', 'crashed');

  assert.equal(findEarlyExitTrigger([running], false), null);
  assert.deepEqual(findEarlyExitTrigger([running, attention], false), {
    reason: 'attention',
    exitCode: 5,
    triggerIds: ['b'],
  });
  assert.deepEqual(findEarlyExitTrigger([running, approval], false), {
    reason: 'waiting_approval',
    exitCode: 5,
    triggerIds: ['c'],
  });
  assert.deepEqual(
    findEarlyExitTrigger([running, failed], false),
    null,
    'errors wait for allSettled'
  );
  assert.deepEqual(findEarlyExitTrigger([running, failed, crashed], true), {
    reason: 'fail_fast',
    exitCode: 3,
    triggerIds: ['d', 'e'],
  });
  assert.equal(
    findEarlyExitTrigger([attention, failed], false),
    null,
    'nothing is running, so the batch is settled rather than blocked'
  );
});

test('early-exit summaries stay bounded and report the trigger set', () => {
  const entries = [
    entry('done-1', 'done'),
    entry('attn-1', 'attention'),
    entry('run-1', 'running'),
  ];
  const summary = buildBatchEarlyExitSummary(entries, {
    reason: 'attention',
    exitCode: 5,
    triggerIds: ['attn-1'],
  });
  assert.equal(summary.status, 'attention');
  assert.equal(summary.early_exit, true);
  assert.equal(summary.early_exit_reason, 'attention');
  assert.deepEqual(summary.trigger_job_ids, ['attn-1']);
  assert.deepEqual(summary.completed_ids, ['done-1', 'attn-1']);
  assert.deepEqual(summary.pending_ids, ['run-1']);
  assert.ok(Buffer.byteLength(JSON.stringify(summary) + '\n', 'utf8') <= 8192);
  assert.equal(boundBatchRunningSummary(summary).status, 'attention');
});

test('early-exit hints name the trigger but only re-wait the pending IDs', () => {
  const entries = [
    entry('done-1', 'done'),
    entry('attn-1', 'attention'),
    entry('run-1', 'running'),
    entry('run-2', 'running'),
  ];
  const attention = buildBatchEarlyExitSummary(entries, {
    reason: 'attention',
    exitCode: 5,
    triggerIds: ['attn-1'],
  });
  assert.match(attention.hint, /Early exit on attention \(attn-1\); 2 job\(s\) still running\./u);
  assert.match(attention.hint, /Handle the trigger job\(s\) first, or run /u);
  assert.match(
    attention.hint,
    /`braid wait run-1 run-2` to wait only on remaining running jobs\./u
  );
  assert.doesNotMatch(attention.hint, /braid wait[^`]*attn-1/u);

  const approval = buildBatchEarlyExitSummary(entries, {
    reason: 'waiting_approval',
    exitCode: 5,
    triggerIds: ['appr-1'],
  });
  assert.match(approval.hint, /Early exit on waiting_approval \(appr-1\)/u);
  assert.doesNotMatch(approval.hint, /braid wait[^`]*appr-1/u);

  const failFast = buildBatchEarlyExitSummary(
    [entry('fail-1', 'error'), entry('run-1', 'running')],
    { reason: 'fail_fast', exitCode: 3, triggerIds: ['fail-1'] }
  );
  assert.equal(failFast.status, 'error');
  assert.match(
    failFast.hint,
    /Early exit on fail_fast \(fail-1\); 1 job\(s\) still running\. Inspect failed job\(s\), or run `braid wait run-1` to wait only on remaining running jobs\./u
  );
  assert.doesNotMatch(failFast.hint, /braid wait[^`]*fail-1/u);

  // Nothing left running: no misleading re-wait command, just a closing period.
  const settled = buildBatchEarlyExitSummary([entry('attn-1', 'attention')], {
    reason: 'attention',
    exitCode: 5,
    triggerIds: ['attn-1'],
  });
  assert.match(settled.hint, /Handle the trigger job\(s\) first\.$/u);
  assert.doesNotMatch(settled.hint, /braid wait/u);
});

function seedJob(repo, fields) {
  const jobsDir = path.join(workspaceStateDir(repo), 'jobs');
  fs.mkdirSync(jobsDir, { recursive: true });
  updateState((state) => {
    state.jobs.push({
      target: 'flow',
      cwd: repo,
      started_at: new Date(Date.now() - 30_000).toISOString(),
      spec_file: path.join(jobsDir, `${fields.id}.spec.json`),
      log_file: path.join(jobsDir, `${fields.id}.log`),
      result_file: path.join(jobsDir, `${fields.id}.result.md`),
      progress_file: path.join(jobsDir, `${fields.id}.progress.json`),
      events_file: path.join(jobsDir, `${fields.id}.events.jsonl`),
      ...fields,
    });
  }, repo);
}

function runBraid(repo, home, args, env = {}) {
  return runBraidInHome(args, { cwd: repo, home, env });
}

function sendJob(repo, home, args, env = {}) {
  const res = runBraid(repo, home, ['send', '--json', ...args], env);
  assert.equal(res.code, 0, res.stderr);
  return JSON.parse(res.stdout).job_id;
}

function cancelJob(repo, home, id) {
  runBraid(repo, home, ['cancel', id]);
  runBraid(repo, home, ['wait', id, '--timeout', '5s']);
}

test('batch wait returns exit 5 on a staged approval instead of blocking on siblings', async () => {
  await withTempWorkspace(async ({ repo, home }) => {
    const hangId = sendJob(repo, home, ['--to', 'codex', '--readonly', '--prompt', 'HANG'], {
      FAKE_CODEX_HANG: '1',
    });
    try {
      seedJob(repo, {
        id: 'flow-approval-1',
        status: 'running',
        pid: process.pid,
        workflow: { phase: 'waiting_approval' },
      });
      const res = runBraid(repo, home, ['wait', 'flow-approval-1', hangId, '--timeout', '20s']);
      assert.equal(res.code, 5, `${res.stdout}\n${res.stderr}`);
      assert.ok(Buffer.byteLength(res.stdout, 'utf8') <= 8192);
      const summary = JSON.parse(res.stdout);
      assert.equal(summary.status, 'attention');
      assert.equal(summary.early_exit, true);
      assert.equal(summary.early_exit_reason, 'waiting_approval');
      assert.deepEqual(summary.trigger_job_ids, ['flow-approval-1']);
      assert.ok(summary.pending_ids.includes(hangId));
    } finally {
      cancelJob(repo, home, hangId);
    }
  });
});

test('batch wait returns exit 5 as soon as one job needs attention', async () => {
  await withTempWorkspace(async ({ repo, home }) => {
    const hangId = sendJob(repo, home, ['--to', 'codex', '--readonly', '--prompt', 'HANG'], {
      FAKE_CODEX_HANG: '1',
    });
    try {
      seedJob(repo, {
        id: 'agy-attention-1',
        target: 'agy',
        status: 'attention',
        reason: 'response_timeout',
        finished_at: new Date().toISOString(),
      });
      const res = runBraid(repo, home, ['wait', 'agy-attention-1', hangId, '--timeout', '20s']);
      assert.equal(res.code, 5, `${res.stdout}\n${res.stderr}`);
      const summary = JSON.parse(res.stdout);
      assert.equal(summary.early_exit_reason, 'attention');
      assert.deepEqual(summary.trigger_job_ids, ['agy-attention-1']);
      assert.ok(summary.pending_ids.includes(hangId));
      assert.match(summary.hint, new RegExp(`braid wait ${hangId}`, 'u'));
      assert.doesNotMatch(summary.hint, /braid wait[^`]*agy-attention-1/u);
    } finally {
      cancelJob(repo, home, hangId);
    }
  });
});

test('--fail-fast returns exit 3 on the first error while a sibling runs', async () => {
  await withTempWorkspace(async ({ repo, home }) => {
    const hangId = sendJob(repo, home, ['--to', 'codex', '--readonly', '--prompt', 'HANG'], {
      FAKE_CODEX_HANG: '1',
    });
    try {
      const failId = sendJob(repo, home, ['--to', 'agy', '--readonly', '--prompt', 'EARLY_FAIL'], {
        FAKE_AGY_FAIL: '1',
      });

      const fast = runBraid(repo, home, [
        'wait',
        failId,
        hangId,
        '--fail-fast',
        '--timeout',
        '20s',
      ]);
      assert.equal(fast.code, 3, `${fast.stdout}\n${fast.stderr}`);
      const summary = JSON.parse(fast.stdout);
      assert.equal(summary.status, 'error');
      assert.equal(summary.early_exit, true);
      assert.equal(summary.early_exit_reason, 'fail_fast');
      assert.deepEqual(summary.trigger_job_ids, [failId]);
      assert.ok(summary.pending_ids.includes(hangId));

      // Without `--fail-fast` the same pair keeps waiting and times out as `running` (exit 2).
      const slow = runBraid(repo, home, ['wait', failId, hangId, '--timeout', '1200ms']);
      assert.equal(slow.code, 2, `${slow.stdout}\n${slow.stderr}`);
      const timedOut = JSON.parse(slow.stdout);
      assert.equal(timedOut.status, 'running');
      assert.equal(timedOut.early_exit, undefined);
      // The timeout summary must describe the freshest snapshot, not the pre-timeout read.
      assert.deepEqual(timedOut.pending_ids, [hangId]);
      assert.deepEqual(timedOut.completed_ids, [failId]);
    } finally {
      cancelJob(repo, home, hangId);
    }
  });
});

test('a fully settled batch still writes deliverables with no early exit', async () => {
  await withTempWorkspace(async ({ repo, home }) => {
    const first = sendJob(repo, home, ['--to', 'agy', '--readonly', '--prompt', 'FIRST_OK']);
    const second = sendJob(repo, home, ['--to', 'agy', '--readonly', '--prompt', 'SECOND_OK']);
    const res = runBraid(repo, home, ['wait', first, second, '--timeout', '20s']);
    assert.equal(res.code, 0, `${res.stdout}\n${res.stderr}`);
    assert.doesNotMatch(res.stdout, /"early_exit"/u);
    const sections = res.stdout.split('\n---\n\n');
    assert.equal(sections.length, 2);
    assert.match(sections[0], /FIRST_OK/u);
    assert.match(sections[1], /SECOND_OK/u);
  });
});

test('braid_wait exposes fail_fast in schema and forwards --fail-fast to the CLI', async () => {
  const tool = TOOLS.find((entry) => entry.name === 'braid_wait');
  assert.ok(tool, 'braid_wait tool missing');
  assert.equal(tool.inputSchema.properties.fail_fast.type, 'boolean');
  assert.match(tool.inputSchema.properties.fail_fast.description, /first error|blocking/u);
  assert.ok(
    Buffer.byteLength(JSON.stringify(tool.inputSchema), 'utf8') <= WAIT_SCHEMA_BUDGET_BYTES,
    'braid_wait schema must stay small'
  );
  assert.equal(parseCliArgs(['wait', 'abc', '--fail-fast']).opts.failFast, true);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'braid-wait-mcp-'));
  try {
    const stub = path.join(tmp, 'stub.mjs');
    fs.writeFileSync(stub, 'process.stdout.write(JSON.stringify(process.argv.slice(2)));\n');
    const res = await callTool(stub, 'braid_wait', { cwd: tmp, id: 'job-1', fail_fast: true }, {});
    assert.equal(res.isError, false);
    const forwarded = JSON.parse(res.content[0].text.split('\n').slice(1).join('\n'));
    assert.deepEqual(forwarded, ['wait', 'job-1', '--timeout', '20m', '--fail-fast']);

    const plain = await callTool(stub, 'braid_wait', { cwd: tmp, id: 'job-1' }, {});
    const plainArgs = JSON.parse(plain.content[0].text.split('\n').slice(1).join('\n'));
    assert.deepEqual(plainArgs, ['wait', 'job-1', '--timeout', '20m']);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
