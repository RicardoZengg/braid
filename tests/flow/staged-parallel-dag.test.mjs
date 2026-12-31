import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  approveStagedWorkflow,
  buildInitialWorkflowState,
  claimStagedFlowRerun,
  persistFrozenWorkflowSpec,
  saveWorkflowCheckpoint,
} from '../../src/flow/checkpoint.mjs';
import {
  computeAffectedStages,
  reduceStagedWorkflow,
  validateStagedWorkflowDefinition,
} from '../../src/flow/staged.mjs';
import { buildStagedSummaryMarkdown } from '../../src/flow/staged-runner.mjs';
import {
  buildStagedGraphSnapshot,
  renderDagMermaid,
  renderDagText,
  renderTraceMarkdown,
} from '../../src/flow/trace-render.mjs';
import { loadState, updateState, workspaceStateDir } from '../helpers/state.mjs';
import { appTools, callTool, rpcSync } from '../helpers/mcp.mjs';
import {
  boardAction,
  cancelBoardJob,
  executeControlAction,
  listWorkspaceBoard,
  readBoardJobDetail,
} from '../helpers/native.mjs';
import { startSidecarServer } from '../helpers/sidecar.mjs';
import { FAKE_FLOW_CLI } from '../helpers/flow.mjs';
import { flushMicrotasks, withFakeBoardEnv } from '../helpers/fake-dom.mjs';
import { BRAID_BIN } from '../helpers/paths.mjs';
import { recoveryTarget, runBraidInHome, withTempWorkspace } from '../helpers/sidebar.mjs';

const LEGACY_HASH = '06471a7ac389afbf';
const BUDGET_BYTES = 7800;
const HOST_ENV_KEYS = [
  'ANTIGRAVITY_CONVERSATION_ID',
  'ANTIGRAVITY_LS_ADDRESS',
  'ANTIGRAVITY_CSRF_TOKEN',
  'ANTIGRAVITY_SIDECAR_WEB_PORT',
  'ANTIGRAVITY_SIDECAR_UI_TOKEN',
  'CODEX_THREAD_ID',
  'DSH_SESSION_ID',
  'BRAID_CALLER_HOST',
  'BRAID_CALLER_SESSION_ID',
];

async function withCleanHostEnv(fn) {
  const saved = Object.fromEntries(HOST_ENV_KEYS.map((key) => [key, process.env[key]]));
  for (const key of HOST_ENV_KEYS) delete process.env[key];
  try {
    return await fn();
  } finally {
    for (const key of HOST_ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  }
}

function localWorkerIdentity(pid) {
  if (!Number.isInteger(pid) || pid <= 1) return null;
  if (process.platform === 'win32') {
    const script =
      'foreach ($p in [Diagnostics.Process]::GetProcessById(' +
      pid +
      ')) { $t=$p.StartTime; if ($t) { ' +
      "[Console]::WriteLine(('{0} 0 {1}' -f $p.Id," +
      "$t.ToString('yyyy-MM-ddTHH:mm:ss.fffffffK'))) } }";
    const res = spawnSync(
      'powershell',
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script],
      {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 15_000,
      }
    );
    const match = /^(\d+)\s+(\d+)\s+(.+)$/mu.exec((res.stdout || '').trim());
    return match ? { pid: Number(match[1]), born: match[3].trim() } : null;
  }
  const res = spawnSync('ps', ['-o', 'lstart=', '-p', String(pid)], {
    encoding: 'utf8',
    windowsHide: true,
    env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' },
  });
  const born = (res.stdout || '').trim();
  return born ? { pid, born } : null;
}

function oneTask(key = 't', extra = {}) {
  return { key, target: 'codex', prompt: `run ${key}`, ...extra };
}

function saveFlowJob(repo, id, overrides = {}) {
  const { specText, def, ...fields } = overrides;
  const dir = path.join(workspaceStateDir(repo), 'jobs');
  fs.mkdirSync(dir, { recursive: true });
  const specFile = path.join(dir, `${id}.spec.json`);
  fs.writeFileSync(
    specFile,
    specText || (def ? JSON.stringify({ id, target: 'flow', flow_file: 'flow.json' }) : '{}')
  );
  if (def) persistFrozenWorkflowSpec(specFile, def);
  const resultFile = overrides.result_file || path.join(dir, `${id}.result.md`);
  const job = {
    id,
    target: 'flow',
    status: 'attention',
    reason: 'waiting_approval',
    cwd: repo,
    started_at: new Date(Date.now() - 60_000).toISOString(),
    spec_file: specFile,
    result_file: resultFile,
    log_file: path.join(dir, `${id}.log`),
    workflow: { phase: 'running', execution_seq: 1, stages: [], tasks: {} },
    ...fields,
  };
  updateState((state) => state.jobs.push(job), repo);
  return job;
}

function textOf(res) {
  return res.content.map((part) => part.text).join('\n');
}

function parallelStages(...stages) {
  return validateStagedWorkflowDefinition({ parallelStages: true, stages });
}

test('stage inputs require direct or transitive dependencies', () => {
  const build = { key: 'build', dependsOn: [], tasks: [oneTask('code', { readonly: true })] };
  const docs = { key: 'docs', dependsOn: [], tasks: [oneTask('write', { readonly: true })] };
  const ship = {
    key: 'ship',
    dependsOn: ['docs'],
    tasks: [oneTask('send', { readonly: true, inputs: [{ stageKey: 'build', taskKey: 'code' }] })],
  };
  assert.throws(() => parallelStages(build, docs, ship), /ship.*send.*build\/code.*dependsOn/u);
  assert.doesNotThrow(() => parallelStages(build, { ...docs, dependsOn: ['build'] }, ship));
});

test('parallel approvals follow DAG edges across CLI, board and Inspector', async () => {
  await withTempWorkspace(async ({ repo, home }) => {
    const stage = (key, dependsOn, requiresApproval = false) => ({
      key,
      dependsOn,
      requiresApproval,
      tasks: [oneTask(key, { readonly: true })],
    });
    const workflow = {
      parallelStages: true,
      stages: [
        stage('build', []),
        stage('docs', []),
        stage('ship', ['build'], true),
        stage('publish', ['docs'], true),
        stage('release', ['build', 'docs'], true),
      ],
    };
    const flowPath = path.join(repo, 'approvals.mjs');
    fs.writeFileSync(flowPath, 'export const workflow = ' + JSON.stringify(workflow));
    const cli = (...args) => runBraidInHome(args, { cwd: repo, home });
    const started = cli('flow', flowPath, '--json', '--prompt', 'parallel');
    assert.equal(started.code, 0, started.stderr);
    const id = JSON.parse(started.stdout).flow_id;
    const wait = cli('wait', id, '--timeout', '60s');
    assert.equal(wait.code, 5, wait.stderr);
    assert.match(wait.stdout, /stage "ship" awaiting approval.\s+Prior stage: build/u);
    const board = listWorkspaceBoard(repo);
    assert.deepEqual(
      board.jobs.map((j) => j.id),
      [id]
    );
    assert.equal(board.jobs[0].waiting_approval_count, 3);
    assert.equal(board.jobs[0].flow_child_count, 2);
    const detail = readBoardJobDetail(repo, id);
    const evidence = detail.workflow_approval_evidence;
    assert.deepEqual(
      evidence.approvals.map((item) => item.dependencies.map((s) => s.key)),
      [['build'], ['docs'], ['build', 'docs']]
    );
    const status = JSON.parse(cli('flow', 'status', id, '--json').stdout);
    assert.deepEqual(status.workflow_approval_evidence, evidence);
    const request = { action: 'status', cwd: repo, id };
    const mcp = await callTool(BRAID_BIN, 'braid_flow', request);
    assert.equal(mcp.isError, false);
    assert.deepEqual(JSON.parse(mcp.content[0].text).workflow_approval_evidence, evidence);
    const approved = cli('flow', 'approve', id, 'ship', '--json');
    assert.equal(approved.code, 0, approved.stderr);
    assert.equal(cli('wait', id, '--timeout', '60s').code, 5);
    const again = listWorkspaceBoard(repo);
    assert.equal(again.jobs[0].waiting_approval_count, 2);
    assert.equal(again.jobs[0].flow_child_count, 3);
    await withFakeBoardEnv(async ({ BraidBoard, container }) => {
      const wb = BraidBoard.mountWorkbench(container, {
        host: 'agy',
        getInitialState: () => ({ workspaceLabel: repo }),
        fetchBoard: async () => again,
        fetchDetail: async () => readBoardJobDetail(repo, id),
      });
      await flushMicrotasks();
      container.querySelector('[data-ins-tab="trace"]').click();
      await flushMicrotasks();
      assert.ok(container.querySelector('[data-waiting-approvals="2"]'));
      assert.ok(container.querySelector('[data-flow-waiting="publish,release"]'));
      assert.equal(container.querySelectorAll('[data-action="flow-approve"]').length, 2);
      assert.ok(container.querySelector('[data-approval-evidence="publish"]'));
      wb.destroy();
    });
    assert.equal(cli('flow', 'cancel', id).code, 0);
    const lateApproval = cli('flow', 'approve', id, '--json');
    assert.notEqual(lateApproval.code, 0);
    assert.match(lateApproval.stderr, /canceled/u);
    assert.equal(cli('wait', id, '--timeout', '10s').code, 4);
    assert.match(cli('result', id).stdout, /canceled/iu);
    assert.doesNotMatch(cli('result', id).stdout, /Approve & resume/u);
    const canceled = JSON.parse(cli('flow', 'status', id, '--json').stdout);
    assert.match(canceled.terminal_summary, /canceled/iu);
    assert.deepEqual(canceled.waiting_stages, []);
    assert.equal(readBoardJobDetail(repo, id).job.status, 'canceled');
    const finalBoard = listWorkspaceBoard(repo);
    assert.equal(finalBoard.jobs.find((job) => job.id === id).status, 'canceled');
  });
});

test('generic CLI and board cancellation settle paused workflows exactly once', async () => {
  await withTempWorkspace(async ({ repo, home }) => {
    const cli = (...args) => runBraidInHome(args, { cwd: repo, home });
    const def = parallelStages({ key: 'ship', requiresApproval: true, tasks: [oneTask()] });
    for (const entry of ['cli', 'board', 'trajectory']) {
      const id = 'flow-paused-' + entry;
      const workflow = reduceStagedWorkflow(def, buildInitialWorkflowState(def)).next;
      const job = saveFlowJob(repo, id, { workflow });
      fs.writeFileSync(job.result_file, 'Approve & resume');
      if (entry === 'cli') {
        assert.equal(cli('cancel', id).code, 0);
      } else {
        const trajectoryDir = entry === 'trajectory' ? workspaceStateDir(repo) : null;
        const result = await cancelBoardJob(repo, id, { trajectoryDir });
        assert.equal(result.status, 'canceled');
      }
      assert.equal(cli('wait', id, '--timeout', '3s').code, 4, entry);
      assert.equal(cli('cancel', id).code, 0);
      const saved = loadState(repo).jobs.find((j) => j.id === id);
      assert.equal(saved.workflow.execution_seq, 2);
      assert.equal(saved.workflow.phase, 'canceled');
      assert.deepEqual(saved.workflow.waiting_stages, []);
      assert.match(fs.readFileSync(job.result_file, 'utf8'), /canceled/u);
    }
  });
});

test('actionable workflows keep the host-visible parent while active', async () => {
  await withTempWorkspace(async ({ repo, home }) =>
    withCleanHostEnv(async () => {
      const id = 'flow-visible';
      saveFlowJob(repo, id, { caller_host: 'codex' });
      updateState((state) => {
        state.jobs.push({
          id: 'child',
          target: 'agy',
          status: 'done',
          flow_id: id,
          caller_host: 'codex',
        });
      }, repo);
      const dsh = await startSidecarServer({
        host: 'dsh',
        token: 'flow-sidecar-token',
        workspaceFallback: repo,
        env: { BRAID_HOME: home, BRAID_CONFIG_DIR: home },
      });
      try {
        for (const phase of ['running', 'attention', 'failed']) {
          updateState((state) => {
            const parent = state.jobs[0];
            parent.workflow.phase = phase;
            parent.status = phase === 'failed' ? 'error' : phase;
            parent.pid = phase === 'running' ? process.pid : null;
          }, repo);
          const board = listWorkspaceBoard(repo);
          assert.deepEqual(
            board.jobs.map((job) => job.id),
            [id]
          );
          assert.equal(board.jobs[0].flow_child_count, 1);
          const res = await fetch(`${dsh.url}/api/ctl`, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              'x-sidecar-token': 'flow-sidecar-token',
            },
            body: JSON.stringify({ action: 'list', workspace: repo }),
          });
          const dshBoard = await res.json();
          assert.equal(res.status, 200, JSON.stringify(dshBoard));
          assert.deepEqual(dshBoard.jobs, []);
        }
      } finally {
        await dsh.close();
      }
    })
  );
});

test('static parallel write isolation rejects shared writes and preserves legacy hashes', () => {
  const sharedWrite = [
    { key: 'a', dependsOn: [], tasks: [oneTask()] },
    { key: 'b', dependsOn: [], tasks: [oneTask()] },
  ];
  assert.throws(
    () => validateStagedWorkflowDefinition({ parallelStages: true, stages: sharedWrite }),
    (err) =>
      err?.code === 'invalid_stage:parallel_write_conflict' &&
      /readonly: true/u.test(err.why) &&
      /worktree/u.test(err.why)
  );

  const sharedWorktree = [
    { key: 'a', dependsOn: [], tasks: [oneTask('t', { worktree: 'shared-wt' })] },
    { key: 'b', dependsOn: [], tasks: [oneTask('t', { worktree: 'shared-wt' })] },
  ];
  assert.throws(
    () => validateStagedWorkflowDefinition({ parallelStages: true, stages: sharedWorktree }),
    (err) => err?.code === 'invalid_stage:parallel_worktree_conflict' && /shared-wt/u.test(err.why)
  );

  const readonly = parallelStages(
    { key: 'a', dependsOn: [], tasks: [oneTask('t', { readonly: true })] },
    { key: 'b', dependsOn: [], tasks: [oneTask('t', { readonly: true })] }
  );
  assert.equal(readonly.parallelStages, true);

  const independent = parallelStages(
    { key: 'a', dependsOn: [], tasks: [oneTask('t', { worktree: 'wt-a' })] },
    { key: 'b', dependsOn: [], tasks: [oneTask('t', { worktree: 'wt-b' })] }
  );
  assert.equal(independent.parallelStages, true);

  const autoWorktrees = parallelStages(
    { key: 'a', dependsOn: [], tasks: [oneTask('t', { worktree: 'auto' })] },
    { key: 'b', dependsOn: [], tasks: [oneTask('t', { worktree: 'auto' })] }
  );
  assert.equal(autoWorktrees.parallelStages, true);

  const legacyRaw = {
    stages: [
      { key: 's1', tasks: [{ key: 't', target: 'codex', prompt: 'one' }] },
      { key: 's2', tasks: [{ key: 't', target: 'codex', prompt: 'two' }] },
    ],
  };
  const legacy = validateStagedWorkflowDefinition(legacyRaw);
  assert.equal(legacy.definitionHash, LEGACY_HASH);
  assert.equal(Object.hasOwn(legacy, 'parallelStages'), false);
  assert.equal(Object.hasOwn(legacy, 'onBranchFail'), false);
  const explicitFalse = validateStagedWorkflowDefinition({
    ...legacyRaw,
    parallelStages: false,
  });
  assert.equal(explicitFalse.definitionHash, LEGACY_HASH);
  const explicitFailFast = validateStagedWorkflowDefinition({
    ...legacyRaw,
    onBranchFail: 'failFast',
  });
  assert.notEqual(explicitFailFast.definitionHash, LEGACY_HASH);
  const settleAll = validateStagedWorkflowDefinition({ ...legacyRaw, onBranchFail: 'settleAll' });
  assert.equal(settleAll.onBranchFail, 'settleAll');
  assert.notEqual(settleAll.definitionHash, explicitFailFast.definitionHash);
});

test('parallel diamond dispatches B and C together and starts D only after both finish', () => {
  const def = parallelStages(
    { key: 'a', dependsOn: [], tasks: [oneTask('t', { readonly: true })] },
    { key: 'b', dependsOn: ['a'], tasks: [oneTask('t', { readonly: true })] },
    { key: 'c', dependsOn: ['a'], tasks: [oneTask('t', { readonly: true })] },
    { key: 'd', dependsOn: ['b', 'c'], tasks: [oneTask('t', { readonly: true })] }
  );
  let r = reduceStagedWorkflow(def, buildInitialWorkflowState(def), {});
  assert.deepEqual(
    r.toDispatch.map((item) => item.slot),
    ['a/t']
  );
  r = reduceStagedWorkflow(def, r.next, { 'a/t': { status: 'done' } });
  assert.deepEqual(
    r.toDispatch.map((item) => item.slot),
    ['b/t', 'c/t'],
    'B and C must be dispatched in the same tick'
  );
  r = reduceStagedWorkflow(def, r.next, {
    'b/t': { status: 'running' },
    'c/t': { status: 'running' },
  });
  assert.deepEqual(r.toDispatch, []);
  r = reduceStagedWorkflow(def, r.next, {
    'b/t': { status: 'done' },
    'c/t': { status: 'running' },
  });
  assert.equal(r.next.stages.find((s) => s.key === 'b').phase, 'done');
  assert.equal(r.next.stages.find((s) => s.key === 'c').phase, 'running');
  assert.deepEqual(r.toDispatch, [], 'D must wait for both B and C');
  r = reduceStagedWorkflow(def, r.next, { 'c/t': { status: 'done' } });
  assert.deepEqual(
    r.toDispatch.map((item) => item.slot),
    ['d/t']
  );
  r = reduceStagedWorkflow(def, r.next, { 'd/t': { status: 'done' } });
  assert.equal(r.next.phase, 'done');
});

test('parallel stages share one pool quota across ready and running stages', () => {
  const def = validateStagedWorkflowDefinition({
    parallelStages: true,
    pools: { p: 1 },
    stages: [
      { key: 'a', dependsOn: [], tasks: [oneTask('t', { readonly: true, pool: 'p' })] },
      { key: 'b', dependsOn: ['a'], tasks: [oneTask('t', { readonly: true, pool: 'p' })] },
      { key: 'c', dependsOn: ['a'], tasks: [oneTask('t', { readonly: true, pool: 'p' })] },
    ],
  });
  let r = reduceStagedWorkflow(def, buildInitialWorkflowState(def), {});
  assert.deepEqual(
    r.toDispatch.map((item) => item.slot),
    ['a/t']
  );
  r = reduceStagedWorkflow(def, r.next, { 'a/t': { status: 'done' } });
  assert.deepEqual(
    r.toDispatch.map((item) => item.slot),
    ['b/t'],
    'pool limit 1 allows only the first ready stage'
  );
  r = reduceStagedWorkflow(def, r.next, { 'b/t': { status: 'running' } });
  assert.deepEqual(r.toDispatch, [], 'running branch holds the shared pool slot');
  r = reduceStagedWorkflow(def, r.next, { 'b/t': { status: 'done' } });
  assert.deepEqual(
    r.toDispatch.map((item) => item.slot),
    ['c/t']
  );
});

test('multi approval stages wait together and approve one stage atomically', async () => {
  const def = parallelStages(
    {
      key: 'b',
      dependsOn: [],
      requiresApproval: true,
      tasks: [oneTask('t', { readonly: true })],
    },
    {
      key: 'c',
      dependsOn: [],
      requiresApproval: true,
      tasks: [oneTask('t', { readonly: true })],
    }
  );
  const initial = reduceStagedWorkflow(def, buildInitialWorkflowState(def), {});
  assert.equal(initial.next.phase, 'waiting_approval');
  assert.deepEqual(initial.next.waiting_stages, ['b', 'c']);
  assert.equal(initial.next.waiting_stage, 'b');
  assert.deepEqual(initial.enteredApprovals, ['b', 'c']);
  assert.deepEqual(initial.toDispatch, []);

  await withTempWorkspace(async ({ repo }) => {
    saveFlowJob(repo, 'flow-multi', {
      workflow: initial.next,
    });
    const ambiguous = approveStagedWorkflow('flow-multi', null, { root: repo });
    assert.equal(ambiguous.ok, false);
    assert.match(ambiguous.error, /b/u);
    assert.match(ambiguous.error, /c/u);

    const approvedB = approveStagedWorkflow('flow-multi', 'b', { root: repo });
    assert.equal(approvedB.ok, true, approvedB.error);
    assert.equal(approvedB.stage_key, 'b');
    assert.equal(approvedB.already_approved, false);
    const afterB = loadState(repo).jobs.find((j) => j.id === 'flow-multi').workflow;
    assert.deepEqual(afterB.waiting_stages, ['c']);
    assert.equal(afterB.waiting_stage, 'c');
    assert.equal(afterB.stages.find((s) => s.key === 'b').phase, 'pending');
    assert.equal(afterB.stages.find((s) => s.key === 'c').phase, 'waiting_approval');

    const againB = approveStagedWorkflow('flow-multi', 'b', { root: repo });
    assert.equal(againB.ok, true);
    assert.equal(againB.already_approved, true);

    let r = reduceStagedWorkflow(def, afterB, {});
    assert.deepEqual(
      r.toDispatch.map((item) => item.slot),
      ['b/t'],
      'only the approved stage resumes'
    );
    assert.deepEqual(r.next.waiting_stages, ['c']);
    assert.equal(r.next.phase, 'running');
    r = reduceStagedWorkflow(def, r.next, { 'b/t': { status: 'done' } });
    assert.equal(r.next.phase, 'waiting_approval');
    assert.deepEqual(r.next.waiting_stages, ['c']);
    assert.equal(r.next.waiting_stage, 'c');
    assert.equal(r.next.stages.find((s) => s.key === 'b').phase, 'done');
    assert.equal(r.next.stages.find((s) => s.key === 'c').phase, 'waiting_approval');
  });
});

test('an approval gate does not block an unrelated ready parallel branch', () => {
  const def = parallelStages(
    {
      key: 'gate',
      dependsOn: [],
      requiresApproval: true,
      tasks: [oneTask('t', { readonly: true })],
    },
    { key: 'work', dependsOn: [], tasks: [oneTask('t', { readonly: true })] }
  );
  let r = reduceStagedWorkflow(def, buildInitialWorkflowState(def), {});
  assert.equal(r.next.stages.find((s) => s.key === 'gate').phase, 'waiting_approval');
  assert.deepEqual(r.next.waiting_stages, ['gate']);
  assert.deepEqual(
    r.toDispatch.map((item) => item.slot),
    ['work/t'],
    'the unrelated branch keeps running while the other stage waits for approval'
  );
  assert.equal(r.next.phase, 'running');
  r = reduceStagedWorkflow(def, r.next, { 'work/t': { status: 'running' } });
  assert.deepEqual(r.toDispatch, []);
  assert.equal(r.next.phase, 'running');
  r = reduceStagedWorkflow(def, r.next, { 'work/t': { status: 'done' } });
  assert.equal(r.next.stages.find((s) => s.key === 'work').phase, 'done');
  assert.equal(r.next.phase, 'waiting_approval');
  assert.deepEqual(r.next.waiting_stages, ['gate']);
});

test('topological onFail.goto skips only failed-branch descendants and spares siblings', () => {
  const def = parallelStages(
    { key: 'a', dependsOn: [], tasks: [oneTask('t', { readonly: true })] },
    {
      key: 'b',
      dependsOn: ['a'],
      onFail: { goto: 'f' },
      tasks: [oneTask('t', { readonly: true })],
    },
    { key: 'c', dependsOn: ['a'], tasks: [oneTask('t', { readonly: true })] },
    { key: 'd', dependsOn: ['b'], tasks: [oneTask('t', { readonly: true })] },
    { key: 'f', dependsOn: ['b'], tasks: [oneTask('t', { readonly: true })] }
  );
  let r = reduceStagedWorkflow(def, buildInitialWorkflowState(def), {});
  assert.deepEqual(
    r.toDispatch.map((item) => item.slot),
    ['a/t']
  );
  r = reduceStagedWorkflow(def, r.next, { 'a/t': { status: 'done' } });
  assert.deepEqual(
    r.toDispatch.map((item) => item.slot),
    ['b/t', 'c/t']
  );
  r = reduceStagedWorkflow(def, r.next, {
    'b/t': { status: 'failed', error: 'branch b broke' },
    'c/t': { status: 'running' },
  });
  const stage = (key) => r.next.stages.find((s) => s.key === key);
  assert.equal(stage('b').phase, 'failed');
  assert.equal(stage('b').fallback_routed, true);
  assert.equal(stage('d').phase, 'skipped');
  assert.equal(stage('d').skipped_reason, 'on_fail_goto:f');
  assert.equal(stage('c').phase, 'running', 'unrelated parallel sibling must not be skipped');
  assert.equal(stage('c').skipped_reason, undefined);
  assert.deepEqual(
    r.toDispatch.map((item) => item.slot),
    ['f/t'],
    'fallback target starts without touching sibling C'
  );
  assert.deepEqual(r.next.recovered_via_fallback, [
    { from: 'b', to: 'f', error: 'branch b broke' },
  ]);
});

test('failFast cancels running siblings while settleAll lets unrelated branches finish', () => {
  const failFastDef = parallelStages(
    { key: 'a', dependsOn: [], tasks: [oneTask('t', { readonly: true })] },
    { key: 'b', dependsOn: [], tasks: [oneTask('t', { readonly: true })] },
    { key: 'a2', dependsOn: ['a'], tasks: [oneTask('t', { readonly: true })] }
  );
  const ffSnap = buildInitialWorkflowState(failFastDef);
  Object.assign(ffSnap.tasks['a/t'], { phase: 'running', job_id: 'job-a' });
  Object.assign(ffSnap.tasks['b/t'], { phase: 'running', job_id: 'job-b' });
  let ff = reduceStagedWorkflow(failFastDef, ffSnap, {
    'a/t': { status: 'failed', error: 'boom', job_id: 'job-a' },
  });
  assert.deepEqual(ff.cancelJobIds, ['job-b']);
  assert.equal(ff.next.phase, 'canceling_siblings');
  assert.equal(ff.next.stages.find((s) => s.key === 'a2').phase, 'skipped');
  assert.deepEqual(ff.toDispatch, []);

  ff = reduceStagedWorkflow(failFastDef, ff.next, {
    'b/t': { status: 'canceled', job_id: 'job-b' },
  });
  assert.equal(ff.next.phase, 'failed');
  assert.equal(ff.next.phase === 'done', false);

  const settleDef = validateStagedWorkflowDefinition({
    parallelStages: true,
    onBranchFail: 'settleAll',
    stages: [
      { key: 'a', dependsOn: [], tasks: [oneTask('t', { readonly: true })] },
      { key: 'b', dependsOn: [], tasks: [oneTask('t', { readonly: true })] },
      { key: 'a2', dependsOn: ['a'], tasks: [oneTask('t', { readonly: true })] },
      {
        key: 'join',
        dependsOn: ['a2', 'b'],
        tasks: [oneTask('t', { readonly: true })],
      },
    ],
  });
  const saSnap = buildInitialWorkflowState(settleDef);
  Object.assign(saSnap.tasks['a/t'], { phase: 'running', job_id: 'job-a' });
  Object.assign(saSnap.tasks['b/t'], { phase: 'running', job_id: 'job-b' });
  let sa = reduceStagedWorkflow(settleDef, saSnap, {
    'a/t': { status: 'failed', error: 'boom', job_id: 'job-a' },
    'b/t': { status: 'running', job_id: 'job-b' },
  });
  assert.equal(sa.next.phase, 'running');
  assert.equal(sa.next.stages.find((s) => s.key === 'a2').phase, 'skipped');
  assert.equal(sa.next.stages.find((s) => s.key === 'a2').skipped_reason, 'upstream_failed:a');
  assert.equal(sa.next.stages.find((s) => s.key === 'join').phase, 'skipped');
  assert.equal(sa.next.stages.find((s) => s.key === 'join').skipped_reason, 'upstream_failed:a');
  assert.equal(sa.next.stages.find((s) => s.key === 'b').phase, 'running');
  assert.deepEqual(sa.cancelJobIds, undefined);

  sa = reduceStagedWorkflow(settleDef, sa.next, {
    'b/t': { status: 'done', job_id: 'job-b' },
  });
  assert.equal(sa.next.stages.find((s) => s.key === 'b').phase, 'done');
  assert.equal(sa.next.phase, 'failed', 'settleAll must never wash a failure into done');
});

test('parallel cancel cascades siblings and rerun recomputes subgraph', async () => {
  const def = parallelStages(
    { key: 'a', dependsOn: [], tasks: [oneTask('t', { readonly: true })] },
    { key: 'b', dependsOn: ['a'], tasks: [oneTask('t', { readonly: true })] },
    { key: 'c', dependsOn: ['a'], tasks: [oneTask('t', { readonly: true })] },
    { key: 'd', dependsOn: ['b', 'c'], tasks: [oneTask('t', { readonly: true })] }
  );
  assert.deepEqual(computeAffectedStages(def, 'b'), ['b', 'd']);
  await withTempWorkspace(async ({ repo }) => {
    const specFile = path.join(workspaceStateDir(repo), 'jobs', 'flow-par-spec.spec.json');
    fs.mkdirSync(path.dirname(specFile), { recursive: true });
    fs.writeFileSync(specFile, '{}');
    persistFrozenWorkflowSpec(specFile, def);
    const frozen = JSON.parse(fs.readFileSync(specFile, 'utf8')).workflow_definition;
    assert.equal(frozen.parallelStages, true);
    assert.equal(validateStagedWorkflowDefinition(frozen).definitionHash, def.definitionHash);

    const done = buildInitialWorkflowState(def);
    done.phase = 'done';
    for (const stage of done.stages) stage.phase = 'done';
    for (const [slot, task] of Object.entries(done.tasks)) {
      Object.assign(task, { phase: 'done', job_id: `job-${slot.replace('/', '-')}` });
    }
    saveFlowJob(repo, 'flow-par-rerun', { status: 'done', pid: null, workflow: done });
    const claim = claimStagedFlowRerun('flow-par-rerun', repo, { fromStageKey: 'b', def });
    assert.equal(claim.ok, true, claim.error);
    assert.deepEqual(claim.reset_stages, ['b', 'd']);
    assert.deepEqual(claim.preserved_stages, ['a', 'c']);
    const after = loadState(repo).jobs.find((j) => j.id === 'flow-par-rerun').workflow;
    assert.equal(after.tasks['a/t'].job_id, 'job-a-t');
    assert.equal(after.tasks['c/t'].job_id, 'job-c-t');
    assert.equal(after.tasks['b/t'].phase, 'pending');
    assert.equal(after.tasks['d/t'].phase, 'pending');
    assert.ok(after.execution_seq > 1);

    const running = buildInitialWorkflowState(def);
    Object.assign(running.tasks['a/t'], { phase: 'running', job_id: 'live-a' });
    saveFlowJob(repo, 'flow-par-live', { status: 'running', pid: process.pid, workflow: running });
    const rejected = claimStagedFlowRerun('flow-par-live', repo, { fromStageKey: 'a', def });
    assert.equal(rejected.ok, false);
    assert.equal(rejected.running, true);
  });

  await withTempWorkspace(async ({ repo, home }) => {
    const flowPath = path.join(repo, 'parallel-cancel.mjs');
    fs.writeFileSync(
      flowPath,
      'export const workflow = {\n' +
        '  parallelStages: true,\n' +
        '  stages: [\n' +
        "    { key: 'b1', dependsOn: [], tasks: [{ key: 'h1', target: 'codex', readonly: true, " +
        "prompt: 'hang branch one' }] },\n" +
        "    { key: 'b2', dependsOn: [], tasks: [{ key: 'h2', target: 'codex', readonly: true, " +
        "prompt: 'hang branch two' }] },\n" +
        '  ],\n' +
        '};\n'
    );
    const started = runBraidInHome(['flow', flowPath, '--json', '--prompt', 'parallel cancel'], {
      cwd: repo,
      home,
      env: { FAKE_CODEX_HANG: '1' },
    });
    assert.equal(started.code, 0, started.stderr);
    const flowId = JSON.parse(started.stdout).flow_id;
    let flow = null;
    let childIds = [];
    for (let i = 0; i < 300; i += 1) {
      const state = loadState(repo);
      flow = state.jobs.find((j) => j.id === flowId);
      childIds = ['b1/h1', 'b2/h2']
        .map((slot) => flow?.workflow?.tasks?.[slot]?.job_id)
        .filter(Boolean);
      const ready =
        childIds.length === 2 &&
        childIds.every((id) => {
          const child = state.jobs.find((j) => j.id === id);
          return child && child.status === 'running';
        });
      if (ready) break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.equal(childIds.length, 2, 'both parallel branches must be dispatched');
    const seqBefore = flow.workflow.execution_seq;
    const res = runBraidInHome(['flow', 'cancel', flowId, '--json'], { cwd: repo, home });
    assert.equal(res.code, 0, res.stderr);
    assert.equal(JSON.parse(res.stdout).was_running, true);
    const after = loadState(repo).jobs.find((j) => j.id === flowId);
    assert.equal(after.status, 'canceled');
    assert.equal(after.workflow.phase, 'canceled');
    assert.ok(after.workflow.execution_seq > seqBefore);
    for (const id of childIds) {
      const child = loadState(repo).jobs.find((j) => j.id === id);
      assert.notEqual(child.status, 'running', `child ${id} must be canceled`);
      assert.ok(['canceled', 'error'].includes(child.status), child.status);
    }
    assert.deepEqual(
      saveWorkflowCheckpoint(flowId, { ...after.workflow, phase: 'running' }, repo, {
        expectedSeq: seqBefore,
      }),
      { stale: true }
    );
  });
});

test('failFast supervisor cancels a hanging sibling and settles failed', async () => {
  await withTempWorkspace(async ({ repo, home }) => {
    const flowPath = path.join(repo, 'parallel-failfast.mjs');
    fs.writeFileSync(
      flowPath,
      'export const workflow = {\n' +
        '  parallelStages: true,\n' +
        '  stages: [\n' +
        "    { key: 'boom', dependsOn: [], tasks: [{ key: 'f', target: 'codex', " +
        "readonly: true, prompt: 'TRIGGER_STEP_FAIL boom' }] },\n" +
        "    { key: 'hang', dependsOn: [], tasks: [{ key: 'h', target: 'codex', " +
        "readonly: true, prompt: 'TRIGGER_HANG_STEP hang' }] },\n" +
        '  ],\n' +
        '};\n'
    );
    const started = runBraidInHome(['flow', flowPath, '--json', '--prompt', 'failfast'], {
      cwd: repo,
      home,
      env: { CODEX_BIN: FAKE_FLOW_CLI },
    });
    assert.equal(started.code, 0, started.stderr);
    const flowId = JSON.parse(started.stdout).flow_id;
    let flow = null;
    let settled = false;
    for (let i = 0; i < 300; i += 1) {
      const state = loadState(repo);
      flow = state.jobs.find((j) => j.id === flowId);
      if (
        flow &&
        flow.status !== 'running' &&
        flow.workflow &&
        flow.workflow.phase !== 'running' &&
        flow.workflow.phase !== 'canceling_siblings'
      ) {
        settled = true;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.ok(settled, 'failFast flow must settle');
    assert.equal(flow.workflow.phase, 'failed');
    assert.notEqual(flow.status, 'done');
    const hangChildId = flow.workflow.tasks['hang/h']?.job_id;
    assert.ok(hangChildId, 'the hanging sibling must have been dispatched');
    const hangChild = loadState(repo).jobs.find((j) => j.id === hangChildId);
    assert.notEqual(hangChild?.status, 'running', 'the hanging sibling must be canceled');
  });
});

test('parallel trace, summary and status render branches, isolation and approvals', async () => {
  const def = parallelStages(
    { key: 'a', dependsOn: [], tasks: [oneTask('t', { readonly: true })] },
    {
      key: 'b',
      dependsOn: ['a'],
      requiresApproval: true,
      tasks: [oneTask('t', { worktree: 'wt-b' })],
    },
    {
      key: 'c',
      dependsOn: ['a'],
      requiresApproval: true,
      tasks: [oneTask('t', { worktree: 'wt-c' })],
    }
  );
  const wf = buildInitialWorkflowState(def);
  wf.phase = 'waiting_approval';
  wf.waiting_stages = ['b', 'c'];
  wf.waiting_stage = 'b';
  wf.stages[0].phase = 'done';
  wf.stages[1].phase = 'waiting_approval';
  wf.stages[2].phase = 'waiting_approval';
  const graph = buildStagedGraphSnapshot(def, wf);
  assert.equal(graph.parallelStages, true);
  const mermaid = renderDagMermaid(graph);
  assert.match(mermaid, /flowchart TD/u);
  assert.match(mermaid, /parallelStages/u);
  assert.match(mermaid, /readonly/u);
  assert.match(mermaid, /worktree:wt-b/u);
  assert.match(mermaid, /approval pending/u);
  assert.match(mermaid, /waiting approval: b, c/u);
  const text = renderDagText(graph);
  assert.match(text, /parallel/u);
  assert.match(text, /readonly/u);
  assert.match(text, /wt-b/u);
  assert.match(text, /Waiting approval: b, c/u);
  const md = renderTraceMarkdown({ flowName: 'parallel-demo', graph });
  assert.match(md, /flowchart TD/u);

  const doneWf = { ...wf, phase: 'done' };
  doneWf.stages = wf.stages.map((s) => ({ ...s, phase: 'done' }));
  const summary = buildStagedSummaryMarkdown(def, doneWf, {
    b: { t: 'BRANCH_B_OUTPUT' },
    c: { t: 'BRANCH_C_OUTPUT' },
  });
  assert.match(summary, /## Parallel Branch Outputs/u);
  assert.match(summary, /not auto-merged/u);
  assert.match(summary, /BRANCH_B_OUTPUT/u);
  assert.match(summary, /BRANCH_C_OUTPUT/u);
});

test('Inspector trace flow panel renders approvals, cancel and rerun controls', async () => {
  await withFakeBoardEnv(async ({ BraidBoard, container }) => {
    const calls = [];
    const makeJob = (phase, stages) => ({
      id: 'flow-ui',
      trajectory_id: 'traj-ui',
      execution_id: 'exec-2',
      recovery: { revision: 'r2', reasons: phase === 'done' ? [] : ['approval'] },
      target: 'flow',
      status: phase === 'done' ? 'done' : 'attention',
      ...(phase === 'done' ? {} : { reason: 'waiting_approval' }),
      workflow_phase: phase,
      prompt_preview: 'Parallel flow',
      started_at: '2026-12-06T00:00:00Z',
      workflow: {
        phase,
        execution_seq: 2,
        waiting_stages: phase === 'done' ? [] : ['b', 'c'],
        waiting_stage: phase === 'done' ? null : 'b',
        stages,
        tasks: {},
      },
    });
    const adapterFor = (job) => ({
      host: 'agy',
      getInitialState: () => ({ workspaceLabel: '/ws', sessionId: 's1' }),
      fetchBoard: async () => ({ workspace: '/ws', jobs: [job] }),
      fetchDetail: async () => ({
        ok: true,
        recovery: { actions: {}, approval_revision: 'approval-2', blocked_stages: [] },
        workflow_approval_evidence: {
          approvals: job.workflow.stages.map((waiting_stage) => ({
            waiting_stage,
            dependencies: [],
          })),
        },
        job_id: job.id,
        job,
        prompt: '',
        result_text: '',
        timeline: { items: [] },
        progress: { activities: [], touched_files: [] },
      }),
      approveFlow: async (payload) => {
        calls.push(['approve', payload]);
        return { ok: true };
      },
      cancelFlow: async (payload) => {
        calls.push(['cancel', payload]);
        return { ok: true };
      },
      rerunFlow: async (payload) => {
        calls.push(['rerun', payload]);
        return { ok: true };
      },
    });

    const waitingStages = [
      {
        key: 'b',
        title: 'B',
        phase: 'waiting_approval',
        requires_approval: true,
        depends_on: [],
        readonly: true,
        worktrees: [],
      },
      {
        key: 'c',
        title: 'C',
        phase: 'waiting_approval',
        requires_approval: true,
        depends_on: [],
        readonly: true,
        worktrees: ['wt-c'],
      },
    ];
    const waiting = BraidBoard.mountWorkbench(
      container,
      adapterFor(makeJob('waiting_approval', waitingStages))
    );
    await flushMicrotasks();
    container.querySelector('[data-ins-tab="trace"]').click();
    await flushMicrotasks();
    const panel = container.querySelector('[data-flow-panel="true"]');
    assert.ok(panel, 'staged flow panel must render in the trace tab');
    assert.equal(panel.getAttribute('data-flow-phase'), 'waiting_approval');
    assert.ok(panel.querySelector('[data-action="flow-cancel"]'));
    const approveButtons = panel.querySelectorAll('[data-action="flow-approve"]');
    assert.equal(approveButtons.length, 2);
    approveButtons[0].click();
    await flushMicrotasks();
    assert.equal(calls[0][0], 'approve');
    assert.equal(calls[0][1].stageKey, 'b');
    panel.querySelector('[data-action="flow-cancel"]').click();
    await flushMicrotasks();
    assert.equal(calls[1][0], 'cancel');
    waiting.destroy();

    const doneJob = makeJob(
      'done',
      waitingStages.map((s) => ({ ...s, phase: 'done' }))
    );
    const done = BraidBoard.mountWorkbench(container, adapterFor(doneJob));
    await flushMicrotasks();
    container.querySelector('[data-ins-tab="trace"]').click();
    await flushMicrotasks();
    const rerunButtons = container.querySelectorAll('[data-action="flow-rerun"]');
    assert.equal(rerunButtons.length, 2);
    rerunButtons[0].click();
    await flushMicrotasks();
    assert.equal(calls[2][0], 'rerun');
    assert.equal(calls[2][1].fromStage, 'b');
    done.destroy();
  });
});

test('flow control actions enforce repo-family isolation and stage approval', async () => {
  await withTempWorkspace(async ({ repo }) =>
    withCleanHostEnv(async () => {
      const def = parallelStages(
        {
          key: 'b',
          dependsOn: [],
          requiresApproval: true,
          tasks: [oneTask('t', { readonly: true })],
        },
        {
          key: 'c',
          dependsOn: [],
          requiresApproval: true,
          tasks: [oneTask('t', { readonly: true })],
        }
      );
      const wf = buildInitialWorkflowState(def);
      wf.phase = 'waiting_approval';
      wf.waiting_stages = ['b', 'c'];
      wf.waiting_stage = 'b';
      for (const s of wf.stages) s.phase = 'waiting_approval';
      saveFlowJob(repo, 'flow-ctl', { workflow: wf, def });
      saveFlowJob(repo, 'flow-ctl-cancel', { workflow: wf, def });

      const snapshot = (flowId) => {
        const detail = readBoardJobDetail(repo, flowId);
        return { flowId, ...recoveryTarget(detail.job, detail.recovery) };
      };
      const missing = await executeControlAction({
        action: 'flow:approve',
        workspace: repo,
        payload: { ...snapshot('flow-ctl') },
      });
      assert.equal(missing.status, 400);
      assert.equal(missing.body.ok, false);
      assert.match(missing.body.error, /b/u);
      assert.match(missing.body.error, /c/u);

      const otherRepo = path.join(path.dirname(repo), 'other-repo-flow');
      fs.mkdirSync(otherRepo, { recursive: true });
      try {
        const override = await executeControlAction({
          action: 'flow:cancel',
          workspace: repo,
          payload: { ...snapshot('flow-ctl-cancel'), workspace: otherRepo, repoRoot: otherRepo },
        });
        assert.equal(override.status, 400);
        assert.equal(override.body.ok, false);
        assert.match(override.body.error, /repo family/u);
        const untouched = loadState(repo).jobs.find((j) => j.id === 'flow-ctl-cancel');
        assert.equal(untouched.workflow.phase, 'waiting_approval');
      } finally {
        fs.rmSync(otherRepo, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      }

      const canceled = await executeControlAction({
        action: 'flow:cancel',
        workspace: repo,
        payload: { ...snapshot('flow-ctl-cancel') },
      });
      assert.equal(canceled.status, 200, JSON.stringify(canceled.body));
      assert.equal(canceled.body.ok, true);
      const afterCancel = loadState(repo).jobs.find((j) => j.id === 'flow-ctl-cancel');
      assert.equal(afterCancel.workflow.phase, 'canceled');
      assert.deepEqual(afterCancel.workflow.waiting_stages, []);

      // Mark the job live so resume reports already_running without spawning a detached worker.
      const identity = localWorkerIdentity(process.pid);
      updateState((state) => {
        const job = state.jobs.find((j) => j.id === 'flow-ctl');
        job.status = 'running';
        job.pid = process.pid;
        job.worker_identity = identity;
        job.reason = null;
      }, repo);
      const before = loadState(repo);
      const stale = await executeControlAction({
        action: 'flow:approve',
        workspace: repo,
        payload: { ...snapshot('flow-ctl'), stageKey: 'b', approvalRevision: 'old' },
      });
      assert.equal(stale.body.reason, 'approval_changed');
      assert.deepEqual(loadState(repo), before);
      const approved = await executeControlAction({
        action: 'flow:approve',
        workspace: repo,
        payload: { ...snapshot('flow-ctl'), stageKey: 'b' },
      });
      assert.equal(approved.status, 200, JSON.stringify(approved.body));
      assert.equal(approved.body.ok, true);
      assert.equal(approved.body.stage_key, 'b');
      const afterApprove = loadState(repo).jobs.find((j) => j.id === 'flow-ctl').workflow;
      assert.deepEqual(afterApprove.waiting_stages, ['c']);
      assert.equal(afterApprove.waiting_stage, 'c');
      assert.ok(afterApprove.stages.find((s) => s.key === 'b').approved_at);

      const rerunMissing = await executeControlAction({
        action: 'flow:rerun',
        workspace: repo,
        payload: { ...snapshot('flow-ctl') },
      });
      assert.equal(rerunMissing.status, 400);
      assert.match(rerunMissing.body.error, /fromStage/u);
    })
  );
});

test('braid_flow stays within schema budget and status answers through MCP and CLI', async () => {
  await withTempWorkspace(async ({ repo, home }) =>
    withCleanHostEnv(async () => {
      const env = { ...process.env, BRAID_HOME: home, BRAID_CONFIG_DIR: home };
      const tools = rpcSync('tools/list', {}, { env }).tools;
      const apps = appTools();
      const toolsBytes = Buffer.byteLength(JSON.stringify(tools));
      const appBytes = Buffer.byteLength(JSON.stringify(apps));
      assert.equal(tools.length, 14);
      assert.equal(apps.length, 17);
      assert.ok(toolsBytes <= BUDGET_BYTES, `TOOLS ${toolsBytes} B <= ${BUDGET_BYTES} B`);
      assert.ok(appBytes <= BUDGET_BYTES, `appTools ${appBytes} B <= ${BUDGET_BYTES} B`);
      const flowTool = tools.find((tool) => tool.name === 'braid_flow');
      assert.ok(flowTool);
      assert.deepEqual(flowTool.inputSchema.required, ['cwd', 'action', 'id']);
      assert.deepEqual(flowTool.inputSchema.properties.action.enum, [
        'status',
        'approve',
        'cancel',
        'rerun',
      ]);

      const def = parallelStages(
        {
          key: 'b',
          dependsOn: [],
          requiresApproval: true,
          tasks: [oneTask('t', { readonly: true })],
        },
        {
          key: 'c',
          dependsOn: [],
          requiresApproval: true,
          tasks: [oneTask('t', { readonly: true })],
        }
      );
      const wf = buildInitialWorkflowState(def);
      wf.phase = 'waiting_approval';
      wf.waiting_stages = ['b', 'c'];
      wf.waiting_stage = 'b';
      for (const s of wf.stages) s.phase = 'waiting_approval';
      const dir = path.join(workspaceStateDir(repo), 'jobs');
      fs.mkdirSync(dir, { recursive: true });
      const resultFile = path.join(dir, 'flow-mcp.result.md');
      fs.writeFileSync(resultFile, 'Paused awaiting approval');
      saveFlowJob(repo, 'flow-mcp', { workflow: wf, result_file: resultFile });

      const res = await callTool(BRAID_BIN, 'braid_flow', {
        cwd: repo,
        action: 'status',
        id: 'flow-mcp',
      });
      assert.equal(res.isError, false, textOf(res));
      const status = JSON.parse(textOf(res));
      assert.equal(status.ok, true);
      assert.equal(status.flow_id, 'flow-mcp');
      assert.equal(status.phase, 'waiting_approval');
      assert.deepEqual(status.waiting_stages, ['b', 'c']);
      assert.equal(status.waiting_stage, 'b');
      assert.equal(status.stages.length, 2);
      assert.match(status.terminal_summary || '', /Paused awaiting approval/u);
      const cli = runBraidInHome(['flow', 'status', 'flow-mcp', '--json'], { cwd: repo, home });
      assert.equal(cli.code, 0, cli.stderr);
      assert.deepEqual(JSON.parse(cli.stdout).waiting_stages, ['b', 'c']);

      const rerun = await callTool(BRAID_BIN, 'braid_flow', {
        cwd: repo,
        action: 'rerun',
        id: 'flow-mcp',
      });
      assert.equal(rerun.isError, true);
      assert.match(textOf(rerun), /stage/u);
    })
  );
});

test('sidecar flow actions block cross-repo overrides and trim worktree', async () => {
  const def = validateStagedWorkflowDefinition({
    parallelStages: true,
    stages: [
      { key: 'a', dependsOn: [], tasks: [oneTask('t', { worktree: '  wt-a  ' })] },
      { key: 'b', dependsOn: [], tasks: [oneTask('t', { worktree: 'wt-b' })] },
    ],
  });
  assert.equal(def.stages[0].tasks[0].worktree, 'wt-a');

  await withTempWorkspace(async ({ repo: repoA }) => {
    const repoB = path.join(path.dirname(repoA), 'other-flow-repo-b');
    fs.mkdirSync(repoB, { recursive: true });
    try {
      const wfB = buildInitialWorkflowState(
        parallelStages(
          {
            key: 'b',
            dependsOn: [],
            requiresApproval: true,
            tasks: [oneTask('t', { readonly: true })],
          },
          { key: 'c', dependsOn: [], tasks: [oneTask('t', { readonly: true })] }
        )
      );
      wfB.phase = 'waiting_approval';
      wfB.waiting_stages = ['b'];
      wfB.waiting_stage = 'b';
      wfB.stages[0].phase = 'waiting_approval';
      saveFlowJob(repoB, 'flow-b-only', { workflow: wfB });
      const trajB = path.basename(workspaceStateDir(repoB));

      // A trajectoryId from another repo family must not be honored when the workspace is
      // bound to repoA (the control-action plane enforces the same guard as /api/ctl).
      const forgedTraj = await executeControlAction({
        action: 'flow:cancel',
        workspace: repoA,
        payload: { flowId: 'flow-b-only', trajectoryId: trajB },
      });
      assert.equal(forgedTraj.status, 400);
      assert.match(forgedTraj.body.error || '', /repo family/u);

      const untouchedB = loadState(repoB).jobs.find((j) => j.id === 'flow-b-only');
      assert.equal(untouchedB.workflow.phase, 'waiting_approval');
    } finally {
      fs.rmSync(repoB, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });
});

test('parallel DAG hardens worktree collisions, rerun, failFast, and thread scope', async () => {
  // Neon B5: case-insensitive and sanitized explicit worktree name collisions must be rejected.
  assert.throws(
    () =>
      validateStagedWorkflowDefinition({
        parallelStages: true,
        stages: [
          { key: 'a', dependsOn: [], tasks: [oneTask('t', { worktree: 'wt-1' })] },
          { key: 'b', dependsOn: [], tasks: [oneTask('t', { worktree: 'WT-1' })] },
        ],
      }),
    { code: 'invalid_stage:parallel_worktree_conflict' }
  );
  assert.throws(
    () =>
      validateStagedWorkflowDefinition({
        parallelStages: true,
        stages: [
          { key: 'a', dependsOn: [], tasks: [oneTask('t', { worktree: 'wt/1' })] },
          { key: 'b', dependsOn: [], tasks: [oneTask('t', { worktree: 'wt-1' })] },
        ],
      }),
    { code: 'invalid_stage:parallel_worktree_conflict' }
  );

  // Neon SF6: failFast + gateBlocked cancels siblings first, then settles to attention.
  const gateDef = validateStagedWorkflowDefinition({
    parallelStages: true,
    onBranchFail: 'failFast',
    stages: [
      { key: 'a', dependsOn: [], tasks: [oneTask('t', { readonly: true, verify: 'npm test' })] },
      {
        key: 'b',
        dependsOn: ['a'],
        verifyGate: 'required',
        tasks: [oneTask('t', { readonly: true })],
      },
      { key: 'c', dependsOn: [], tasks: [oneTask('t', { readonly: true })] },
    ],
  });
  const wfGate = buildInitialWorkflowState(gateDef);
  wfGate.stages[0].phase = 'done';
  wfGate.tasks['a/t'].phase = 'done';
  wfGate.tasks['a/t'].job_id = 'job-a';
  wfGate.stages[2].phase = 'running';
  wfGate.tasks['c/t'].phase = 'running';
  wfGate.tasks['c/t'].job_id = 'job-c';
  const tick1 = reduceStagedWorkflow(
    gateDef,
    wfGate,
    { 'c/t': { status: 'running' } },
    { verificationExpired: true }
  );
  assert.equal(tick1.next.phase, 'canceling_siblings');
  assert.deepEqual(tick1.cancelJobIds, ['job-c']);
  assert.equal(tick1.gateBlocked, undefined);
  const tick2 = reduceStagedWorkflow(
    gateDef,
    tick1.next,
    { 'c/t': { status: 'canceled' } },
    { verificationExpired: true }
  );
  assert.equal(tick2.next.phase, 'attention');
  assert.equal(tick2.gateBlocked?.gate_stage, 'b');

  // Neon SF5 & B2c: waiting_approval blocks rerun; Codex thread blocks cross-thread cancel.
  await withTempWorkspace(async ({ repo }) => {
    const def = parallelStages(
      {
        key: 'a',
        dependsOn: [],
        requiresApproval: true,
        tasks: [oneTask('t', { readonly: true })],
      },
      { key: 'b', dependsOn: ['a'], tasks: [oneTask('t', { readonly: true })] }
    );
    const wf = buildInitialWorkflowState(def);
    wf.phase = 'waiting_approval';
    wf.waiting_stages = ['a'];
    wf.waiting_stage = 'a';
    wf.stages[0].phase = 'waiting_approval';
    saveFlowJob(repo, 'flow-scope', { workflow: wf, caller_session_id: 'owner-thread' });

    const rerunBlocked = claimStagedFlowRerun('flow-scope', repo, { fromStageKey: 'b', def });
    assert.equal(rerunBlocked.ok, false);
    assert.match(rerunBlocked.error || '', /waiting_approval/u);

    await assert.rejects(
      () =>
        boardAction(
          {
            surface: 'thread',
            action: 'flow:cancel',
            payload: { sessionId: 'attacker-thread', workspace: repo, flowId: 'flow-scope' },
          },
          'attacker-thread'
        ),
      /unavailable in this view/iu
    );
    const stillWaiting = loadState(repo).jobs.find((j) => j.id === 'flow-scope');
    assert.equal(stillWaiting.workflow.phase, 'waiting_approval');
  });
});

test('parallel DAG supervisor preserves mid-run stage approval without lost update', async () => {
  await withTempWorkspace(async ({ repo, home }) => {
    const releaseFile = path.join(home, 'release-stage-a.flag');
    const fakeCli = path.join(home, 'fake-midrun-codex.mjs');
    fs.writeFileSync(
      fakeCli,
      [
        "import fs from 'node:fs';",
        "if (process.argv.includes('--version')) {",
        "  process.stdout.write('codex-cli fake\\n');",
        '  process.exit(0);',
        '}',
        "const prompt = fs.readFileSync(0, 'utf8');",
        `const flag = ${JSON.stringify(releaseFile)};`,
        "const ev = { type: 'thread.started', thread_id: 'th-1' };",
        "process.stdout.write(JSON.stringify(ev) + '\\n');",
        "if (prompt.includes('WAIT_RELEASE_A')) {",
        '  while (!fs.existsSync(flag)) {',
        '    await new Promise((r) => setTimeout(r, 30));',
        '  }',
        '}',
        "const item = { type: 'agent_message', text: 'Status: DONE' };",
        "process.stdout.write(JSON.stringify({ type: 'item.completed', item }) + '\\n');",
      ].join('\n')
    );
    const flowPath = path.join(repo, 'parallel-midrun-approve.mjs');
    fs.writeFileSync(
      flowPath,
      'export const workflow = {\n' +
        '  parallelStages: true,\n' +
        '  stages: [\n' +
        "    { key: 'a', dependsOn: [], tasks: [{ key: 't', target: 'codex', readonly: true, " +
        "prompt: 'WAIT_RELEASE_A' }] },\n" +
        "    { key: 'b', dependsOn: [], requiresApproval: true, tasks: [{ key: 't', " +
        "target: 'codex', readonly: true, prompt: 'STAGE_B_OK' }] },\n" +
        '  ],\n' +
        '};\n'
    );
    const started = runBraidInHome(['flow', flowPath, '--json', '--prompt', 'midrun'], {
      cwd: repo,
      home,
      env: { CODEX_BIN: fakeCli },
    });
    assert.equal(started.code, 0, started.stderr);
    const flowId = JSON.parse(started.stdout).flow_id;

    let readyToApprove = false;
    for (let i = 0; i < 200; i += 1) {
      const flow = loadState(repo).jobs.find((j) => j.id === flowId);
      const stA = flow?.workflow?.stages?.find((s) => s.key === 'a');
      const stB = flow?.workflow?.stages?.find((s) => s.key === 'b');
      if (stA?.phase === 'running' && stB?.phase === 'waiting_approval') {
        readyToApprove = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.ok(readyToApprove, 'stage a must be running while stage b waits for approval');

    const approved = runBraidInHome(['flow', 'approve', flowId, 'b', '--json'], {
      cwd: repo,
      home,
      env: { CODEX_BIN: fakeCli },
    });
    assert.equal(approved.code, 0, approved.stderr);
    const approveBody = JSON.parse(approved.stdout);
    assert.equal(approveBody.approved_stage, 'b');

    fs.writeFileSync(releaseFile, 'go\n');

    let settled = null;
    for (let i = 0; i < 240; i += 1) {
      const flow = loadState(repo).jobs.find((j) => j.id === flowId);
      if (flow && flow.status !== 'running' && flow.workflow?.phase === 'done') {
        settled = flow;
        break;
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.ok(settled, 'parallel flow must complete after mid-run approval without losing b');
    assert.equal(settled.status, 'done');
    const finalB = settled.workflow.stages.find((s) => s.key === 'b');
    assert.equal(finalB.phase, 'done');
    assert.ok(finalB.approved_at);
  });
});
