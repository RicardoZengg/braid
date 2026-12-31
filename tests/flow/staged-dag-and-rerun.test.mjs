import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  computeAffectedStages,
  effectiveStageDependencies,
  reduceStagedWorkflow,
  renderStageTaskPrompt,
  validateStagedWorkflowDefinition,
} from '../../src/flow/staged.mjs';
import {
  buildInitialWorkflowState,
  claimStagedFlowRerun,
  saveWorkflowCheckpoint,
} from '../../src/flow/checkpoint.mjs';
import { buildStagedSummaryMarkdown } from '../../src/flow/staged-runner.mjs';
import { loadState, updateState, workspaceStateDir } from '../helpers/state.mjs';
import { runBraidInHome, withTempWorkspace } from '../helpers/sidebar.mjs';
import { BRAID_BIN } from '../helpers/paths.mjs';

const braidInHome = (args, options = {}) =>
  runBraidInHome(args, { ...options, env: { BRAID_BIN, ...options.env } });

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
    log_file: path.join(dir, `${id}.log`),
    workflow: overrides.workflow || { phase: 'running', execution_seq: 1, stages: [], tasks: {} },
    ...overrides,
  };
  updateState((state) => state.jobs.push(job), repo);
  return job;
}

function snapshotOf(def) {
  return {
    version: 1,
    definition_hash: def.definitionHash,
    phase: 'running',
    waiting_stage: null,
    execution_seq: 1,
    pools: { ...(def.pools || {}) },
    stages: def.stages.map((s) => ({
      key: s.key,
      title: s.title,
      requires_approval: Boolean(s.requiresApproval),
      phase: 'pending',
      approved_at: null,
      error: null,
    })),
    tasks: Object.fromEntries(
      def.stages.flatMap((s) =>
        s.tasks.map((t) => [
          `${s.key}/${t.key}`,
          { phase: 'pending', job_id: null, result_ref: null, error: null },
        ])
      )
    ),
  };
}

const oneTask = (key = 't', prompt = 'x') => ({
  key,
  target: 'codex',
  prompt,
});

test('stages without dependsOn/when/onFail keep the identical hash and run sequentially', () => {
  const plain = validateStagedWorkflowDefinition({
    stages: [
      { key: 's1', tasks: [oneTask('t', 'one')] },
      { key: 's2', tasks: [oneTask('t', 'two')] },
    ],
  });
  const explicit = validateStagedWorkflowDefinition({
    stages: [
      {
        key: 's1',
        dependsOn: undefined,
        when: undefined,
        onFail: undefined,
        tasks: [oneTask('t', 'one')],
      },
      { key: 's2', tasks: [oneTask('t', 'two')] },
    ],
  });
  assert.equal(explicit.definitionHash, plain.definitionHash);
  for (const field of ['dependsOn', 'when', 'onFail']) {
    assert.equal(Object.hasOwn(plain.stages[0], field), false, `${field} must stay off the stage`);
  }
  assert.deepEqual(effectiveStageDependencies(plain, 0), []);
  assert.deepEqual(effectiveStageDependencies(plain, 1), ['s1']);

  let r = reduceStagedWorkflow(plain, snapshotOf(plain), {});
  assert.deepEqual(
    r.toDispatch.map((i) => i.slot),
    ['s1/t']
  );
  r = reduceStagedWorkflow(plain, r.next, { 's1/t': { status: 'done' } });
  assert.deepEqual(
    r.toDispatch.map((i) => i.slot),
    ['s2/t']
  );
});

test('declarative DAG validation rejects forward/self/unknown references', () => {
  const build = (stages) => validateStagedWorkflowDefinition({ stages });
  const cases = [
    [/dependsOn/u, [{ key: 'a', dependsOn: 'x', tasks: [oneTask()] }]],
    [/dependsOn/u, [{ key: 'a', dependsOn: ['a'], tasks: [oneTask()] }]],
    [
      /dependsOn/u,
      [
        { key: 'a', dependsOn: ['b'], tasks: [oneTask()] },
        { key: 'b', tasks: [oneTask()] },
      ],
    ],
    [/dependsOn/u, [{ key: 'a', dependsOn: ['zz'], tasks: [oneTask()] }]],
    [
      /when/u,
      [
        { key: 'a', tasks: [oneTask()] },
        { key: 'b', when: { stage: 'a', status: 'nope' }, tasks: [oneTask()] },
      ],
    ],
    [/when/u, [{ key: 'a', when: { stage: 'b', status: 'done' }, tasks: [oneTask()] }]],
    [
      /when/u,
      [
        { key: 'a', tasks: [oneTask()] },
        { key: 'b', when: { stage: 'a', task: 'zz', status: 'done' }, tasks: [oneTask()] },
      ],
    ],
    [
      /when/u,
      [
        { key: 'a', tasks: [oneTask()] },
        { key: 'b', when: { stage: 'a', status: 'done', match: '' }, tasks: [oneTask()] },
      ],
    ],
    [/onFail/u, [{ key: 'a', onFail: { goto: 'a' }, tasks: [oneTask()] }]],
    [
      /onFail/u,
      [
        { key: 'a', tasks: [oneTask()] },
        { key: 'b', onFail: { goto: 'a' }, tasks: [oneTask()] },
      ],
    ],
    [/onFail/u, [{ key: 'a', onFail: { goto: 'zz' }, tasks: [oneTask()] }]],
  ];
  for (const [re, stages] of cases) {
    assert.throws(() => build(stages), re);
  }
});

function diamondDef() {
  return validateStagedWorkflowDefinition({
    stages: [
      { key: 'plan', tasks: [oneTask('p', 'plan')] },
      { key: 'backend', dependsOn: ['plan'], tasks: [oneTask('api', 'backend')] },
      {
        key: 'frontend',
        dependsOn: ['plan'],
        when: { stage: 'plan', task: 'p', status: 'done', match: 'UI-APPROVED' },
        tasks: [oneTask('ui', 'frontend')],
      },
      {
        key: 'integrate',
        dependsOn: ['backend', 'frontend'],
        tasks: [
          {
            key: 'merge',
            target: 'codex',
            prompt: 'merge {{stages.frontend.ui}} and {{stages.backend.api}}',
            inputs: [
              { stageKey: 'frontend', taskKey: 'ui' },
              { stageKey: 'backend', taskKey: 'api' },
            ],
          },
        ],
      },
    ],
  });
}

test('diamond DAG skips an unmet when branch yet still runs the downstream join', () => {
  const def = diamondDef();
  let r = reduceStagedWorkflow(def, snapshotOf(def), {});
  assert.deepEqual(
    r.toDispatch.map((i) => i.slot),
    ['plan/p']
  );
  r = reduceStagedWorkflow(def, r.next, { 'plan/p': { status: 'done' } });
  assert.deepEqual(
    r.toDispatch.map((i) => i.slot),
    ['backend/api']
  );
  r = reduceStagedWorkflow(
    def,
    r.next,
    { 'backend/api': { status: 'done' } },
    { stageOutputs: { plan: { p: 'no UI approval here' } } }
  );

  const frontend = r.next.stages.find((s) => s.key === 'frontend');
  assert.equal(frontend.phase, 'skipped');
  assert.equal(frontend.skipped_reason, 'when_unmet');
  assert.equal(r.next.tasks['frontend/ui'].phase, 'skipped');
  assert.deepEqual(
    r.toDispatch.map((i) => i.slot),
    ['integrate/merge']
  );

  const integrateTask = def.stages[3].tasks[0];
  const skipped = new Set(r.next.stages.filter((s) => s.phase === 'skipped').map((s) => s.key));
  const rendered = renderStageTaskPrompt(
    integrateTask,
    '',
    { plan: { p: 'no UI' }, backend: { api: 'OK' } },
    null,
    skipped
  );
  assert.doesNotMatch(rendered, /\{\{/u, 'no raw placeholder may leak');
  assert.match(rendered, /merge\s+and OK/u);
});

function onFailDef() {
  return validateStagedWorkflowDefinition({
    stages: [
      { key: 'a', onFail: { goto: 'fallback' }, tasks: [oneTask('t', 'a')] },
      { key: 'b', tasks: [oneTask('t', 'b')] },
      { key: 'fallback', tasks: [oneTask('t', 'fallback')] },
    ],
  });
}

test('onFail goto keeps the failed stage failed, skips intermediates, and recovers', () => {
  const def = onFailDef();
  let r = reduceStagedWorkflow(def, snapshotOf(def), {});
  assert.deepEqual(
    r.toDispatch.map((i) => i.slot),
    ['a/t']
  );

  r = reduceStagedWorkflow(def, r.next, { 'a/t': { status: 'failed', error: 'boom' } });
  const failed = r.next.stages.find((s) => s.key === 'a');
  assert.equal(failed.phase, 'failed');
  assert.equal(failed.fallback_routed, true);
  assert.equal(failed.fallback_target, 'fallback');
  assert.equal(r.next.stages.find((s) => s.key === 'b').phase, 'skipped');
  assert.equal(r.next.stages.find((s) => s.key === 'b').skipped_reason, 'on_fail_goto:fallback');
  assert.deepEqual(r.next.recovered_via_fallback, [{ from: 'a', to: 'fallback', error: 'boom' }]);
  assert.deepEqual(
    r.toDispatch.map((i) => i.slot),
    ['fallback/t']
  );

  r = reduceStagedWorkflow(def, r.next, { 'fallback/t': { status: 'done' } });
  assert.equal(r.next.phase, 'done');
  assert.equal(r.next.stages.find((s) => s.key === 'a').phase, 'failed');
  const summary = buildStagedSummaryMarkdown(def, r.next, {});
  assert.match(summary, /## Fallback Recovery/u);
  assert.match(summary, /`a` -> `fallback`/u);
  assert.match(summary, /skipped \(on_fail_goto:fallback\)/u);

  // A failing fallback target still fails the whole workflow.
  let bad = reduceStagedWorkflow(def, snapshotOf(def), {});
  bad = reduceStagedWorkflow(def, bad.next, { 'a/t': { status: 'failed' } });
  bad = reduceStagedWorkflow(def, bad.next, { 'fallback/t': { status: 'failed' } });
  assert.equal(bad.next.phase, 'failed');
});

test('flow cancel cancels a paused workflow and rejects stale writes', async () => {
  await withTempWorkspace(async ({ repo, home }) => {
    const def = validateStagedWorkflowDefinition({
      stages: [
        { key: 's1', tasks: [oneTask('t', 'one')] },
        { key: 's2', requiresApproval: true, tasks: [oneTask('t', 'two')] },
      ],
    });
    const workflow = buildInitialWorkflowState(def);
    workflow.stages[0].phase = 'done';
    workflow.stages[1].phase = 'waiting_approval';
    workflow.phase = 'waiting_approval';
    workflow.waiting_stage = 's2';
    saveFlowJob(repo, 'flow-paused', { status: 'attention', reason: 'waiting_approval', workflow });

    const res = braidInHome(['flow', 'cancel', 'flow-paused', '--json'], { cwd: repo, home });
    assert.equal(res.code, 0, res.stderr);
    const parsed = JSON.parse(res.stdout);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.was_running, false);

    const after = loadState(repo).jobs.find((j) => j.id === 'flow-paused');
    assert.equal(after.status, 'canceled');
    assert.equal(after.workflow.phase, 'canceled');
    assert.equal(after.workflow.execution_seq, 2);
    assert.equal(after.workflow.stages[1].phase, 'canceled');

    const stale = saveWorkflowCheckpoint(
      'flow-paused',
      { ...after.workflow, phase: 'running' },
      repo,
      { expectedSeq: 1 }
    );
    assert.deepEqual(stale, { stale: true });

    // Canceling an already-done workflow must be a safe no-op without mutating its checkpoint.
    const doneWf = buildInitialWorkflowState(def);
    doneWf.phase = 'done';
    doneWf.stages.forEach((s) => {
      s.phase = 'done';
    });
    saveFlowJob(repo, 'flow-done', { status: 'done', pid: null, workflow: doneWf });
    const doneCancel = braidInHome(['flow', 'cancel', 'flow-done', '--json'], {
      cwd: repo,
      home,
    });
    assert.equal(doneCancel.code, 0, doneCancel.stderr);
    const doneParsed = JSON.parse(doneCancel.stdout);
    assert.equal(doneParsed.already_terminal, true);
    assert.equal(doneParsed.status, 'done');
    assert.equal(
      loadState(repo).jobs.find((j) => j.id === 'flow-done').workflow.phase,
      'done',
      'done workflow checkpoint must not be overwritten to canceled'
    );
  });
});

test('braid flow cancel stops a running flow and its live child job', async () => {
  await withTempWorkspace(async ({ repo, home }) => {
    const flowPath = path.join(repo, 'cancel-demo.mjs');
    fs.writeFileSync(
      flowPath,
      'export const workflow = {\n' +
        "  stages: [{ key: 'work', tasks: [{ key: 'code', target: 'codex', " +
        "prompt: 'hang now' }] }],\n" +
        '};\n'
    );
    const started = braidInHome(['flow', flowPath, '--json', '--prompt', 'cancel demo'], {
      cwd: repo,
      home,
      env: { FAKE_CODEX_HANG: '1' },
    });
    const flowId = JSON.parse(started.stdout).flow_id;

    let flow = null;
    let child = null;
    for (let i = 0; i < 240; i += 1) {
      const state = loadState(repo);
      flow = state.jobs.find((j) => j.id === flowId);
      const childId = flow?.workflow?.tasks?.['work/code']?.job_id;
      child = childId ? state.jobs.find((j) => j.id === childId) : null;
      if (child && ['running', 'claimed'].includes(child.status)) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.ok(child, 'the hanging child job should be dispatched');
    const seqBefore = flow.workflow.execution_seq;

    const res = braidInHome(['flow', 'cancel', flowId, '--json'], { cwd: repo, home });
    assert.equal(res.code, 0, res.stderr);
    assert.equal(JSON.parse(res.stdout).was_running, true);

    const after = loadState(repo).jobs.find((j) => j.id === flowId);
    assert.equal(after.status, 'canceled');
    assert.equal(after.workflow.phase, 'canceled');
    assert.ok(after.workflow.execution_seq > seqBefore);
    assert.equal(after.workflow.tasks['work/code'].phase, 'canceled');
    const childAfter = loadState(repo).jobs.find((j) => j.id === child.id);
    // The child is torn down mid-turn; it settles canceled, or error if it was killed first.
    assert.notEqual(childAfter.status, 'running', 'the child job must not keep running');
    assert.ok(['canceled', 'error'].includes(childAfter.status), childAfter.status);
  });
});

test('claimStagedFlowRerun rejects running flows and preserves predecessors', async () => {
  await withTempWorkspace(async ({ repo }) => {
    const def = validateStagedWorkflowDefinition({
      stages: [
        { key: 's1', tasks: [oneTask('t', 'one')] },
        { key: 's2', tasks: [oneTask('t', 'two')] },
        { key: 's3', tasks: [oneTask('t', 'three')] },
      ],
    });

    // Running flow => no rerun.
    const running = buildInitialWorkflowState(def);
    running.stages[0].phase = 'running';
    Object.assign(running.tasks['s1/t'], { phase: 'running', job_id: 'live-child' });
    saveFlowJob(repo, 'flow-running', { status: 'running', pid: process.pid, workflow: running });
    const rejected = claimStagedFlowRerun('flow-running', repo, { fromStageKey: 's1', def });
    assert.equal(rejected.ok, false);
    assert.equal(rejected.running, true);

    // Completed flow => rerun from s2 keeps s1, resets s2/s3 only.
    const done = buildInitialWorkflowState(def);
    done.stages.forEach((s) => {
      s.phase = 'done';
    });
    Object.assign(done.tasks['s1/t'], { phase: 'done', job_id: 'job-s1', result_ref: 'ref-s1' });
    Object.assign(done.tasks['s2/t'], { phase: 'done', job_id: 'job-s2', result_ref: 'ref-s2' });
    Object.assign(done.tasks['s3/t'], { phase: 'done', job_id: 'job-s3' });
    done.phase = 'done';
    saveFlowJob(repo, 'flow-rerun', { status: 'done', pid: null, workflow: done });

    assert.deepEqual(computeAffectedStages(def, 's2'), ['s2', 's3']);
    const claim = claimStagedFlowRerun('flow-rerun', repo, { fromStageKey: 's2', def });
    assert.equal(claim.ok, true, claim.error);
    assert.deepEqual(claim.reset_stages, ['s2', 's3']);
    assert.deepEqual(claim.preserved_stages, ['s1']);

    const after = loadState(repo).jobs.find((j) => j.id === 'flow-rerun').workflow;
    assert.equal(after.tasks['s1/t'].job_id, 'job-s1');
    assert.equal(after.tasks['s1/t'].result_ref, 'ref-s1');
    assert.equal(after.tasks['s1/t'].phase, 'done');
    assert.equal(after.stages[0].phase, 'done');
    assert.equal(after.tasks['s2/t'].phase, 'pending');
    assert.equal(after.tasks['s2/t'].job_id, null);
    assert.equal(after.stages[1].phase, 'pending');
    assert.ok(after.execution_seq > 1);

    // A stale write from the old generation is rejected after the bump.
    assert.deepEqual(
      saveWorkflowCheckpoint('flow-rerun', { ...after, phase: 'failed' }, repo, { expectedSeq: 1 }),
      { stale: true }
    );
  });
});

test('braid flow rerun --from re-executes downstream and preserves upstream output', async () => {
  await withTempWorkspace(async ({ repo, home }) => {
    fs.writeFileSync(
      path.join(repo, 'inc-s1.mjs'),
      "import fs from 'node:fs';\n" +
        'let n = 0;\n' +
        "try { n = Number(fs.readFileSync('.s1-count', 'utf8')) || 0; } catch {}\n" +
        "fs.writeFileSync('.s1-count', String(n + 1));\n" +
        'process.exit(0);\n'
    );
    const flowPath = path.join(repo, 'rerun-demo.mjs');
    fs.writeFileSync(
      flowPath,
      'export const workflow = {\n' +
        '  pools: { codex: 1 },\n' +
        '  stages: [\n' +
        "    { key: 's1', tasks: [{ key: 'code', target: 'codex', " +
        "prompt: 'S1_MARKER {{prompt}}', verify: 'node inc-s1.mjs' }] },\n" +
        "    { key: 's2', tasks: [{ key: 'code', target: 'codex', " +
        "prompt: 'S2_MARKER from {{stages.s1.code}}', " +
        "inputs: [{ stageKey: 's1', taskKey: 'code' }] }] },\n" +
        '  ],\n' +
        '};\n'
    );

    const started = braidInHome(['flow', flowPath, '--json', '--prompt', 'rerun demo'], {
      cwd: repo,
      home,
    });
    const flowId = JSON.parse(started.stdout).flow_id;
    const waited = braidInHome(['wait', flowId, '--timeout', '90s'], { cwd: repo, home });
    assert.equal(waited.code, 0, waited.stderr);

    let flow = loadState(repo).jobs.find((j) => j.id === flowId);
    assert.equal(flow.workflow.phase, 'done');
    const s1JobId = flow.workflow.tasks['s1/code'].job_id;
    const s2JobId = flow.workflow.tasks['s2/code'].job_id;
    assert.ok(s1JobId && s2JobId);
    assert.equal(fs.readFileSync(path.join(repo, '.s1-count'), 'utf8'), '1');

    const rerun = braidInHome(['flow', 'rerun', flowId, '--from', 's2', '--wait'], {
      cwd: repo,
      home,
    });
    assert.equal(rerun.code, 0, rerun.stderr);

    flow = loadState(repo).jobs.find((j) => j.id === flowId);
    assert.equal(flow.workflow.phase, 'done');
    assert.equal(flow.workflow.tasks['s1/code'].job_id, s1JobId, 's1 must not be re-executed');
    const newS2 = flow.workflow.tasks['s2/code'].job_id;
    assert.ok(newS2 && newS2 !== s2JobId, 's2 must be re-executed with a fresh job');
    assert.equal(
      fs.readFileSync(path.join(repo, '.s1-count'), 'utf8'),
      '1',
      'the s1 side effect must not repeat'
    );

    const s2Child = loadState(repo).jobs.find((j) => j.id === newS2);
    const s2Result = fs.readFileSync(s2Child.result_file, 'utf8');
    assert.match(s2Result, /S1_MARKER/u, 's2 must receive the preserved s1 output');
  });
});
