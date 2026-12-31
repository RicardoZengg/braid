import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import {
  checkMapping,
  scanInventory,
  verifyContracts,
} from '../../scripts/migration/p0-contracts.mjs';

let replay;
function recordings() {
  replay ??= verifyContracts();
  return replay.records;
}

test('P0-01 scans distinct public, internal, host and maintenance entry points', () => {
  const inventory = scanInventory();
  const { cli, control, mcp, apps, flow, extra, implicit, background } = inventory;
  assert.equal(cli.length, 28);
  assert.deepEqual(
    cli.filter((name) => name.startsWith('_')),
    ['_flow_worker', '_update_check', '_worker']
  );
  assert.equal(control.length, 39);
  for (const key of ['flow:approve', 'steer:receipt', 'callback:retry', 'trajectory:delete']) {
    assert.ok(control.includes(key), key);
  }
  assert.equal(mcp.length, 14);
  assert.equal(apps.length, 17);
  assert.deepEqual(apps, [...mcp, 'braid_global', 'braid_thread', 'braid_board'].sort());
  assert.deepEqual(flow, ['agent', 'orchestrate', 'refine', 'synthesize']);
  for (const key of ['help', '--version', 'flow resume', 'worktree rm', 'callback retry']) {
    assert.ok(extra.includes(key), key);
  }
  assert.ok(inventory.codex.includes('archive'));
  assert.ok(inventory.dsh.includes('POST /api/braid/ctl'));
  assert.ok(inventory.sidecar.includes('POST /api/trajectory/delete'));
  assert.ok(background.includes('watchDshReportReinject'));
  assert.ok(background.includes('watchWorkerDelivery'));
  assert.deepEqual(implicit, ['pruneOldJobs', 'reconcileDeletedHostSessions', 'writeProbeCache']);
  checkMapping(inventory);
});

test('clean replays keep the read surfaces distinct and reject corrupt state', () => {
  const { empty, missing, legacy, invalid, corrupt } = recordings();
  assert.equal(replay.runs, 2);
  assert.equal(replay.differences, 0);
  assert.equal(empty.cli.exitCode, 0);
  assert.match(empty.cli.stdout, /No braid jobs/);
  assert.deepEqual(empty.list.body.jobs, []);
  assert.equal(missing.detail.status, 404);
  for (const row of [empty, missing, legacy, invalid, corrupt]) {
    for (const entry of Object.values(row)) {
      assert.deepEqual(entry.changes, []);
      assert.equal(entry.dispatches, 0);
    }
  }
  assert.match(missing.cli.stderr, /no job "absent"/);
  assert.equal(missing.fast.output.isError, true);
  assert.equal(missing.fallback.exitCode, 1);
  for (const row of [invalid, corrupt]) {
    assert.equal(row.cli.exitCode, 1);
    assert.match(row.cli.stderr, /JSON|Invalid braid state/u);
    assert.equal(row.fast.exitCode, 1);
    assert.equal(row.fast.output.isError, true);
    assert.equal(row.fallback.output.isError, true);
    assert.match(row.fallback.output.content[0].text, /JSON|Invalid braid state/u);
    assert.match(row.list.error, /JSON|Invalid state file/u);
  }
  const full = JSON.parse(legacy.cli.stdout);
  const slim = JSON.parse(legacy.fast.output.content[0].text);
  assert.equal(full.cwd, '<TMP_ROOT>' + path.sep + 'workspace');
  assert.deepEqual(slim, { id: 'old', target: 'codex', status: 'done', execution_seq: 1 });
  assert.deepEqual(legacy.fallback.output, legacy.fast.output);
  assert.equal(legacy.list.body.jobs[0].id, full.id);
  assert.equal(legacy.detail.body.job.id, full.id);
  assert.equal(legacy.detail.body.job.trajectory_id, legacy.list.body.trajectory_id);
});

test('an approval checkpoint keeps its execution, evidence and non-error MCP exit 5', () => {
  const { approval } = recordings();
  for (const surface of [approval.cli, approval.fast, approval.fallback]) {
    assert.equal(surface.exitCode, 5);
    assert.deepEqual(surface.changes, []);
  }
  assert.equal(approval.fast.output.isError, false);
  assert.deepEqual(approval.fast.output, approval.fallback.output);
  const [job] = approval.list.body.jobs;
  assert.equal(job.status, 'attention');
  assert.equal(job.waiting_approval_count, 1);
  assert.equal(job.trajectory_id, '<TRAJ_1>');
  assert.equal(approval.detail.input.payload.executionId, job.execution_id);
  assert.equal(approval.detail.body.job.recovery.revision, job.recovery.revision);
  const evidence = approval.detail.body.workflow_approval_evidence;
  assert.equal(evidence.approvals[0].waiting_stage.key, 'ship');
  assert.equal(approval.stale.status, 409);
  assert.deepEqual(approval.stale.changes, []);
  assert.equal(approval.stale.dispatches, 0);
});

test('cancel settles at 4; restart and continue each launch exactly one real fake turn', () => {
  const { cancel, restart, followup } = recordings();
  const original = JSON.parse(cancel.cli.send.stdout);
  assert.equal(original.job_id, '<JOB_1>');
  assert.equal(cancel.cli.exitCode, 0);
  assert.equal(cancel.cli.status.exitCode, 4);
  const canceled = JSON.parse(cancel.cli.status.stdout);
  assert.equal(canceled.status, 'canceled');
  assert.equal(canceled.id, original.job_id);
  assert.equal(canceled.started_at, original.started_at);
  assert.ok(cancel.cli.stdout.includes(canceled.pid));
  assert.deepEqual(cancel.cli.launches, ['exec']);
  const second = JSON.parse(restart.cli.stdout);
  assert.equal(second.restarted_from, original.job_id);
  assert.equal(second.job_id, '<JOB_2>');
  assert.equal(restart.cli.job.restarted_from, original.job_id);
  assert.deepEqual(restart.cli.launches, ['exec']);
  assert.match(restart.cli.wait.stdout, /resumed=false/u);
  const third = JSON.parse(followup.fallback.output.content[0].text);
  assert.equal(third.continued_from, second.job_id);
  assert.equal(third.job_id, '<JOB_3>');
  assert.equal(followup.fallback.job.continued_from, second.job_id);
  assert.deepEqual(followup.fallback.launches, ['resume']);
  assert.match(followup.fallback.wait.stdout, /resumed=true/u);
  for (const step of [restart.cli, followup.fallback]) {
    assert.equal(step.job.status, 'done');
    assert.equal(step.dispatches, 1);
    assert.equal(step.wait.exitCode, 0);
    assert.equal(step.job.conversation_id, 'codex-thread-999');
    assert.ok(step.changes.includes(`+home/trajectories/<TRAJ_1>/jobs/${step.job.id}.spec.json`));
  }
});

test('maintenance is recorded separately from queries, including retention side effects', () => {
  const { maintenance } = recordings();
  assert.deepEqual(maintenance.models.changes, ['+home/models-cache.json']);
  assert.equal(maintenance.cached.output.cached, true);
  assert.deepEqual(maintenance.cached.changes, []);
  assert.deepEqual(maintenance.sync.output.deleted, ['gone']);
  assert.deepEqual(maintenance.retention.output, ['keep']);
  for (const entry of [maintenance.sync, maintenance.retention]) {
    assert.ok(entry.changes.includes('~home/trajectories/<TRAJ_1>/state.json'));
    assert.equal(entry.dispatches, 0);
  }
});
