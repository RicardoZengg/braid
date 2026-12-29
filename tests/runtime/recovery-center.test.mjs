import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { recoveryEvidence, recoverySummary } from '../../src/recovery.mjs';
import { loadEffectiveConfig, workspaceTrajectoryDir } from '../../src/config.mjs';
import { createManagedWorktree } from '../../src/worktree.mjs';
import { executeControlAction, resolveControlWorkspace } from '../../src/control-actions.mjs';
import { loadState, updateState } from '../../src/job-store.mjs';
import { listWorkspaceBoard, readBoardJobDetail } from '../../src/sidebar-state.mjs';
import { FAKE_FILES } from '../helpers/paths.mjs';
import { recoveryTarget, withTempWorkspace } from '../helpers/sidebar.mjs';

const BASE_JOB = {
  id: 'agy-recovery-001',
  target: 'agy',
  status: 'done',
  cwd: process.cwd(),
  started_at: '2026-12-20T10:00:00.000Z',
  execution_started_at: '2026-12-20T10:00:01.000Z',
  finished_at: '2026-12-20T10:05:00.000Z',
};

function summarize(jobPatch = {}, itemPatch = {}) {
  const job = { ...BASE_JOB, ...jobPatch };
  return recoverySummary(job, { ...job, ...itemPatch });
}

test('recovery center classifies each of the eight independent reasons', () => {
  const cases = [
    ['worker', { status: 'running' }, { status: 'running', worker_state: 'unknown' }],
    [
      'launch',
      { status: 'error', reason: 'launch_error' },
      { status: 'error', reason: 'launch_error' },
    ],
    [
      'routing',
      { status: 'error', routing_failure: 'no_candidates' },
      { status: 'error', reason: 'no_candidates' },
    ],
    ['execution', { status: 'running' }, { status: 'running', live_state: 'stalled' }],
    [
      'verification',
      {
        verification: {
          ok: false,
          exit_code: 1,
          verified_at: '2026-12-20T10:05:00.000Z',
          git_head: 'abc',
        },
      },
      {},
    ],
    ['delivery', {}, { callback_receipts: { status: 'unknown' } }],
    [
      'approval',
      { status: 'attention', workflow: { phase: 'running', waiting_stages: ['review'] } },
      { status: 'attention' },
    ],
    [
      'worktree',
      { worktree_path: 'D:/worktree', worktree_status: 'dirty', worktree_dirty: true },
      {},
    ],
  ];

  for (const [reason, jobPatch, itemPatch] of cases) {
    const summary = summarize(jobPatch, itemPatch);
    assert.ok(summary.reasons.includes(reason), `${reason}: ${JSON.stringify(summary)}`);
  }
});

test('one execution keeps verification and delivery reasons independent', () => {
  const failed = {
    ok: false,
    exit_code: 1,
    verified_at: '2026-12-20T10:05:00.000Z',
    git_head: 'abc',
  };
  const job = { ...BASE_JOB, verification: failed };
  const item = {
    ...job,
    verification: failed,
    callback_receipts: { status: 'unknown' },
  };

  const both = recoverySummary(job, item);
  assert.deepEqual(both.reasons, ['verification', 'delivery']);

  const delivered = recoverySummary(job, { ...item, callback_receipts: { status: 'delivered' } });
  assert.deepEqual(delivered.reasons, ['verification']);
});

test('unverified worker evidence preserves the check time and blocks cancellation', () => {
  const job = {
    ...BASE_JOB,
    status: 'running',
    pid: 1234,
    worker_identity: { pid: 1234, born: BASE_JOB.started_at },
  };
  const item = {
    ...job,
    status: 'running',
    worker_state: 'unknown',
    recovery: recoverySummary(job, { ...job, status: 'running', worker_state: 'unknown' }),
  };
  const evidence = recoveryEvidence(
    job,
    item,
    null,
    [],
    () => ({ state: 'unknown', checked_at: '2026-12-20T10:06:00.000Z' }),
    null,
    null
  );

  assert.equal(evidence.blocked, 'worker_unverified');
  assert.equal(evidence.actions.cancel, 'worker_unverified');
  assert.equal(evidence.checked_at.length, 24);
});

test('board and detail expose two reasons for one completed execution', async () => {
  await withTempWorkspace(async ({ repo }) => {
    const jobsDir = path.join(workspaceTrajectoryDir(repo), 'jobs');
    fs.mkdirSync(jobsDir, { recursive: true });
    const id = 'agy-recovery-board-001';
    const resultFile = path.join(jobsDir, `${id}.result.md`);
    const specFile = path.join(jobsDir, `${id}.spec.json`);
    const logFile = path.join(jobsDir, `${id}.log`);
    fs.writeFileSync(resultFile, 'done\n');
    fs.writeFileSync(specFile, JSON.stringify({ prompt: 'review' }));
    fs.writeFileSync(logFile, 'finished\n');
    const finishedAt = new Date().toISOString();
    const startedAt = new Date(Date.now() - 60_000).toISOString();
    updateState((state) => {
      state.jobs.push({
        ...BASE_JOB,
        id,
        cwd: repo,
        started_at: startedAt,
        execution_started_at: startedAt,
        finished_at: finishedAt,
        result_file: resultFile,
        spec_file: specFile,
        log_file: logFile,
        verification: {
          ok: false,
          exit_code: 1,
          verified_at: finishedAt,
          git_head: 'abc',
        },
        callback_receipts: [{ kind: 'webhook', status: 'unknown', at: finishedAt }],
      });
    }, repo);

    const before = loadState(repo);
    const board = listWorkspaceBoard(repo);
    assert.equal(board.jobs.length, 1);
    assert.deepEqual(board.jobs[0].recovery.reasons, ['verification', 'delivery']);

    const detail = readBoardJobDetail(repo, id);
    assert.equal(detail.ok, true);
    assert.deepEqual(detail.job.recovery.reasons, ['verification', 'delivery']);
    assert.deepEqual(recoveryTarget(detail.job), recoveryTarget(board.jobs[0]));
    assert.deepEqual(loadState(repo), before);
  });
});

test('missing fields, permission changes and new executions block recovery', async () => {
  await withTempWorkspace(async ({ repo }) => {
    const job = {
      ...BASE_JOB,
      cwd: repo,
      started_at: new Date().toISOString(),
      finished_at: new Date().toISOString(),
      workflow: { execution_seq: 1, stages: [] },
      target: 'flow',
      status: 'attention',
    };
    updateState((state) => state.jobs.push(job), repo);
    const target = recoveryTarget(listWorkspaceBoard(repo).jobs[0]);
    const cancel = (fields) =>
      executeControlAction({
        action: 'flow:cancel',
        workspace: repo,
        payload: { flowId: job.id, ...fields },
      });
    const intact = loadState(repo);
    for (const field of Object.keys(target)) {
      assert.equal((await cancel({ ...target, [field]: undefined })).body.reason, 'stale_snapshot');
    }
    assert.deepEqual(loadState(repo), intact);
    updateState((state) => {
      state.jobs[0].permissions = 'restricted';
    }, repo);
    const restricted = loadState(repo);
    assert.equal((await cancel(target)).body.reason, 'stale_snapshot');
    assert.deepEqual(loadState(repo), restricted);
    const fresh = recoveryTarget(listWorkspaceBoard(repo).jobs[0]);
    updateState((state) => {
      state.jobs[0].workflow.execution_seq++;
    }, repo);
    const rerun = loadState(repo);
    assert.equal((await cancel(fresh)).body.reason, 'stale_snapshot');
    assert.equal(readBoardJobDetail(repo, job.id, target).ok, false);
    assert.deepEqual(loadState(repo), rerun);
  });
});

test('clean worktrees and quiet thinking are not recovery alerts', () => {
  for (const patch of [{ live_state: 'reconnecting' }, { stall_signal: { kind: 'slow_thinking' } }])
    assert.deepEqual(summarize({ status: 'running', stale_busy: true, ...patch }).reasons, []);
  assert.deepEqual(
    summarize({ worktree_path: 'wt', workspace_delta: ['reverted/cleaned file'] }).reasons,
    []
  );
});

test('a previous Flow cannot supply current verification, receipts or actions', async () => {
  await withTempWorkspace(async ({ repo }) => {
    const now = new Date().toISOString();
    const job = {
      ...BASE_JOB,
      cwd: repo,
      target: 'flow',
      started_at: now,
      finished_at: now,
      workflow: { phase: 'done', execution_seq: 2, stages: [] },
      verification: { ok: true, verified_at: now, git_head: 'old', execution_seq: 1 },
      callback_receipts: [{ kind: 'command', status: 'unknown', execution_seq: 1 }],
      report_reinject: { status: 'unknown', execution_seq: 1 },
    };
    updateState((state) => state.jobs.push(job), repo);
    const detail = readBoardJobDetail(repo, job.id);
    assert.equal(detail.job.verification, undefined);
    assert.deepEqual(detail.job.recovery.reasons, []);
    assert.deepEqual(detail.callback_receipts, []);
    assert.equal(detail.report_reinject, null);
    assert.equal(detail.recovery.actions.continue, 'flow_managed');
  });
});

test('a definite read-only error does not prove exit; incomplete cleanup is unsafe', () => {
  const failed = {
    status: 'error',
    reason: 'launch_error',
    readonly: true,
    failure_certainty: 'definite',
  };
  const job = { ...BASE_JOB, ...failed, tree_cleanup: { reason: 'unconfirmed' } };
  const recovery = summarize(job);
  assert.deepEqual(recovery.reasons, ['worker', 'launch']);
  assert.equal(recovery.blocked, 'worker_unverified');
});

test('P13: skipped and fallback-routed dependencies do not block flow approval evidence', () => {
  const job = { ...BASE_JOB, target: 'flow', status: 'attention', reason: 'waiting_approval' };
  const item = {
    ...job,
    trajectory_id: 'traj-p13',
    execution_id: 'exec-p13',
    recovery: summarize(job),
  };
  const approvals = {
    approvals: [
      {
        waiting_stage: { key: 'ship', title: 'Ship' },
        dependencies: [
          { key: 'optional', phase: 'skipped', tasks: [] },
          { key: 'primary', phase: 'failed', fallback_routed: true, tasks: [] },
          { key: 'fallback', phase: 'done', tasks: [{ task_key: 't1', issue: null }] },
        ],
      },
    ],
  };
  const evidence = recoveryEvidence(job, item, null, [job], () => ({ state: 'exited' }), approvals);
  assert.deepEqual(evidence.blocked_stages, []);
});

test('P8/P14/#15: isolated delete, flow detail sees worktree, scenarioOrder merges', async () => {
  await withTempWorkspace(async ({ repo }) => {
    execFileSync(
      'git',
      [
        '-c',
        'user.email=test@example.org',
        '-c',
        'user.name=Test',
        'commit',
        '--allow-empty',
        '-qm',
        'seed',
      ],
      { cwd: repo, windowsHide: true }
    );
    const wt = createManagedWorktree(repo, 'p8-p14-wt');
    const primaryTrajId = path.basename(workspaceTrajectoryDir(repo));
    const now = new Date().toISOString();

    // P8: same conversation_id in primary + worktree; explicit trajectoryId must stay isolated.
    updateState(
      (state) =>
        state.jobs.push({
          ...BASE_JOB,
          id: 'p8-primary',
          cwd: repo,
          conversation_id: 'shared-conv-p8',
          started_at: now,
          finished_at: now,
        }),
      repo
    );
    updateState(
      (state) =>
        state.jobs.push({
          ...BASE_JOB,
          id: 'p8-worktree',
          cwd: wt.path,
          conversation_id: 'shared-conv-p8',
          started_at: now,
          finished_at: now,
        }),
      wt.path
    );
    const resolvedDel = resolveControlWorkspace({
      workspace: repo,
      trajectoryId: primaryTrajId,
      action: 'delete',
    });
    assert.ok(resolvedDel.trajectoryDir, 'explicit trajectoryId delete must isolate directory');
    const delRes = await executeControlAction({
      action: 'delete',
      workspace: resolvedDel.workspace,
      trajectoryDir: resolvedDel.trajectoryDir,
      payload: { ids: ['p8-primary'], trajectoryId: primaryTrajId, includeThread: true },
    });
    assert.equal(delRes.ok, true);
    assert.deepEqual(delRes.body.deleted, ['p8-primary']);
    assert.equal(
      loadState(wt.path).jobs.some((j) => j.id === 'p8-worktree'),
      true
    );

    // P14: flow detail pinned to primary trajectoryDir still matches family approval_revision.
    const childResult = path.join(workspaceTrajectoryDir(wt.path), 'child-res.md');
    fs.mkdirSync(path.dirname(childResult), { recursive: true });
    fs.writeFileSync(childResult, 'Worktree child summary\n');
    updateState(
      (state) =>
        state.jobs.push({
          ...BASE_JOB,
          id: 'p14-child',
          cwd: wt.path,
          flow_id: 'p14-flow',
          parent_job_id: 'p14-flow',
          result_file: childResult,
          workflow_task: { flow_id: 'p14-flow', execution_seq: 1 },
          started_at: now,
          finished_at: now,
        }),
      wt.path
    );
    updateState(
      (state) =>
        state.jobs.push({
          ...BASE_JOB,
          id: 'p14-flow',
          target: 'flow',
          status: 'attention',
          reason: 'waiting_approval',
          cwd: repo,
          started_at: now,
          workflow: {
            execution_seq: 1,
            phase: 'waiting_approval',
            stages: [
              { key: 'build', title: 'Build', phase: 'done' },
              { key: 'ship', title: 'Ship', phase: 'waiting_approval', needs: ['build'] },
            ],
            tasks: {
              'build/t1': { job_id: 'p14-child', execution_seq: 1, phase: 'done' },
            },
          },
        }),
      repo
    );
    const singleDirDetail = readBoardJobDetail(repo, 'p14-flow', {
      trajectoryDir: workspaceTrajectoryDir(repo),
    });
    const familyDetail = readBoardJobDetail(repo, 'p14-flow');
    assert.equal(singleDirDetail.ok, true);
    assert.deepEqual(singleDirDetail.recovery.blocked_stages, []);
    assert.equal(
      singleDirDetail.recovery.approval_revision,
      familyDetail.recovery.approval_revision
    );

    // #15: ui.scenarioOrder merges per group key across config layers
    const cfgBase = process.env.BRAID_CONFIG_DIR || process.env.BRAID_HOME;
    const globalCfgPath = path.join(cfgBase, 'config.json');
    fs.mkdirSync(path.dirname(globalCfgPath), { recursive: true });
    fs.writeFileSync(
      globalCfgPath,
      JSON.stringify({ ui: { scenarioOrder: { alpha: ['a1', 'a2'] } } })
    );
    fs.mkdirSync(path.join(repo, '.braid'), { recursive: true });
    fs.writeFileSync(
      path.join(repo, '.braid', 'config.json'),
      JSON.stringify({ ui: { scenarioOrder: { beta: ['b1', 'b2'] } } })
    );
    const mergedCfg = loadEffectiveConfig({ workspaceRoot: repo }).config;
    assert.deepEqual(mergedCfg.ui.scenarioOrder, {
      alpha: ['a1', 'a2'],
      beta: ['b1', 'b2'],
    });
  });
});

test('reused worker PID reports pid_reused across recovery and control actions', async () => {
  const job = {
    ...BASE_JOB,
    status: 'running',
    pid: 4321,
    worker_started_at: BASE_JOB.started_at,
    worker_identity: { pid: 4321, born: BASE_JOB.started_at },
  };
  const summary = recoverySummary(job, { ...job, status: 'crashed', worker_state: 'reused' });
  assert.equal(summary.blocked, 'pid_reused');
  assert.deepEqual(summary.reasons, ['worker']);
  const evidence = recoveryEvidence(
    job,
    { ...job, status: 'crashed', worker_state: 'reused', recovery: summary },
    null,
    [],
    () => ({ state: 'reused', checked_at: '2026-12-20T10:06:00.000Z' }),
    null,
    null
  );
  assert.equal(evidence.blocked, 'pid_reused');
  assert.equal(evidence.actions.cancel, 'pid_reused');

  await withTempWorkspace(async ({ repo }) => {
    const dir = workspaceTrajectoryDir(repo);
    const specFile = path.join(dir, 'jobs', 'reused-pid-001.spec.json');
    fs.mkdirSync(path.dirname(specFile), { recursive: true });
    fs.writeFileSync(specFile, JSON.stringify({ id: 'reused-pid-001', prompt: 'hi' }));
    const reusedJob = {
      ...BASE_JOB,
      id: 'reused-pid-001',
      cwd: repo,
      status: 'running',
      pid: process.pid,
      worker_started_at: '2020-01-01T00:00:00.000Z',
      worker_identity: { pid: process.pid, born: '2020-01-01T00:00:00.000Z' },
      spec_file: specFile,
    };
    updateState((state) => state.jobs.push(reusedJob), repo);
    const board = listWorkspaceBoard(repo);
    assert.equal(board.jobs[0].worker_state, 'reused');
    assert.equal(board.jobs[0].recovery.blocked, 'pid_reused');
    const detail = readBoardJobDetail(repo, reusedJob.id);
    assert.equal(detail.recovery.blocked, 'pid_reused');
    assert.equal(detail.recovery.actions.cancel, 'pid_reused');
    const denied = await executeControlAction({
      action: 'cancel',
      workspace: repo,
      payload: { jobId: reusedJob.id, ...recoveryTarget(board.jobs[0]) },
    });
    assert.equal(denied.ok, false);
    assert.equal(denied.status, 409);
    assert.equal(denied.body.reason, 'pid_reused');
    assert.equal(detail.recovery.can_reconcile, true);
    const reconcile = () =>
      executeControlAction({
        action: 'cancel',
        workspace: repo,
        payload: { jobId: reusedJob.id, ...recoveryTarget(board.jobs[0]), reconcileOnly: true },
      });
    assert.equal((await reconcile()).ok, true);
    assert.equal(loadState(repo).jobs[0].status, 'crashed');
    assert.equal(fs.existsSync(specFile + '.cancel'), false);
    assert.equal((await reconcile()).status, 409);
  });
});

test('reconciled terminal jobs with reused worker_check skip pid_reused block', async () => {
  const checkedAt = '2026-12-20T10:06:00.000Z';
  const workerCheck = { state: 'reused', reason: 'creation_time_changed', checked_at: checkedAt };
  for (const status of ['canceled', 'done']) {
    const job = {
      ...BASE_JOB,
      status,
      pid: 4321,
      worker_started_at: BASE_JOB.started_at,
      worker_identity: { pid: 4321, born: BASE_JOB.started_at },
      worker_check: workerCheck,
      tree_cleanup: { confirmed: true },
    };
    const item = { ...job, worker_state: 'reused', recovery: null };
    const summary = recoverySummary(job, item);
    assert.equal(summary.blocked, null, status);
    assert.equal(summary.reasons.includes('worker'), false, status);
    const evidence = recoveryEvidence(
      job,
      { ...item, recovery: summary },
      null,
      [],
      () => workerCheck,
      null,
      null
    );
    assert.equal(evidence.blocked, null, status);
    assert.equal(evidence.actions.cancel, 'worker_unverified', status);
  }

  // 未确认的进程树清理仍应保持阻断（worker_unverified），不因终态放行。
  const unconfirmed = {
    ...BASE_JOB,
    status: 'canceled',
    worker_check: workerCheck,
    tree_cleanup: { confirmed: false, reason: 'cleanup_timeout' },
  };
  const unconfirmedSummary = recoverySummary(unconfirmed, {
    ...unconfirmed,
    worker_state: 'reused',
  });
  assert.equal(unconfirmedSummary.blocked, 'worker_unverified');
  assert.deepEqual(unconfirmedSummary.reasons, ['worker']);

  await withTempWorkspace(async ({ repo }) => {
    const prevBin = process.env.CODEX_BIN;
    process.env.CODEX_BIN = FAKE_FILES.codex;
    try {
      const now = new Date().toISOString();
      const dir = workspaceTrajectoryDir(repo);
      const specFile = path.join(dir, 'jobs', 'reconciled-reused-001.spec.json');
      fs.mkdirSync(path.dirname(specFile), { recursive: true });
      const reconciled = {
        ...BASE_JOB,
        id: 'reconciled-reused-001',
        target: 'codex',
        cwd: repo,
        status: 'canceled',
        started_at: now,
        execution_started_at: now,
        finished_at: now,
        readonly: true,
        permissions: 'restricted',
        conversation_id: 'conv-reconciled-001',
        pid: process.pid,
        worker_started_at: '2020-01-01T00:00:00.000Z',
        worker_identity: { pid: process.pid, born: '2020-01-01T00:00:00.000Z' },
        target_pid: process.pid,
        target_identity: { pid: process.pid, born: '2020-01-01T00:00:00.000Z' },
        worker_check: { ...workerCheck, checked_at: now },
        tree_cleanup: { confirmed: true },
        spec_file: specFile,
      };
      fs.writeFileSync(
        specFile,
        JSON.stringify({
          id: reconciled.id,
          target: reconciled.target,
          permissions: reconciled.permissions,
          readonly: reconciled.readonly,
          cwd: reconciled.cwd,
          prompt: 'hi',
        })
      );
      updateState((state) => state.jobs.push(reconciled), repo);
      const board = listWorkspaceBoard(repo);
      assert.equal(board.jobs[0].worker_state, 'reused');
      assert.equal(board.jobs[0].recovery.blocked, null);
      assert.equal(board.jobs[0].recovery.reasons.includes('worker'), false);
      const detail = readBoardJobDetail(repo, reconciled.id);
      assert.equal(detail.ok, true);
      assert.equal(detail.recovery.blocked, null);
      assert.equal(detail.recovery.actions.cancel, 'worker_unverified');
      assert.equal(detail.recovery.actions.continue, undefined);
      assert.equal(detail.recovery.actions.restart, undefined);
      // authorizeRecovery 不再以 409 pid_reused 阻断，进入 handler 参数校验（空 prompt -> 400）。
      const res = await executeControlAction({
        action: 'continue',
        workspace: repo,
        payload: { jobId: reconciled.id, prompt: '', ...recoveryTarget(board.jobs[0]) },
      });
      assert.notEqual(res.body?.reason, 'pid_reused');
      assert.equal(res.status, 400);
    } finally {
      if (prevBin === undefined) delete process.env.CODEX_BIN;
      else process.env.CODEX_BIN = prevBin;
    }
  });
});

test('recoveryEvidence allows clean done worker teardown, blocks live target/cancel', async () => {
  await withTempWorkspace(async ({ repo }) => {
    const prevBin = process.env.CODEX_BIN;
    process.env.CODEX_BIN = FAKE_FILES.codex;
    try {
      const now = new Date().toISOString();
      const trajId = path.basename(workspaceTrajectoryDir(repo));
      const specFile = path.join(
        workspaceTrajectoryDir(repo),
        'jobs',
        'done-exiting-001.spec.json'
      );
      fs.mkdirSync(path.dirname(specFile), { recursive: true });
      const base = {
        ...BASE_JOB,
        id: 'done-exiting-001',
        target: 'codex',
        cwd: repo,
        status: 'done',
        started_at: now,
        execution_started_at: now,
        finished_at: now,
        readonly: true,
        permissions: 'restricted',
        conversation_id: 'conv-done-exiting',
        pid: 44101,
        worker_started_at: now,
        worker_identity: { pid: 44101, born: now },
        target_pid: 44102,
        target_identity: { pid: 44102, born: now },
        tree_cleanup: { confirmed: true },
        spec_file: specFile,
      };
      const spec = {
        id: base.id,
        target: base.target,
        permissions: base.permissions,
        readonly: base.readonly,
        cwd: base.cwd,
        prompt: 'hi',
      };
      fs.writeFileSync(specFile, JSON.stringify(spec));
      const check = (job, probe) => {
        updateState((state) => {
          state.jobs = [job];
        }, repo);
        const summary = recoverySummary(job, { ...job, worker_state: 'matched' });
        const item = {
          ...job,
          trajectory_id: trajId,
          execution_id: 'exec-1',
          worker_state: 'matched',
          recovery: summary,
        };
        return recoveryEvidence(job, item, spec, [job], probe, null, null);
      };

      // done + tree_cleanup.confirmed + target 已退出，worker 仍在收尾退出 -> 不阻断 continue。
      const cleanDone = check(base, ({ pid }) => ({
        state: pid === base.pid ? 'matched' : 'exited',
      }));
      assert.equal(cleanDone.actions.continue, undefined);
      assert.equal(cleanDone.actions.restart, undefined);

      // 清理完成后旧 PID 可能已经被其他进程复用，历史任务不再探测它。
      for (const tree_cleanup of [undefined, { confirmed: true }]) {
        const completed = check({ ...base, tree_cleanup }, () =>
          assert.fail('probed completed PID')
        );
        assert.equal(completed.actions.continue, undefined);
      }

      // canceled 且 worker 仍存活 -> 仍阻断为 exit_unverified。
      const liveCanceled = check({ ...base, status: 'canceled' }, ({ pid }) => ({
        state: pid === base.pid ? 'matched' : 'exited',
      }));
      assert.equal(liveCanceled.actions.continue, 'exit_unverified');
    } finally {
      if (prevBin === undefined) delete process.env.CODEX_BIN;
      else process.env.CODEX_BIN = prevBin;
    }
  });
});
