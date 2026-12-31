import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { ROOT_DIR, BIN, FAKE_FLOW_CLI, rmFlowDir } from '../../tests/helpers/flow.mjs';
import { buildJobArtifactPaths } from '../../src/worker-shared.mjs';
import { workspaceStateDir, updateState, loadState } from '../../src/job-store.mjs';
import { launchDetachedJob } from '../../src/job-worker.mjs';
import { workerIdentity } from '../../src/process-tree.mjs';
import { captureWorkspaceFingerprint } from '../../src/verify-runner.mjs';
import { awaitDetachedJob } from '../../src/flow/runtime.mjs';
import { buildWorkflowApprovalEvidence } from '../../src/flow/approval-evidence.mjs';
import { buildFlowStatusSnapshot } from '../../src/flow/status.mjs';
import { createFlowTrace, buildStagedGraphSnapshot } from '../../src/flow/trace.mjs';
import { runStagedWorkflow } from '../../src/flow/staged-runner.mjs';
import {
  validateStagedWorkflowDefinition as validate,
  reduceStagedWorkflow as reduce,
  computeAffectedStages,
  evaluateTaskRetryDecision,
  readTrustedContextPercent,
} from '../../src/flow/staged.mjs';
import {
  attachStagedFlowResumePid,
  buildInitialWorkflowState as initial,
  claimStagedFlowResume,
  claimStagedTaskIntent,
  ensureWorkflowCheckpoint,
} from '../../src/flow/checkpoint.mjs';

const tmp = path.join(ROOT_DIR, 'rust', 'target', 'tmp');
fs.mkdirSync(tmp, { recursive: true });
const home = fs.mkdtempSync(path.join(tmp, 'p601-'));
const env = process.env;
process.env = {
  ...env,
  BRAID_HOME: home,
  BRAID_CONFIG_DIR: home,
  BRAID_BIN: BIN,
  BRAID_CONFIG: '',
  BRAID_FLOW_ID: '',
  BRAID_PARENT_JOB_ID: '',
  BRAID_NO_UPDATE_CHECK: '1',
  AGY_BIN: FAKE_FLOW_CLI,
  CODEX_BIN: FAKE_FLOW_CLI,
  GIT_CEILING_DIRECTORIES: home,
};
const read = (p) => JSON.parse(fs.readFileSync(p, 'utf8'));
const write = (p, v) => fs.writeFileSync(p, JSON.stringify(v));
const at = '2026-12-30T00:00:00.000Z';
let executable;
let cases = 0;
function build() {
  const args = [
    'test',
    '--manifest-path',
    'rust/Cargo.toml',
    '--locked',
    '-p',
    'braid-core',
    '--test',
    'flow',
    '--no-run',
    '--message-format=json',
  ];
  const output = execFileSync('cargo', args, { cwd: ROOT_DIR, encoding: 'utf8' });
  executable = output
    .trim()
    .split('\n')
    .map(JSON.parse)
    .find((x) => x.executable)?.executable;
  assert.ok(executable);
}
const args = ['--exact', 'parity', '--nocapture'];
function prepare(q) {
  const file = path.join(home, `request-${++cases}.json`);
  write(file, q);
  return { env: { ...process.env, BRAID_P601_CASE: file }, windowsHide: true, timeout: 30000 };
}
function ask(q) {
  const opts = prepare(q);
  execFileSync(executable, args, opts);
  return read(`${opts.env.BRAID_P601_CASE}.out`);
}
function rust(q) {
  const { data, error } = ask(q);
  assert.ifError(error);
  return data;
}
async function race(q) {
  const results = await Promise.all(
    Array.from({ length: 6 }, async () => {
      const opts = prepare(q);
      await promisify(execFile)(executable, args, opts);
      return read(`${opts.env.BRAID_P601_CASE}.out`);
    })
  );
  assert.equal(results.filter((r) => r.data?.claimed).length, 1);
  assert.equal(results.filter((r) => r.error === 'stale_evidence').length, 5);
  return results.find((r) => r.data).data;
}

const task = (extra = {}) => ({
  key: 't',
  target: 'codex',
  readonly: true,
  prompt: 'test',
  ...extra,
});
const stage = (key, dependsOn, more = {}) => ({ key, dependsOn, tasks: [task()], ...more });
const old = { stages: [stage('a')] };
const diamond = {
  parallelStages: true,
  pools: { codex: 2, agy: 1 },
  stages: [
    stage('root', []),
    stage('left', ['root']),
    stage('right', ['root']),
    stage('skip', ['root'], {
      when: { stage: 'root', task: 't', status: 'done', match: 'absent' },
    }),
    stage('extra', ['root']),
    stage('join', ['left', 'right', 'skip'], {
      tasks: [task({ inputs: [{ stageKey: 'root', taskKey: 't' }] })],
    }),
  ],
};
function definition(raw) {
  const js = validate(raw);
  const { definitionHash, ...ordered } = js;
  const result = rust({ op: 'definition', source: JSON.stringify(raw) });
  assert.equal(result.canonical, JSON.stringify(ordered));
  assert.equal(result.value.definitionHash, definitionHash);
  assert.deepEqual(result.value, js);
  assert.deepEqual(result.initial, initial(js));
  assert.deepEqual(result.graph, buildStagedGraphSnapshot(js));
  return js;
}
function reject(raw) {
  assert.throws(() => validate(raw));
  assert.ok(ask({ op: 'definition', source: JSON.stringify(raw) }).error);
}
function dag() {
  const legacy = definition(old);
  assert.ok(!Object.hasOwn(legacy.stages[0].tasks[0], 'retry'));
  const def = definition(diamond);
  const source = JSON.stringify(diamond);
  const run = (snapshot, obs, options = {}) => {
    const js = reduce(def, snapshot, obs, options);
    const rs = rust({ op: 'reduce', source, snapshot, obs, options });
    assert.deepEqual(rs.toDispatch, js.toDispatch);
    assert.equal(rs.next.phase, js.next.phase);
    assert.deepEqual(
      rs.next.stages.map((s) => s.phase),
      js.next.stages.map((s) => s.phase)
    );
    return rs;
  };
  const start = run(initial(def), {});
  assert.deepEqual(
    start.toDispatch.map((t) => t.slot),
    ['root/t']
  );
  const claim = (wf, name) =>
    Object.assign(wf.tasks[`${name}/t`], { phase: 'claimed', job_id: name });
  const done = (name) => ({ [`${name}/t`]: { job_id: name, status: 'done' } });
  claim(start.next, 'root');
  const batch = run(start.next, done('root'), { stageOutputs: { root: { t: 'present' } } });
  assert.deepEqual(
    batch.toDispatch.map((t) => t.slot),
    ['left/t', 'right/t']
  );
  assert.equal(batch.next.tasks['skip/t'].phase, 'skipped');
  for (const name of ['left', 'right']) claim(batch.next, name);
  assert.deepEqual(run(batch.next, {}).toDispatch, []);
  const late = run(batch.next, done('right'));
  assert.deepEqual(
    late.toDispatch.map((t) => t.slot),
    ['extra/t']
  );
  claim(late.next, 'extra');
  assert.deepEqual(
    run(late.next, done('left')).toDispatch.map((t) => t.slot),
    ['join/t']
  );
  for (const onBranchFail of ['failFast', 'settleAll']) {
    const raw = { ...diamond, onBranchFail };
    const obs = { 'left/t': { job_id: 'left', status: 'error', error: 'broken' } };
    const js = reduce(definition(raw), batch.next, obs);
    const snapshot = { ...batch.next, definition_hash: validate(raw).definitionHash };
    const rs = rust({ op: 'reduce', source: JSON.stringify(raw), snapshot, obs });
    assert.deepEqual(rs.cancelJobIds, js.cancelJobIds ?? []);
    assert.deepEqual(rs.toDispatch, js.toDispatch);
    assert.equal(rs.next.phase, js.next.phase);
  }
  reject({ stages: [stage('a', ['b']), stage('b')] });
  reject({
    stages: [stage('a'), stage('b', [], { tasks: [task({ inputs: [{ stageKey: 'a' }] })] })],
  });
  reject({
    stages: [stage('a'), stage('b', [], { when: { stage: 'a', task: 'bad', status: 'done' } })],
  });
  for (const worktree of [null, 'shared']) {
    const tasks = [task({ readonly: false, worktree })];
    reject({
      parallelStages: true,
      stages: [stage('a', [], { tasks }), stage('b', [], { tasks })],
    });
  }
  const schema = {
    type: 'object',
    required: ['z'],
    properties: { z: { type: 'number' }, a: { type: 'string' } },
  };
  const retrying = (maxRounds, timeout) => ({
    stages: [
      stage('a', [], {
        tasks: [
          task({
            schema,
            timeout,
            retry: { maxRounds, handoffContextPercent: 80, handoffTo: 'agy' },
          }),
        ],
      }),
    ],
  });
  for (const n of [0, 1.5, 6, '2']) reject(retrying(n, '1m'));
  for (const timeout of [undefined, 'none', '0s', '3h']) reject(retrying(2, timeout));
  definition(retrying(1));
  const raw = retrying(5, '1m');
  const t = definition(raw).stages[0].tasks[0];
  for (const extra of [
    {},
    { conversation_id: 's' },
    { status: 'canceled' },
    { stuck_notice: { summary: 'loop' } },
    { conversation_id: 's', context_window: { percent: 90 } },
    { conversation_id: 's', context_window: { percent: 90, used_tokens: 9, limit_tokens: 10 } },
  ]) {
    const obs = {
      status: 'error',
      job_id: 'err',
      error: 'changed 0x123',
      finished_at: at,
      ...extra,
    };
    const js = evaluateTaskRetryDecision(t, {}, obs, {
      contextPercent: readTrustedContextPercent(obs),
    });
    assert.deepEqual(rust({ op: 'retry', source: JSON.stringify(raw), obs }), js);
  }
  return legacy.definitionHash;
}

function primitives() {
  const repo = path.join(home, 'prim-repo');
  const jobsDir = path.join(home, 'prim-jobs');
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(jobsDir, { recursive: true });
  const agent = { target: 'codex', model: 'test', instructions: 'review' };
  const host = {
    cwd: repo,
    root: repo,
    currentRoot: repo,
    jobsDir,
    flowId: 'flow-1',
    permissions: 'restricted',
    flow: { id: 'flow-1', status: 'running', permissions: 'restricted' },
    lead: {
      id: 'lead',
      flow_id: 'flow-1',
      flow_role: 'lead',
      flow_stage: 'orchestrate',
      status: 'running',
    },
  };
  const invoke = (request, events, spawns = []) =>
    rust({ op: 'functional', host, request, events, spawns });
  const complete = (index, text, sessionId = 's') => ({
    index,
    reply: { status: 'done', text, sessionId, jobId: `j${index}` },
  });
  const bad = (index) => ({ index, reply: { error: 'offline' } });
  const request = {
    kind: 'agent',
    agent,
    prompt: 'task',
    options: { readonly: true, schema: { type: 'integer' } },
  };
  for (const [session, second, expected] of [
    [null, '2', false],
    ['s', 'bad', false],
    ['s', '2', true],
  ]) {
    const events = [complete(0, 'bad', session)];
    if (session) events.push(complete(1, second));
    const { actions, result } = invoke(request, events);
    assert.equal(actions.length, session ? 2 : 1);
    assert.equal(result.ok, expected);
    assert.equal(actions[0].flowMeta.parentJobId, host.flowId);
    if (session) assert.equal(actions[1].continuedFrom, 'j0');
    if (expected) assert.equal(result.data, 2);
  }
  const synth = {
    kind: 'synthesize',
    prompt: 'task',
    agents: [agent, agent, agent],
    synthesizer: agent,
    allowPartial: true,
    maxConcurrency: 2,
  };
  assert.equal(invoke(synth, []).actions.length, 2);
  const sample = invoke(synth, [
    complete(1, 'B'),
    bad(2),
    complete(0, 'A'),
    complete(3, 'summary'),
  ]);
  assert.deepEqual(
    sample.result.proposals.map((m) => m.text),
    ['A', 'B']
  );
  assert.equal(sample.result.missing[0].role, 'analyst-3');
  assert.ok(sample.actions.every((a) => a.readonly));
  assert.ok(sample.actions[3].prompt.includes('Missing Analysts'));
  const failed = invoke(synth, [bad(0), bad(1), bad(2)]);
  assert.equal(failed.result.ok, false);
  assert.equal(failed.actions.length, 3);
  const stopped = invoke({ ...synth, allowPartial: false }, [bad(0)]);
  assert.equal(stopped.actions.at(-1).kind, 'cancel');
  const lead = {
    kind: 'orchestrate',
    prompt: 'plan',
    lead: agent,
    workers: { audit: { ...agent, readonly: true } },
  };
  const denied = ['exit', 'cancel', 'identity', 'outside'].map((deny) => ({ name: 'audit', deny }));
  denied.push({ name: 'unknown' });
  const rejected = invoke(lead, [complete(0, 'ok')], denied);
  assert.deepEqual(rejected.spawned, []);
  const valid = invoke(lead, [complete(0, 'ok')], [{ name: 'audit' }]);
  assert.equal(valid.spawned.length, 1);
  assert.equal(valid.spawned[0].permissions, 'restricted');
  assert.equal(valid.spawned[0].flowMeta.parentJobId, 'lead');
  assert.ok(!fs.existsSync(valid.actions[0].env.BRAID_FLOW_ROSTER));
  const refine = {
    kind: 'refine',
    session: { kind: 'agent', jobId: 'j', sessionId: 's', target: 'codex' },
    callbackId: 'judge',
  };
  for (const verdict of ['pass', 'blocked', 'revise']) {
    const run = invoke({ ...refine, maxRounds: verdict === 'revise' ? 0 : 2 }, [
      { reply: { verdict } },
    ]);
    assert.equal(run.actions.length, 1);
    assert.equal(run.result.rounds, 0);
    assert.equal(run.result.blocked, verdict !== 'pass');
  }
  const revised = invoke(refine, [
    { reply: { pass: false, feedback: 'fix' } },
    complete(1, 'fixed'),
    { index: 2, reply: { pass: true } },
  ]);
  assert.equal(revised.actions[1].continuedFrom, 'j');
  assert.equal(revised.result.rounds, 1);
  assert.equal(revised.result.verdict, 'pass');
  for (const why of ['closed', 'canceled', 'timedOut']) {
    assert.equal(
      ask({ op: 'functional', host: { ...host, [why]: true }, request }).error,
      'closed'
    );
  }
}

function fixture(id, raw) {
  const root = path.join(home, id);
  fs.mkdirSync(root);
  execFileSync('git', ['init', '-q'], { cwd: root, windowsHide: true });
  const dir = workspaceStateDir(root);
  const paths = buildJobArtifactPaths(path.join(dir, 'jobs'), id);
  fs.mkdirSync(path.dirname(paths.spec_file), { recursive: true });
  const job = {
    id,
    target: 'flow',
    flow_name: 'parity',
    status: 'running',
    started_at: new Date().toISOString(),
    cwd: root,
    readonly: false,
    permissions: 'restricted',
    ...paths,
  };
  const spec = { id, cwd: root, prompt: 'task', permissions: 'restricted' };
  write(paths.spec_file, spec);
  updateState((s) => s.jobs.push(job), root);
  const base = { id, dir, source: JSON.stringify(raw) };
  const call = (op, extra = {}) => rust({ ...base, op, ...extra });
  return { base, job, spec, call, root, dir };
}

function approval() {
  const raw = {
    stages: [
      stage('build', [], { tasks: [task({ verify: 'check' })] }),
      stage('middle'),
      stage('gate', undefined, { requiresApproval: true, verifyGate: 'required' }),
    ],
  };
  const { base, call, root, dir } = fixture('flow-gate', raw);
  const live = { [root]: captureWorkspaceFingerprint(root) };
  const verification = { ...live[root], command: 'check', verified_at: at, ok: true, exit_code: 0 };
  call('init');
  updateState((s) => {
    const job = s.jobs[0],
      w = job.workflow;
    job.status = 'attention';
    w.phase = 'waiting_approval';
    w.waiting_stage = 'gate';
    w.waiting_stages = ['gate'];
    w.stages[2].phase = 'waiting_approval';
    for (const st of w.stages.slice(0, 2)) {
      st.phase = 'done';
      const id = `child-${st.key}`;
      Object.assign(w.tasks[`${st.key}/t`], { phase: 'done', job_id: id, execution_seq: 1 });
      const file = path.join(dir, 'jobs', `${id}.result.md`);
      fs.writeFileSync(file, 'ready');
      s.jobs.push({
        id,
        flow_id: job.id,
        status: 'done',
        target: 'codex',
        cwd: root,
        result_file: file,
        workflow_task: { execution_seq: 1 },
        ...(st.key === 'build' ? { verification } : {}),
      });
    }
  }, root);
  const expected = call('view', { live });
  const js = buildWorkflowApprovalEvidence(expected.job, null, root);
  assert.deepEqual(expected.evidence, js);
  fs.writeFileSync(path.join(root, 'changed.txt'), 'changed');
  const changed = { [root]: captureWorkspaceFingerprint(root) };
  const stale = call('view', { live: changed });
  assert.equal(stale.evidence.approvals[0].verify_gate_blocked, 'build/t');
  const attempt = { ...base, op: 'approve', stage: 'gate', live: changed };
  assert.equal(ask({ ...attempt, expected }).error, 'stale_evidence');
  assert.equal(ask({ ...attempt, expected: stale }).error, 'verify_gate_blocked');
  updateState((s) => Object.assign(s.jobs[1].verification, changed[root]), root);
  const fresh = call('view', { live: changed });
  const approved = call('approve', { stage: 'gate', expected: fresh, live: changed });
  assert.ok(approved.workflow.stages[2].approved_at);
}

async function rerun() {
  const { base, call, root } = fixture('flow-reset', diamond);
  const def = validate(diamond);
  call('init');
  updateState((s) => {
    const j = s.jobs[0];
    j.status = 'done';
    j.workflow.phase = 'done';
    j.callback_receipts = [{ kind: 'command', status: 'delivered', attempts: 1, at }];
    for (const st of j.workflow.stages) st.phase = 'done';
    for (const t of Object.values(j.workflow.tasks))
      Object.assign(t, { phase: 'done', job_id: t.stage_key, round: 2 });
  }, root);
  const before = call('view');
  const claimed = await race({ ...base, op: 'rerun', stage: 'left', expected: before });
  assert.deepEqual(claimed.reset_stages, computeAffectedStages(def, 'left'));
  assert.deepEqual(claimed.reset_stages, ['left', 'join']);
  const tasks = claimed.job.workflow.tasks;
  assert.deepEqual(tasks['right/t'], before.job.workflow.tasks['right/t']);
  assert.equal(tasks['left/t'].job_id, null);
  assert.equal(tasks['join/t'].round, undefined);
  assert.equal(claimed.job.callback_receipts, undefined);
  assert.equal(claimed.job.callback_receipt_history[0].execution_seq, 1);
  assert.equal(ask({ ...base, op: 'tick', expected: before.job }).error, 'stale_worker');
  assert.equal(ask({ ...base, op: 'cancel', expected: before }).error, 'stale_evidence');
  assert.equal(
    ask({ ...base, op: 'release', expected: { ...claimed, claim_token: 'wrong' } }).error,
    'stale_claim'
  );
  call('release', { expected: claimed });
  const next = await race({ ...base, op: 'resume', expected: call('view') });
  assert.equal(next.execution_seq, 3);
  assert.equal(ask({ ...base, op: 'release', expected: claimed }).error, 'stale_claim');
  assert.equal(call('cancel', { expected: call('view') }).job.workflow.phase, 'canceled');
}

// Interrupt after the real first launch but before markStagedTaskRunning. Both owners must
// adopt that job, consume its text, and launch precisely one remaining structured task.
async function recover(toRust) {
  const raw = {
    stages: [
      stage('draft', [], { tasks: [task({ prompt: 'PROSE_TASK' })] }),
      stage('publish', undefined, {
        tasks: [
          task({
            prompt:
              'Your previous response did not include valid structured JSON\n{{stages.draft.t}}',
            inputs: [{ stageKey: 'draft', taskKey: 't' }],
            schema: { type: 'object', required: ['items', 'ok'] },
          }),
        ],
      }),
    ],
  };
  const def = definition(raw);
  const { root, dir, job, spec, call } = fixture(toRust ? 'flow-js-rs' : 'flow-rs-js', raw);
  const id = job.id;
  const traceFile = path.join(dir, 'jobs', `${id}.trace.json`);
  const first = async () => {
    if (!toRust) {
      const expected = call('init');
      return call('tick', { expected, spec }).actions[0];
    }
    ensureWorkflowCheckpoint(id, def, job.spec_file, root);
    const { jobId } = claimStagedTaskIntent(id, 'draft', 't', 'codex', root, { expectedSeq: 1 });
    return {
      target: 'codex',
      jobId,
      prompt: 'PROSE_TASK',
      cwd: root,
      readonly: true,
      permissions: 'restricted',
      flowMeta: {
        flowId: id,
        parentJobId: id,
        flowStage: 'draft',
        flowRole: 't',
        workflowTask: { flow_id: id, stage_key: 'draft', task_key: 't', execution_seq: 1 },
      },
    };
  };
  const launch = async (action) => {
    const rec = launchDetachedJob(action);
    const signal = AbortSignal.timeout(30000);
    const { status } = await awaitDetachedJob(rec.id, root, () => signal.aborted, [signal]);
    assert.equal(status, 'done');
    return rec.id;
  };
  const firstId = await launch(await first());
  updateState((s) => {
    const j = s.jobs.find((j) => j.id === id);
    assert.equal(j.workflow.tasks['draft/t'].phase, 'claimed');
    j.status = 'crashed';
    j.finished_at = new Date().toISOString();
  }, root);
  const pid = process.pid,
    identity = workerIdentity(pid);
  const frozen = read(job.spec_file);
  assert.equal(validate(frozen.workflow_definition).definitionHash, def.definitionHash);
  let outputs;
  if (toRust) {
    const claim = call('resume', { expected: call('view') });
    const expected = call('attach', { expected: claim, pid, identity });
    const next = call('tick', { expected, spec: frozen });
    assert.deepEqual(
      next.actions.map((a) => a.slot),
      ['publish/t']
    );
    const action = next.actions[0];
    assert.match(action.prompt, /Draft RFC v0/u);
    await launch(action);
    call('registered', { expected, action });
    const done = call('tick', { expected, spec: frozen });
    assert.equal(done.phase, 'done');
    outputs = done.outputs;
  } else {
    const claim = claimStagedFlowResume(id, root);
    assert.equal(claim.claimed, true);
    const attached = attachStagedFlowResumePid(id, root, {
      claimToken: claim.claim_token,
      executionSeq: claim.execution_seq,
      pid,
      workerIdentity: identity,
    });
    assert.equal(attached.ok, true);
    const trace = createFlowTrace({ flowId: id, flowName: 'parity', traceFile });
    const result = await runStagedWorkflow({
      flowJobId: id,
      job: claim.job,
      root,
      trace,
      spec: frozen,
      ctx: {},
      signal: AbortSignal.timeout(30000),
    });
    assert.equal(result.kind, 'staged_done');
    trace.finish();
    outputs = result.outputs;
  }
  const jobs = loadState(root).jobs;
  const parent = jobs.find((j) => j.id === id);
  const children = jobs.filter((j) => j.flow_id === id);
  assert.equal(children.length, 2);
  assert.equal(children[0].id, firstId);
  assert.deepEqual(
    children.map((j) => j.workflow_task.execution_seq),
    [1, 2]
  );
  assert.ok(children.every((j) => j.status === 'done' && fs.statSync(j.result_file).size > 0));
  const artifact = read(parent.workflow.tasks['publish/t'].result_ref);
  assert.deepEqual(artifact, { items: ['repaired'], ok: true });
  assert.deepEqual(call('status'), buildFlowStatusSnapshot(parent, { root }));
  assert.deepEqual(call('graph'), buildStagedGraphSnapshot(def, parent.workflow));
  const trace = read(traceFile);
  assert.deepEqual(
    trace.steps.map((s) => s.jobId),
    children.map((j) => j.id)
  );
  const steps = trace.steps.map(({ jobId, startedAt, finishedAt, durationMs, ...shape }) => {
    assert.ok(jobId && startedAt && finishedAt && durationMs >= 0);
    return shape;
  });
  return { count: children.length, outputs, artifact, steps };
}

try {
  build();
  const hash = dag();
  primitives();
  approval();
  await rerun();
  const a = await recover(true);
  const b = await recover(false);
  assert.deepEqual(a, b);
  console.log(
    JSON.stringify({
      cases,
      hash,
      claimants: '1/6',
      jsToRust: a.count,
      rustToJs: b.count,
      traceSteps: a.steps.length,
      artifactsEqual: true,
    })
  );
} finally {
  process.env = env;
  rmFlowDir(home);
}
