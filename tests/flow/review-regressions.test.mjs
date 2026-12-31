import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { buildWorkflowApprovalEvidence } from '../../src/flow/approval-evidence.mjs';
import { ensureWorkflowCheckpoint } from '../../src/flow/checkpoint.mjs';
import { validateStagedWorkflowDefinition } from '../../src/flow/staged.mjs';
import { runStagedWorkflow } from '../../src/flow/staged-runner.mjs';
import { loadFlowTrace } from '../../src/flow/trace.mjs';
import { updateState, workspaceStateDir } from '../helpers/state.mjs';
import { executeControlAction, listWorkspaceBoard } from '../helpers/native.mjs';
import { runBraidInHome, withTempWorkspace } from '../helpers/sidebar.mjs';

test('approval evidence follows hard gates through skipped stages', () => {
  const stage = { key: 'ship', phase: 'waiting_approval', verify_gate: 'required' };
  const source = { phase: 'done', stage_key: 'fix', job_id: 'child', verify: 'npm test' };
  const flow = {
    id: 'flow',
    target: 'flow',
    workflow: {
      phase: 'waiting_approval',
      waiting_stage: 'ship',
      stages: [{ key: 'fix', phase: 'done' }, { key: 'optional', phase: 'skipped' }, stage],
      tasks: { 'fix/code': source },
    },
  };
  const child = {
    id: 'child',
    flow_id: flow.id,
    status: 'done',
    verification: { ok: false, command: 'npm test' },
  };
  function evidence() {
    const approvals = buildWorkflowApprovalEvidence(flow, [{ job: child }]);
    const blocked_stages = (approvals?.approvals || [])
      .filter(({ verify_gate_blocked }) => verify_gate_blocked)
      .map(({ waiting_stage }) => waiting_stage.key);
    return { blocked_stages, dependencies: approvals.approvals[0].dependencies };
  }
  const required = evidence();
  assert.deepEqual(required.blocked_stages, ['ship']);
  assert.ok(required.dependencies.some((dep) => dep.key === 'fix' && dep.tasks[0].issue));
  source.phase = 'skipped';
  assert.deepEqual(evidence().blocked_stages, []);
  source.phase = 'done';
  delete stage.verify_gate;
  flow.workflow.stages.splice(1, 1);
  assert.ok(evidence().dependencies[0].tasks[0].issue);
  assert.deepEqual(evidence().blocked_stages, []);
});

function git(repo, args) {
  const res = spawnSync('git', args, { cwd: repo, encoding: 'utf8', windowsHide: true });
  assert.equal(res.status, 0, res.stderr || `git ${args.join(' ')} failed`);
  return res.stdout.trim();
}

function initCommittedRepo(repo) {
  git(repo, ['config', 'user.email', 'test@braid.local']);
  git(repo, ['config', 'user.name', 'Braid Test']);
  fs.writeFileSync(path.join(repo, 'README.md'), 'init\n', 'utf8');
  git(repo, ['add', 'README.md']);
  git(repo, ['commit', '-m', 'init']);
}

test('BUG-02 & BUG-03 staged workflow with worktree + approval retains full trace', async () => {
  await withTempWorkspace(async ({ repo, home }) => {
    initCommittedRepo(repo);
    const flowDir = path.join(repo, '.braid', 'flows', 'wt-staged');
    fs.mkdirSync(flowDir, { recursive: true });
    fs.writeFileSync(
      path.join(flowDir, 'flow.mjs'),
      `export const workflow = {
  stages: [
    {
      key: 'analyze',
      title: 'Analyze in worktree',
      tasks: [{ key: 'scan', target: 'codex', worktree: true, prompt: 'Scan {{prompt}}' }],
    },
    {
      key: 'ship',
      title: 'Ship',
      requiresApproval: true,
      tasks: [
        {
          key: 'deliver',
          target: 'codex',
          inputs: [{ stageKey: 'analyze', taskKey: 'scan' }],
          prompt: 'Ship {{stages.analyze.scan}}',
        },
      ],
    },
  ],
};
`
    );

    const start = runBraidInHome(
      ['flow', 'wt-staged', '--json', '--prompt', 'verify worktree staged flow'],
      { cwd: repo, home }
    );
    assert.equal(start.code, 0, start.stderr);
    const flowId = JSON.parse(start.stdout).flow_id;

    const wait1 = runBraidInHome(['wait', flowId, '--timeout', '30s'], { cwd: repo, home });
    assert.equal(wait1.code, 5, wait1.stderr);
    assert.match(wait1.stdout, /paused before stage "ship"/u);

    const approve = runBraidInHome(['flow', 'approve', flowId, 'ship', '--json'], {
      cwd: repo,
      home,
    });
    assert.equal(approve.code, 0, approve.stderr);

    const wait2 = runBraidInHome(['wait', flowId, '--timeout', '30s'], { cwd: repo, home });
    assert.equal(wait2.code, 0, wait2.stderr);

    const trace = loadFlowTrace(flowId, repo);
    assert.deepEqual(
      trace.steps.map((s) => s.stage),
      ['analyze', 'ship'],
      'trace must retain stage 1 and stage 2 across approval resume'
    );
  });
});

test('BUG-06 restarted_from recovery clears attention and threads archive/delete', async () => {
  await withTempWorkspace(async ({ repo }) => {
    const twoDaysAgo = new Date(Date.now() - 2 * 86_400_000).toISOString();
    const oneDayAgo = new Date(Date.now() - 86_400_000).toISOString();
    const jobA = {
      id: 'codex-r1',
      target: 'codex',
      status: 'error',
      reason: 'boom',
      cwd: repo,
      started_at: twoDaysAgo,
      finished_at: twoDaysAgo,
    };
    const jobB = {
      id: 'codex-r2',
      target: 'codex',
      status: 'done',
      restarted_from: 'codex-r1',
      cwd: repo,
      started_at: oneDayAgo,
      finished_at: oneDayAgo,
    };
    updateState((s) => s.jobs.push(jobA, jobB), repo);

    const tree = listWorkspaceBoard(repo).session_tree;
    const thread = tree.sessions
      .flatMap((s) => s.threads)
      .find((t) => t.head_job_id === 'codex-r2');
    assert.ok(thread, 'restarted pair must form one thread');
    assert.equal(thread.turn_count, 2);
    assert.equal(thread.needs_attention, false, 'recovered head must clear needs_attention');

    const trajectoryDir = workspaceStateDir(repo);
    const arch = await executeControlAction({
      action: 'archive',
      workspace: repo,
      trajectoryDir,
      payload: { ids: ['codex-r2'], includeThread: true },
    });
    assert.equal(arch.status, 200, JSON.stringify(arch.body));
    assert.deepEqual(arch.body.updated.sort(), ['codex-r1', 'codex-r2']);

    const del = await executeControlAction({
      action: 'delete',
      workspace: repo,
      trajectoryDir,
      payload: { ids: ['codex-r2'], includeThread: true },
    });
    assert.equal(del.status, 200, JSON.stringify(del.body));
    assert.deepEqual(del.body.deleted.sort(), ['codex-r1', 'codex-r2']);
  });
});

test('BUG-09 staged workflow does not churn state.json during idle child wait', async () => {
  await withTempWorkspace(async ({ repo }) => {
    const rawWorkflow = {
      stages: [{ key: 's1', tasks: [{ key: 't1', target: 'codex', prompt: 'Wait' }] }],
    };
    const dir = path.join(workspaceStateDir(repo), 'jobs');
    const specFile = path.join(dir, 'flow-idle.spec.json');
    fs.writeFileSync(specFile, '{}');
    const job = { id: 'flow-idle', target: 'flow', spec_file: specFile, status: 'running' };
    updateState((s) => s.jobs.push(job), repo);
    ensureWorkflowCheckpoint(job.id, validateStagedWorkflowDefinition(rawWorkflow), specFile, repo);
    updateState((s) => {
      s.jobs.find((j) => j.id === job.id).workflow.tasks['s1/t1'] = {
        phase: 'running',
        job_id: 'child-idle',
      };
      s.jobs.push({ id: 'child-idle', target: 'codex', status: 'running', pid: process.pid });
    }, repo);

    const stateFile = path.join(workspaceStateDir(repo), 'state.json');
    const ac = new AbortController();
    const runP = runStagedWorkflow({
      flowJobId: job.id,
      job,
      spec: {},
      rawWorkflow,
      root: repo,
      signal: ac.signal,
    }).catch(() => {});

    await new Promise((r) => setTimeout(r, 150));
    const mtimeAfterInit = fs.statSync(stateFile).mtimeMs;
    await new Promise((r) => setTimeout(r, 550));
    const mtimeAfterIdle = fs.statSync(stateFile).mtimeMs;
    ac.abort();
    await runP;

    assert.equal(mtimeAfterIdle, mtimeAfterInit, 'idle polls must not rewrite state.json');
  });
});

test('BUG-13 approval evidence redacts PEM across cap and export hides abs path', async () => {
  await withTempWorkspace(async ({ repo, home }) => {
    const dir = path.join(workspaceStateDir(repo), 'jobs');
    const resultFile = path.join(dir, 'secret-child.result.md');
    const pem =
      '-----BEGIN PRIVATE KEY-----\n' +
      'MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcw'.repeat(10) +
      '\n-----END PRIVATE KEY-----';
    fs.writeFileSync(resultFile, `${'ok '.repeat(75)}${pem} done`);

    const child = {
      id: 'codex-sec',
      target: 'codex',
      status: 'done',
      cwd: repo,
      flow_id: 'flow-sec',
      flow_stage: 'fix',
      flow_role: 'code',
      result_file: resultFile,
      worktree_path: path.join(repo, '.braid-wt', 'secret-wt'),
      worktree_name: 'secret-wt',
      workspace_delta: [' M src/app.mjs'],
      verification: { ok: true, command: `TOKEN=ghp_${'a'.repeat(30)} npm test` },
    };
    const flowJob = {
      id: 'flow-sec',
      target: 'flow',
      status: 'attention',
      workflow: {
        phase: 'waiting_approval',
        waiting_stage: 'ship',
        stages: [
          { key: 'fix', title: 'Fix', phase: 'done' },
          { key: 'ship', title: 'Ship', phase: 'waiting_approval', requires_approval: true },
        ],
        tasks: { 'fix/code': { phase: 'done', job_id: 'codex-sec' } },
      },
    };
    const evidence = buildWorkflowApprovalEvidence(
      flowJob,
      [{ job: child, entry: { workspace_root: repo } }],
      repo
    );
    const task = evidence.previous_stage.tasks[0];
    assert.doesNotMatch(task.summary_excerpt, /BEGIN PRIVATE KEY|MIIEvQIBADAN/u);
    assert.doesNotMatch(task.verification.command, /ghp_/u);
    assert.deepEqual(task.changed_files, ['src/app.mjs']);

    updateState((s) => s.jobs.push(child), repo);
    const md = runBraidInHome(['result', 'codex-sec', '--markdown', '--redact'], {
      cwd: repo,
      home,
    });
    assert.equal(md.code, 0, md.stderr);
    assert.equal(md.stdout.includes(child.worktree_path), false);
    assert.match(md.stdout, /- Worktree: secret-wt/u);
  });
});
