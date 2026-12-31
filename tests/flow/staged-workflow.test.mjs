import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { buildWorkflowApprovalEvidence } from '../../src/flow/approval-evidence.mjs';
import {
  approveStagedWorkflow,
  buildInitialWorkflowState,
  claimStagedTaskIntent,
  ensureWorkflowCheckpoint,
  reconcileStagedWorkflow,
} from '../../src/flow/checkpoint.mjs';
import {
  reduceStagedWorkflow,
  renderStageTaskPrompt,
  validateStagedWorkflowDefinition,
} from '../../src/flow/staged.mjs';
import { captureGitBaseline } from '../../src/flow/git-delta.mjs';
import { liveJobStatus } from '../../src/flow/state.mjs';
import { resumeStagedFlowWorker, runStagedWorkflow } from '../../src/flow/staged-runner.mjs';
import { traceFilePath } from '../../src/flow/trace.mjs';
import { loadState, updateJob, updateState, workspaceStateDir } from '../helpers/state.mjs';
import { runBraidInHome, withTempWorkspace } from '../helpers/sidebar.mjs';

function captureWorkspaceFingerprint(cwd) {
  if (!cwd || !fs.existsSync(cwd)) return { git_head: null, status_fingerprint: null };
  try {
    const base = captureGitBaseline(cwd);
    const hash = createHash('sha1');
    hash.update(String(base.head || 'no-head'));
    if (base.statusMap instanceof Map) {
      const entries = [...base.statusMap.entries()].sort((a, b) => a[0].localeCompare(b[0]));
      for (const [file, info] of entries) {
        const st = typeof info === 'string' ? info : info?.status || '';
        const sig = typeof info === 'object' ? info?.sig || '' : '';
        hash.update(`\0${file}:${st}:${sig}`);
      }
    }
    return {
      git_head: base.head || null,
      status_fingerprint: hash.digest('hex').slice(0, 16),
    };
  } catch {
    return { git_head: null, status_fingerprint: null };
  }
}

function saveFlowJob(repo, id, overrides = {}) {
  const dir = path.join(workspaceStateDir(repo), 'jobs');
  fs.mkdirSync(dir, { recursive: true });
  const specFile = path.join(dir, `${id}.spec.json`);
  fs.writeFileSync(specFile, '{}');
  const job = {
    id,
    target: 'flow',
    status: 'running',
    cwd: repo,
    started_at: new Date(Date.now() - 60_000).toISOString(),
    spec_file: specFile,
    result_file: path.join(dir, `${id}.result.md`),
    progress_file: path.join(dir, `${id}.progress.json`),
    log_file: path.join(dir, `${id}.log`),
    events_file: path.join(dir, `${id}.events.jsonl`),
    workflow: { phase: 'running', stages: [], tasks: {} },
    ...overrides,
  };
  updateState((state) => state.jobs.push(job), repo);
  return job;
}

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

test('approval waits for the live parent to commit and recovers a published exit', () =>
  withTempWorkspace(({ repo }) => {
    for (const [id, phase, status, reason] of [
      ['flow-approval-commit', 'waiting_approval', 'attention', 'waiting_approval'],
      ['flow-done-commit', 'done', 'done'],
    ]) {
      const j = saveFlowJob(repo, id, { pid: process.pid, workflow: { phase, execution_seq: 1 } });
      const m = { status, execution_seq: 1, ...(reason && { reason }) };
      fs.writeFileSync(`${j.result_file}.status.json`, JSON.stringify(m));
      const got = [j, { ...j, pid: null }, { ...j, ...m }].map(liveJobStatus);
      assert.deepEqual(got, ['running', status, status]);
    }
  }));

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
    const paused = runBraidInHome(['wait', flowId, '--timeout', '60s'], { cwd: repo, home });
    assert.equal(paused.code, 5, paused.stderr);
    assert.match(paused.stdout, /Prior stage: Analyze \(analyze\)/u);
    assert.match(paused.stdout, /a1: done; codex\//u);
    assert.match(paused.stdout, /Output: .+/u);
    assert.match(paused.stdout, /Changed files: none recorded/u);
    assert.ok(paused.stdout.includes(`Approve & resume: braid flow approve ${flowId} ship`));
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
    const finalWait = runBraidInHome(['wait', flowId, '--timeout', '60s'], { cwd: repo, home });
    assert.equal(finalWait.code, 0);
    const doneJob = loadState(repo).jobs.find((j) => j.id === flowId);
    assert.equal(doneJob.status, 'done');
    assert.equal(doneJob.workflow.phase, 'done');
    // Stage 1 was NOT re-dispatched (same job_id!)
    assert.equal(doneJob.workflow.tasks['analyze/a1'].job_id, stage1JobId);
    assert.ok(doneJob.workflow.tasks['ship/s1'].job_id);
  });
});

test('approval evidence bounds outputs, deduplicates files and reports verification', async () => {
  await withTempWorkspace(async ({ repo }) => {
    const rawWorkflow = {
      stages: [
        { key: 'fix', title: 'Fix', tasks: [{ key: 'code', target: 'codex', prompt: 'Fix' }] },
        {
          key: 'ship',
          requiresApproval: true,
          tasks: [{ key: 'publish', target: 'agy', prompt: 'Review' }],
        },
      ],
    };
    const dir = path.join(workspaceStateDir(repo), 'jobs');
    const specFile = path.join(dir, 'flow-evidence.spec.json');
    const resultFile = path.join(dir, 'fix-result.md');
    fs.writeFileSync(specFile, '{}');
    fs.writeFileSync(resultFile, `Regression fixed ${'x'.repeat(500)}`);
    const job = { id: 'flow-evidence', target: 'flow', spec_file: specFile, status: 'running' };
    updateState((state) => state.jobs.push(job), repo);
    ensureWorkflowCheckpoint(job.id, validateStagedWorkflowDefinition(rawWorkflow), specFile, repo);
    updateState((state) => {
      const saved = state.jobs.find((entry) => entry.id === job.id);
      saved.workflow.tasks['fix/code'] = { phase: 'done', job_id: 'fix-child' };
      saved.workflow.stages[0].phase = 'done';
      state.jobs.push({
        id: 'fix-child',
        target: 'codex',
        model: 'sol',
        status: 'done',
        result_file: resultFile,
        workspace_delta: [
          'M  src/fix.mjs',
          'M  src/fix.mjs',
          ...Array.from({ length: 16 }, (_, index) => `M  file-${index}.mjs`),
        ],
        verification: { ok: false, command: 'npm test' },
      });
    }, repo);
    const paused = await runStagedWorkflow({
      flowJobId: job.id,
      job,
      spec: {},
      rawWorkflow,
      root: repo,
    });
    assert.equal(paused.kind, 'staged_waiting_approval');
    assert.equal(paused.stageKey, 'ship');
    assert.match(paused.text, /Prior stage: Fix \(fix\)/u);
    assert.match(paused.text, /code: done; codex\/sol; --verify FAIL: npm test/u);
    assert.match(paused.text, /Output: Regression fixed/u);
    const excerpt = paused.text.split('Output: ')[1].split('\n')[0];
    assert.ok(excerpt.length <= 240);
    assert.equal(paused.text.split('src/fix.mjs').length - 1, 1);
    assert.match(paused.text, /\(\+2 more\)/u);
    assert.doesNotMatch(paused.text, /file-15\.mjs/u);
    assert.match(paused.text, /Approve & resume: braid flow approve flow-evidence ship/u);
  });
});

test('stage outputs retain verification after stripping workspace delta footers', async () => {
  await withTempWorkspace(async ({ repo }) => {
    const rawWorkflow = {
      stages: [{ key: 'fix', tasks: [{ key: 'code', target: 'codex', prompt: 'Fix' }] }],
    };
    const dir = path.join(workspaceStateDir(repo), 'jobs');
    const specFile = path.join(dir, 'flow-verify.spec.json');
    const resultFile = path.join(dir, 'fix-result.md');
    fs.writeFileSync(specFile, '{}');
    fs.writeFileSync(resultFile, 'Fixed\n\n---\n[braid workspace delta]\nM src/fix.mjs\n');
    const job = { id: 'flow-verify', target: 'flow', spec_file: specFile, status: 'running' };
    updateState((state) => state.jobs.push(job), repo);
    ensureWorkflowCheckpoint(job.id, validateStagedWorkflowDefinition(rawWorkflow), specFile, repo);
    updateState((state) => {
      state.jobs.find((entry) => entry.id === job.id).workflow.tasks['fix/code'] = {
        phase: 'done',
        job_id: 'fix-child',
      };
      state.jobs.push({
        id: 'fix-child',
        target: 'codex',
        status: 'done',
        result_file: resultFile,
        verification: { ok: true, command: 'npm test', duration_ms: 1000 },
      });
    }, repo);
    const result = await runStagedWorkflow({
      flowJobId: job.id,
      job,
      spec: {},
      rawWorkflow,
      root: repo,
    });
    assert.equal(result.kind, 'staged_done');
    assert.match(result.outputs.fix.code, /\[braid verification: PASS in 1\.0s\] `npm test`/u);
    assert.doesNotMatch(result.outputs.fix.code, /workspace delta/u);
  });
});

test('attention terminal status persists attention and exits 5', async () => {
  await withTempWorkspace(async ({ repo, home }) => {
    const flowPath = path.join(repo, 'attention.mjs');
    fs.writeFileSync(
      flowPath,
      'export default async () => ({ blocked: true, text: "Needs attention" });\n'
    );
    const started = runBraidInHome(['flow', flowPath, '--json', '--prompt', 'go'], {
      cwd: repo,
      home,
    });
    assert.equal(started.code, 0, started.stderr);
    const { flow_id: flowId } = JSON.parse(started.stdout);
    const waited = runBraidInHome(['wait', flowId, '--timeout', '45s'], { cwd: repo, home });
    assert.equal(waited.code, 5, waited.stderr);
    const saved = loadState(repo).jobs.find((entry) => entry.id === flowId);
    assert.equal(saved.status, 'attention');
    assert.equal(saved.reason, 'blocked');
  });
});

test('resumeStagedFlowWorker rejects done flows and clears stale cancel state', async () => {
  await withTempWorkspace(async ({ repo }) => {
    saveFlowJob(repo, 'flow-done', {
      status: 'done',
      workflow: { phase: 'done', stages: [], tasks: {} },
    });
    const canceled = saveFlowJob(repo, 'flow-canceled', {
      status: 'canceled',
      cancel_requested_at: '2026-12-06T00:02:00.000Z',
      worker_identity: { pid: 424242, born: '2026-12-06T00:01:00.000Z' },
      worker_started_at: '2026-12-06T00:01:00.000Z',
    });

    const doneRes = resumeStagedFlowWorker('flow-done', repo);
    assert.equal(doneRes.ok, false);
    assert.match(doneRes.error, /already finished/u);

    fs.writeFileSync(`${canceled.spec_file}.cancel`, '1');
    const workerIdentity = { pid: 4321, born: new Date().toISOString() };
    const resumed = resumeStagedFlowWorker('flow-canceled', repo, {
      spawnWorker: () => ({ pid: workerIdentity.pid, workerIdentity }),
    });
    assert.equal(resumed.ok, true, resumed.error);
    assert.equal(fs.existsSync(`${canceled.spec_file}.cancel`), false);
    const after = loadState(repo).jobs.find((entry) => entry.id === 'flow-canceled');
    assert.equal(after.status, 'running');
    assert.equal(after.cancel_requested_at, null);
    assert.deepEqual(after.worker_identity, workerIdentity);
    assert.equal(after.worker_started_at, null);
  });
});

function gatedWorkflow(requiresApproval = false) {
  return validateStagedWorkflowDefinition({
    stages: [
      {
        key: 'fix',
        tasks: [{ key: 'code', target: 'codex', prompt: 'Fix', verify: 'npm test' }],
      },
      {
        key: 'review',
        requiresApproval,
        verifyGate: 'required',
        tasks: [{ key: 'audit', target: 'agy', prompt: 'Review' }],
      },
    ],
  });
}

test('a required gate waits for the current child to pass verification after done', () => {
  const def = gatedWorkflow();
  const wf = buildInitialWorkflowState(def);
  Object.assign(wf.tasks['fix/code'], { phase: 'running', job_id: 'child' });
  const waiting = reduceStagedWorkflow(def, wf, {
    'fix/code': { status: 'done', verification: null },
  });
  assert.deepEqual(waiting.toDispatch, []);
  assert.equal(waiting.next.phase, 'running');
  assert.equal(waiting.next.tasks['review/audit'].job_id, null);

  const verification = { ok: true, command: 'npm test' };
  const stale = reduceStagedWorkflow(def, waiting.next, {
    'fix/code': { status: 'done', job_id: 'other', verification },
  });
  assert.deepEqual(stale.toDispatch, []);
  const mismatch = reduceStagedWorkflow(def, stale.next, {
    'fix/code': { status: 'done', job_id: 'child', verification: { ok: true, command: 'lint' } },
  });
  assert.deepEqual(mismatch.toDispatch, []);
  const passed = reduceStagedWorkflow(def, mismatch.next, {
    'fix/code': { status: 'done', job_id: 'child', verification },
  });
  assert.deepEqual(
    passed.toDispatch.map((item) => item.slot),
    ['review/audit']
  );
});

function prepareGate(repo) {
  const def = gatedWorkflow(true);
  const workflow = buildInitialWorkflowState(def);
  Object.assign(workflow.tasks['fix/code'], { phase: 'running', job_id: 'child' });
  const job = saveFlowJob(repo, 'flow-gate', { workflow });
  const child = saveFlowJob(repo, 'child', { target: 'codex', workflow: null, pid: process.pid });
  fs.writeFileSync(child.result_file, 'Fixed');
  const publishStatus = () =>
    fs.writeFileSync(child.result_file + '.status.json', JSON.stringify({ status: 'done' }));
  const publishState = (ok) => {
    updateJob(child.id, { status: 'done', verification: { ok, command: 'npm test' } }, repo);
  };
  const saved = () => loadState(repo).jobs.find((j) => j.id === job.id).workflow;
  const run = () =>
    runStagedWorkflow({
      flowJobId: job.id,
      job,
      spec: {},
      rawWorkflow: def,
      root: repo,
      signal: AbortSignal.timeout(5000),
    });
  return { publishStatus, publishState, saved, run };
}

test('a required gate blocks failure in either write order', async () => {
  for (const statusFirst of [true, false]) {
    await withTempWorkspace(async ({ repo }) => {
      const { publishStatus, publishState, saved, run } = prepareGate(repo);
      if (statusFirst) publishStatus();
      else publishState(false);
      const result = run();
      await new Promise((resolve) => setImmediate(resolve));
      const first = saved();
      if (statusFirst) publishState(false);
      else publishStatus();
      const blocked = await result;
      assert.equal(first.phase, statusFirst ? 'running' : 'attention');
      assert.equal(first.tasks['review/audit'].job_id, null);
      assert.equal(blocked.kind, 'staged_blocked');
      assert.equal(blocked.evidence.reason, 'failed');
      assert.equal(saved().tasks['review/audit'].job_id, null);
    });
  }
});

test('a required gate rechecks missing evidence on resume before approval', async () => {
  await withTempWorkspace(async ({ repo, home }) => {
    const { publishStatus, publishState, saved, run } = prepareGate(repo);
    publishStatus();
    const blocked = await run();
    assert.equal(blocked.kind, 'staged_blocked');
    assert.equal(blocked.evidence.reason, 'missing');
    assert.match(blocked.text, /braid flow resume flow-gate/u);
    assert.equal(saved().phase, 'attention');
    assert.equal(saved().tasks['review/audit'].job_id, null);
    const parent = updateJob('flow-gate', { status: 'attention', reason: 'blocked' }, repo);
    assert.ok(parent);
    const observation = JSON.parse(
      runBraidInHome(['observe', 'flow-gate'], { cwd: repo, home }).stdout
    );
    assert.equal(observation.recovery.continue, 'braid flow resume flow-gate');
    assert.match(observation.summary, /verification/iu);

    publishState(true);
    const resumed = await run();
    assert.equal(resumed.kind, 'staged_waiting_approval');
    const recovered = saved();
    assert.equal(recovered.gate_blocked, undefined);
    assert.equal(recovered.error, null);
    assert.equal(recovered.stages[1].error, null);
    assert.equal(recovered.tasks['fix/code'].verification.ok, true);
  });
});

test('required approval checks dependency rounds and accepts legacy tasks', async () => {
  await withTempWorkspace(async ({ repo }) => {
    const workflow = buildInitialWorkflowState(gatedWorkflow(true));
    workflow.execution_seq = 3;
    workflow.phase = 'waiting_approval';
    workflow.stages[0].phase = 'done';
    workflow.stages[1].phase = 'waiting_approval';
    Object.assign(workflow.tasks['fix/code'], { phase: 'done', job_id: 'child', execution_seq: 2 });
    const parent = saveFlowJob(repo, 'flow-gate', { status: 'attention', workflow });
    const child = saveFlowJob(repo, 'child', {
      target: 'codex',
      workflow: null,
      status: 'done',
      workflow_task: { flow_id: parent.id, stage_key: 'fix', task_key: 'code', execution_seq: 1 },
      verification: { command: 'npm test', ok: true },
    });
    fs.writeFileSync(child.result_file, 'Fixed');
    const dependency = () =>
      buildWorkflowApprovalEvidence(parent, null, repo).approvals[0].dependencies[0].tasks[0];
    assert.equal(dependency().issue, 'stale');
    const rejected = approveStagedWorkflow(parent.id, 'review', { root: repo });
    assert.equal(rejected.ok, false);
    assert.match(rejected.error, /verify_gate_blocked.*fix\/code/u);
    assert.equal(loadState(repo).jobs[0].workflow.stages[1].approved_at, null);

    child.workflow_task.execution_seq = 2;
    updateJob(child.id, { workflow_task: child.workflow_task }, repo);
    assert.equal(dependency().execution_seq, 2);
    assert.equal(dependency().summary_excerpt, 'Fixed');
    assert.equal(dependency().issue, 'verification_missing');
    assert.equal(approveStagedWorkflow(parent.id, 'review', { root: repo }).ok, false);
    const verified = {
      ...child.verification,
      verified_at: new Date().toISOString(),
      ...captureWorkspaceFingerprint(repo),
    };
    updateJob(child.id, { verification: verified }, repo);
    assert.equal(dependency().verification.freshness, 'current');
    for (const invalid of [
      { verified_at: 'invalid' },
      { exit_code: 1 },
      { timed_out: true },
      { ok: 'false' },
    ]) {
      updateJob(child.id, { verification: { ...verified, ...invalid } }, repo);
      assert.ok(dependency().issue, JSON.stringify(invalid));
      assert.equal(approveStagedWorkflow(parent.id, 'review', { root: repo }).ok, false);
    }
    updateJob(child.id, { verification: verified }, repo);
    delete child.workflow_task.execution_seq;
    updateJob(child.id, { workflow_task: child.workflow_task }, repo);
    assert.equal(dependency().issue, undefined);
    assert.equal(approveStagedWorkflow(parent.id, 'review', { root: repo }).ok, true);
  });
});

test('an approval gate honors the same recovered branch as the scheduler', async () => {
  await withTempWorkspace(async ({ repo }) => {
    const def = gatedWorkflow(true);
    def.stages[0].onFail = { goto: 'review' };
    const initial = buildInitialWorkflowState(def);
    Object.assign(initial.tasks['fix/code'], { phase: 'running', job_id: 'child' });
    const { next } = reduceStagedWorkflow(def, initial, { 'fix/code': { status: 'error' } });
    assert.equal(next.stages[0].fallback_routed, true);
    assert.equal(next.waiting_stage, 'review');
    const job = saveFlowJob(repo, 'flow-fallback', { status: 'attention', workflow: next });
    const approval = approveStagedWorkflow(job.id, 'review', { root: repo });
    assert.equal(approval.ok, true, approval.error);
  });
});

test('a required verify gate blocks the dependent stage with structured evidence', async () => {
  await withTempWorkspace(async ({ repo, home }) => {
    fs.writeFileSync(path.join(repo, 'fail.mjs'), 'process.exit(1);\n');
    const flowPath = path.join(repo, 'gated.mjs');
    fs.writeFileSync(
      flowPath,
      [
        'export const workflow = {',
        '  stages: [',
        '    {',
        "      key: 'fix',",
        '      tasks: [',
        '        {',
        "          key: 'implement',",
        "          target: 'codex',",
        "          prompt: 'CODER_DEV_TASK',",
        "          verify: 'node fail.mjs',",
        '        },',
        '      ],',
        '    },',
        '    {',
        "      key: 'review',",
        "      verifyGate: 'required',",
        '      tasks: [',
        '        {',
        "          key: 'audit',",
        "          target: 'agy',",
        '          readonly: true,',
        "          prompt: 'OPEN_PR_STEP',",
        "          inputs: [{ stageKey: 'fix', taskKey: 'implement' }],",
        '        },',
        '      ],',
        '    },',
        '  ],',
        '};',
        '',
      ].join('\n')
    );

    const started = runBraidInHome(['flow', flowPath, '--json', '--prompt', 'gate it'], {
      cwd: repo,
      home,
    });
    const flowId = JSON.parse(started.stdout).flow_id;
    const blocked = runBraidInHome(['wait', flowId, '--timeout', '90s'], { cwd: repo, home });
    assert.equal(blocked.code, 5, blocked.stderr);
    assert.match(blocked.stdout, /verify_gate_blocked/u);
    assert.match(blocked.stdout, /braid flow .*gated[.]mjs/u);

    // Two saves land attention (workflow first, status second), so poll briefly instead of
    // racing a loaded runner between them.
    let flow = null;
    for (let i = 0; i < 100; i += 1) {
      flow = loadState(repo).jobs.find((j) => j.id === flowId);
      if (flow?.status === 'attention') break;
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(flow.status, 'attention');
    assert.equal(flow.reason, 'blocked');
    assert.equal(flow.workflow.phase, 'attention');
    const fix = flow.workflow.tasks['fix/implement'];
    assert.ok(fix.job_id);
    assert.equal(flow.workflow.tasks['review/audit'].phase, 'pending');
    assert.equal(flow.workflow.tasks['review/audit'].job_id, null);
    assert.equal(flow.workflow.gate_blocked.code, 'verify_gate_blocked');
    assert.equal(flow.workflow.gate_blocked.reason, 'failed');
    const observation = JSON.parse(runBraidInHome(['observe', flowId], { cwd: repo, home }).stdout);
    assert.match(observation.summary, /verification failed/iu);
    assert.equal(flow.workflow.gate_blocked.stage, 'fix');
    assert.equal(flow.workflow.gate_blocked.task, 'implement');
    assert.equal(flow.workflow.gate_blocked.job_id, fix.job_id);
    assert.equal(flow.workflow.gate_blocked.gate_stage, 'review');
    const reviewJobs = loadState(repo).jobs.filter(
      (j) => j.flow_id === flowId && j.flow_stage === 'review'
    );
    assert.equal(reviewJobs.length, 0, 'gated stage must not dispatch');

    const trace = JSON.parse(fs.readFileSync(traceFilePath(flowId, repo), 'utf8'));
    assert.ok(
      trace.steps.some((s) => s.stage === 'fix' && s.jobId === fix.job_id && s.status === 'error'),
      'trace must carry stage/task/job_id evidence'
    );
  });
});
