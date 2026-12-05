import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  approveStagedWorkflow,
  claimStagedTaskIntent,
  ensureWorkflowCheckpoint,
  reconcileStagedWorkflow,
} from '../../src/flow/checkpoint.mjs';
import {
  reduceStagedWorkflow,
  renderStageTaskPrompt,
  validateStagedWorkflowDefinition,
} from '../../src/flow/staged.mjs';
import { loadState, updateState, workspaceStateDir } from '../../src/job-store.mjs';
import { runBraidInHome, withTempWorkspace } from '../helpers/sidebar.mjs';

test('staged workflow validation rejects forward refs and reducer honors pools & approvals', () => {
  assert.throws(
    () =>
      validateStagedWorkflowDefinition({
        stages: [
          {
            key: 'first',
            tasks: [
              {
                key: 'a',
                target: 'codex',
                prompt: 'hi',
                inputs: [{ stageKey: 'second', taskKey: 'b' }],
              },
            ],
          },
          { key: 'second', tasks: [{ key: 'b', target: 'codex', prompt: 'hi' }] },
        ],
      }),
    /unknown or forward stage/u
  );

  const def = validateStagedWorkflowDefinition({
    pools: { codex: 1 },
    stages: [
      {
        key: 'plan',
        tasks: [
          { key: 'p1', target: 'codex', prompt: 'Plan {{prompt}}' },
          { key: 'p2', target: 'codex', prompt: 'Alt {{prompt}}' },
        ],
      },
      {
        key: 'impl',
        requiresApproval: true,
        tasks: [
          {
            key: 'build',
            target: 'codex',
            prompt: 'Build from {{stages.plan.p1}}',
            inputs: [{ stageKey: 'plan', taskKey: 'p1' }],
          },
        ],
      },
    ],
  });

  const snap0 = {
    version: 1,
    definition_hash: def.definitionHash,
    phase: 'running',
    waiting_stage: null,
    execution_seq: 1,
    pools: def.pools,
    stages: def.stages.map((s) => ({
      key: s.key,
      title: s.title,
      requires_approval: s.requiresApproval,
      phase: 'pending',
      approved_at: null,
    })),
    tasks: {
      'plan/p1': { phase: 'pending', job_id: null, result_ref: null },
      'plan/p2': { phase: 'pending', job_id: null, result_ref: null },
      'impl/build': { phase: 'pending', job_id: null, result_ref: null },
    },
  };

  // Pool cap 1 only dispatches p1 first
  const r1 = reduceStagedWorkflow(def, snap0, {});
  assert.equal(r1.toDispatch.length, 1);
  assert.equal(r1.toDispatch[0].slot, 'plan/p1');

  // After both plan tasks finish, stage impl pauses at waiting_approval
  const r2 = reduceStagedWorkflow(def, r1.next, {
    'plan/p1': { status: 'done' },
    'plan/p2': { status: 'done' },
  });
  assert.equal(r2.next.phase, 'waiting_approval');
  assert.equal(r2.enteredApproval, 'impl');
  assert.equal(r2.toDispatch.length, 0);

  const rendered = renderStageTaskPrompt(
    def.stages[1].tasks[0],
    'my task',
    { plan: { p1: { files: ['a.mjs'] } } },
    'plan'
  );
  assert.match(rendered, /a\.mjs/u);
});

test('checkpoint CAS claim, crash reconciliation, drift guard, and approval', async () => {
  await withTempWorkspace(async ({ repo, home }) => {
    const savedHome = process.env.BRAID_HOME;
    process.env.BRAID_HOME = home;
    try {
      const def = validateStagedWorkflowDefinition({
        stages: [
          { key: 's1', tasks: [{ key: 't1', target: 'codex', prompt: 'one' }] },
          {
            key: 's2',
            requiresApproval: true,
            tasks: [{ key: 't2', target: 'codex', prompt: 'two' }],
          },
        ],
      });
      const jobsDir = path.join(workspaceStateDir(repo), 'jobs');
      const specFile = path.join(jobsDir, 'flow-chk-1.spec.json');
      fs.writeFileSync(specFile, JSON.stringify({ id: 'flow-chk-1', target: 'flow' }));
      updateState((st) => {
        st.jobs.push({ id: 'flow-chk-1', target: 'flow', status: 'running', spec_file: specFile });
      }, repo);

      ensureWorkflowCheckpoint('flow-chk-1', def, specFile, repo);

      // Drift check rejects modified workflow definition
      const drifted = validateStagedWorkflowDefinition({
        stages: [{ key: 's1', tasks: [{ key: 't1', target: 'codex', prompt: 'changed!' }] }],
      });
      assert.throws(
        () => ensureWorkflowCheckpoint('flow-chk-1', drifted, specFile, repo),
        /drifted/u
      );

      // CAS claim succeeds once, duplicate returns claimed: false
      const c1 = claimStagedTaskIntent('flow-chk-1', 's1', 't1', 'codex', repo);
      const c2 = claimStagedTaskIntent('flow-chk-1', 's1', 't1', 'codex', repo);
      assert.equal(c1.claimed, true);
      assert.equal(c2.claimed, false);

      // Crash before spec write => reconcile resets to pending
      const rec1 = reconcileStagedWorkflow('flow-chk-1', repo);
      assert.equal(rec1.tasks['s1/t1'].phase, 'pending');

      // Crash AFTER spec write without job row => reconcile enters attention (no blind re-dispatch)
      const c3 = claimStagedTaskIntent('flow-chk-1', 's1', 't1', 'codex', repo);
      fs.writeFileSync(path.join(jobsDir, `${c3.jobId}.spec.json`), '{}');
      const rec2 = reconcileStagedWorkflow('flow-chk-1', repo);
      assert.equal(rec2.tasks['s1/t1'].phase, 'attention');

      // Approval is idempotent
      updateState((st) => {
        const j = st.jobs.find((x) => x.id === 'flow-chk-1');
        j.workflow.phase = 'waiting_approval';
        j.workflow.waiting_stage = 's2';
        j.workflow.stages[1].phase = 'waiting_approval';
      }, repo);
      const a1 = approveStagedWorkflow('flow-chk-1', 's2', { approvedVia: 'ui', root: repo });
      const a2 = approveStagedWorkflow('flow-chk-1', 's2', { approvedVia: 'ui', root: repo });
      assert.equal(a1.ok, true);
      assert.equal(a1.already_approved, false);
      assert.equal(a2.ok, true);
      assert.equal(a2.already_approved, true);
    } finally {
      if (savedHome === undefined) delete process.env.BRAID_HOME;
      else process.env.BRAID_HOME = savedHome;
    }
  });
});

test('staged workflow pauses for approval and resumes without rerunning stage 1', async () => {
  await withTempWorkspace(async ({ repo, home }) => {
    const flowPath = path.join(repo, 'staged-demo.mjs');
    fs.writeFileSync(
      flowPath,
      `export const workflow = {\n` +
        `  pools: { codex: 1 },\n` +
        `  stages: [\n` +
        `    {\n` +
        `      key: 'analyze',\n` +
        `      title: 'Analyze',\n` +
        `      tasks: [{ key: 'a1', target: 'codex', readonly: true, ` +
        `prompt: 'Analyze: {{prompt}}' }],\n` +
        `    },\n` +
        `    {\n` +
        `      key: 'ship',\n` +
        `      title: 'Ship',\n` +
        `      requiresApproval: true,\n` +
        `      tasks: [\n` +
        `        {\n` +
        `          key: 's1',\n` +
        `          target: 'codex',\n` +
        `          readonly: true,\n` +
        `          inputs: [{ stageKey: 'analyze', taskKey: 'a1' }],\n` +
        `          prompt: 'Ship from {{stages.analyze.a1}}',\n` +
        `        },\n` +
        `      ],\n` +
        `    },\n` +
        `  ],\n` +
        `};\n`
    );

    const started = runBraidInHome(['flow', flowPath, '--json', '--prompt', 'Audit staged run'], {
      cwd: repo,
      home,
    });
    const flowId = JSON.parse(started.stdout).flow_id;
    // Wait until paused for approval (exit code 5 = attention)
    runBraidInHome(['wait', flowId, '--timeout', '20s'], { cwd: repo, home, allowFail: true });
    const pausedJob = loadState(repo).jobs.find((j) => j.id === flowId);
    assert.equal(pausedJob.status, 'attention');
    assert.equal(pausedJob.reason, 'waiting_approval');
    assert.equal(pausedJob.workflow.phase, 'waiting_approval');
    const stage1JobId = pausedJob.workflow.tasks['analyze/a1'].job_id;
    assert.ok(stage1JobId);

    // Approve stage 2 and wait for completion
    const approved = runBraidInHome(['flow', 'approve', flowId, 'ship', '--json'], {
      cwd: repo,
      home,
    });
    assert.equal(JSON.parse(approved.stdout).ok, true);
    const finalWait = runBraidInHome(['wait', flowId, '--timeout', '20s'], { cwd: repo, home });
    assert.equal(finalWait.code, 0);
    const doneJob = loadState(repo).jobs.find((j) => j.id === flowId);
    assert.equal(doneJob.status, 'done');
    assert.equal(doneJob.workflow.phase, 'done');
    // Stage 1 was NOT re-dispatched (same job_id!)
    assert.equal(doneJob.workflow.tasks['analyze/a1'].job_id, stage1JobId);
    assert.ok(doneJob.workflow.tasks['ship/s1'].job_id);
  });
});
