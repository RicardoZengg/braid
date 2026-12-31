import assert from 'node:assert/strict';
import childProcess, { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import { FAKE_FILES, ROOT_DIR } from '../../tests/helpers/paths.mjs';
import { validateContinueJob } from '../../src/core-contract.mjs';
import { workspaceTrajectoryDir } from '../../src/config.mjs';
import { dispatchContinue, dispatchRestart } from '../../src/dispatch-service.mjs';
import { launchHandoffJob } from '../../src/handoff.mjs';
import { launchForkJob } from '../../src/fork.mjs';
import { executeControlAction } from '../../src/control-actions.mjs';
import { recoveryRevision } from '../../src/recovery.mjs';
import { dispatchAutoSafeRoute } from '../../src/routing.mjs';
import { readRoutingState } from '../../src/routing-state.mjs';
import { previewSteer, steerExecutionId } from '../../src/steer.mjs';
import { executeSteer } from '../../src/steer-runtime.mjs';
import { callbackRetryReason, dispatchJobCallbacks } from '../../src/job-callbacks.mjs';
import {
  clearDshReportReinjectCache,
  queueDshReportReinject,
  reconcileDshReportReinject,
} from '../../src/dsh-report-reinject.mjs';

const tmp = path.join(ROOT_DIR, 'rust', 'target', 'tmp');
fs.mkdirSync(tmp, { recursive: true });
const home = fs.mkdtempSync(path.join(tmp, 'p504-'));
const root = path.join(home, 'repo');
const at = '2026-12-30T12:00:00.000Z';
const env = process.env;
process.env = {
  ...env,
  GIT_CEILING_DIRECTORIES: home,
  BRAID_HOME: home,
  BRAID_CONFIG_DIR: home,
  BRAID_CONFIG: '',
  BRAID_CALLER_SESSION_ID: 'owner',
  BRAID_CALLER_HOST: 'dsh',
  BRAID_CALLER_SESSION_TITLE: '',
  BRAID_ROUTING_DEPTH: '0',
  BRAID_FLOW_ID: '',
  BRAID_PARENT_JOB_ID: '',
};
for (const [id, file] of Object.entries(FAKE_FILES)) process.env[`${id.toUpperCase()}_BIN`] = file;
const dir = workspaceTrajectoryDir(root);
const state = path.join(dir, 'state.json');
const read = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const write = (file, data) => fs.writeFileSync(file, JSON.stringify(data));
const reset = (...jobs) => write(state, { workspace_root: root, jobs });
const job = (id, extra = {}) => ({
  id,
  target: 'codex',
  cwd: root,
  started_at: '2026-12-30T11:59:57.000Z',
  finished_at: at,
  status: 'done',
  conversation_id: 'session',
  readonly: true,
  permissions: 'restricted',
  caller_host: 'dsh',
  caller_session_id: 'owner',
  thread_id: 'origin',
  model: 'gpt-6.2-sol',
  effort: 'high',
  spec_file: path.join(dir, 'jobs', `${id}.spec.json`),
  ...extra,
});
const selection = (j) => ({
  id: j.id,
  trajectoryId: path.basename(dir),
  executionId: steerExecutionId(j),
  recoveryRevision: recoveryRevision(j),
});
const control = (action, payload) =>
  executeControlAction({
    action,
    payload,
    workspace: root,
    currentHost: 'dsh',
    sessionId: 'owner',
  });

// Exercise real JS planning, claim, spec write and registration, not the detached model process.
let launches = 0;
const spawn = childProcess.spawn;
function fakeWorker(file, args, options) {
  if (file !== process.execPath || args[1] !== '_worker') return spawn(file, args, options);
  launches++;
  return { pid: process.pid, unref() {} };
}

function project(record) {
  const spec = read(record.spec_file);
  const row = {};
  for (const key of [
    'continued_from',
    'restarted_from',
    'handed_off_from',
    'forked_from',
    'conversation_id',
    'thread_id',
    'target',
    'model',
    'effort',
    'readonly',
    'permissions',
    'raw',
    'root_caller',
    'timeout',
    'cwd',
  ])
    row[key] = record[key] ?? null;
  if (row.thread_id === record.id) row.thread_id = 'child';
  row.bytes = Buffer.byteLength(spec.prompt);
  if (row.bytes < 4096) row.prompt = spec.prompt;
  return row;
}

function dispatchCases(jobs) {
  const [base, gone, cross] = jobs;
  const cli = (q) => ({ action: 'continue', q, category: true });
  const fromBoard = (q) => ({ ...cli(q), control: true });
  const selected = { ...selection(base), prompt: 'next' };
  const large = '码'.repeat(174762) + 'aa';
  const small = '界'.repeat(10922) + 'aa';
  const cases = {
    last: cli({ last: true, to: 'CODEX', prompt: large }),
    over512: cli({ id: base.id, prompt: large + 'x' }),
    original: cli({ id: base.id, prompt: '  keep  ' }),
    control32: fromBoard({ ...selected, prompt: `  ${small}  ` }),
    over32: fromBoard({ ...selected, prompt: small + 'x' }),
    noSnapshot: fromBoard({ id: base.id, prompt: 'next' }),
    stale: fromBoard({ ...selected, recoveryRevision: 'old' }),
    wrongExecution: fromBoard({ ...selected, executionId: 'old' }),
    writable: fromBoard({ ...selected, readonly: false }),
    permissions: fromBoard({ ...selected, permissions: 'unrestricted' }),
    config: fromBoard({ ...selected, config: 'override' }),
    missingSpec: { action: 'restart', q: { id: 'no-spec' } },
    missingTarget: { action: 'handoff', q: { id: base.id } },
    noAnchor: { action: 'fork', q: { id: base.id, worktree: true } },
  };
  for (const action of ['continue', 'restart', 'handoff', 'fork']) {
    const extra = ['handoff', 'fork'].includes(action) ? { to: 'claude' } : {};
    const q = { id: base.id, prompt: 'note', ...extra };
    cases[action] = { action, q };
    for (const j of [gone, cross]) {
      cases[`${action}-${j.id}`] = { action, control: true, q: { ...q, ...selection(j) } };
    }
  }
  return cases;
}

async function dispatchCase({ action, q, control: board, category }, jobs) {
  reset(...jobs);
  if (action === 'continue') {
    const selected = selection(jobs.find((j) => j.id === q.id) || jobs[0]);
    const current = {
      ...jobs[0],
      id: selected.id,
      trajectory_id: selected.trajectoryId,
      execution_id: selected.executionId,
      recovery: { revision: selected.recoveryRevision },
    };
    try {
      q = validateContinueJob({ workspace: root, entry: board ? 'control' : 'cli' }, q, current);
    } catch (err) {
      assert.ok(category && err.category);
      return err.category;
    }
  }
  if (board) {
    const result = await control(action, q);
    if (!result.ok) {
      assert.ok(!category, `control ${q.id}: ${result.body.reason || result.status}`);
      assert.equal(result.status, 409);
      return false;
    }
    return project(read(state).jobs.find((j) => j.id === result.body.job_id));
  }
  if (action === 'continue') return project(dispatchContinue({ ...q, cwd: root }).record);
  if (action === 'restart') {
    if (q.id === 'no-spec') {
      assert.throws(() => dispatchRestart({ ...q, cwd: root }), /no stored spec_file/u);
      return false;
    }
    return project(dispatchRestart({ ...q, cwd: root }).record);
  }
  const run = action === 'handoff' ? launchHandoffJob : launchForkJob;
  const result = run({ ...q, workspace: root, jobId: q.id });
  if (!result.ok) {
    assert.equal(result.status, 400);
    return false;
  }
  return project(result.record);
}

async function routeCase(mode) {
  const now = Date.parse(at);
  const count = () => readRoutingState({ now }).sessions[mode]?.count ?? 0;
  let reserved = 0;
  let readonly = false;
  const result = await dispatchAutoSafeRoute(
    { scenario: 'review', prompt: 'review', cwd: root, sessionId: mode, execute: true },
    {
      now,
      env: {},
      resolveBinary: () => FAKE_FILES.codex,
      config: {
        routing: {
          mode: 'auto_safe',
          autoSafeScenarios: ['review'],
          candidates: ['codex'],
          maxAutoDelegatesPerSession: 1,
        },
      },
      dispatchSend(options) {
        reserved = count();
        readonly = options.readonly;
        if (mode !== 'started') throw new Error(mode);
        return { id: 'route', readonly };
      },
    }
  );
  assert.equal(reserved, 1);
  return { reserved, readonly, dispatched: result.dispatched, after: count() };
}

async function steerCase(mode) {
  const cancel = mode.startsWith('cleanup-');
  const running = mode !== 'continue';
  const j = running
    ? job(mode, {
        status: 'running',
        finished_at: null,
        pid: 12345,
        worker_started_at: at,
        worker_identity: { pid: 12345, born: at },
      })
    : job('job');
  write(j.spec_file, { ...j, prompt: 'original' });
  reset(j);
  const q = { jobId: j.id, prompt: 'adjust', operationId: 'op', executionId: steerExecutionId(j) };
  const scope = { entry: 'cli', roots: [root], canSteer: true };
  let calls = 0;
  const ack = (key) => {
    calls++;
    if (mode === 'unknown' || (mode === 'query' && calls === 1)) return null;
    return { ...key, status: mode === 'reject' ? 'rejected' : 'accepted' };
  };
  let exited = false;
  const options = {
    probe: () => ({ state: exited ? 'exited' : 'matched' }),
    kill() {},
    native: { inject: ack, query: ack },
    sleep() {
      const snapshot = read(state);
      assert.ok(snapshot.jobs[0].cancel_requested_at);
      Object.assign(snapshot.jobs[0], {
        status: 'canceled',
        finished_at: at,
        tree_cleanup: { confirmed: mode === 'cleanup-true' },
      });
      write(state, snapshot);
      exited = true;
    },
  };
  if (running && !cancel) {
    const nativeSteer = {
      verified: true,
      requestId: true,
      acknowledgement: true,
      receiptQuery: true,
    };
    options.capabilities = () => ({ nativeSteer });
  }
  const before = fs.readFileSync(state);
  const plan = previewSteer(scope, q, options);
  assert.ok(plan.ok, `${mode}: ${plan.reason}`);
  assert.deepEqual(fs.readFileSync(state), before);
  if (cancel) q.confirmedWorkerId = plan.worker_id;
  launches = 0;
  const first = await executeSteer(scope, q, options);
  assert.ok(first.ok, `${mode}: ${first.reason}`);
  const second = await executeSteer(scope, q, options);
  assert.deepEqual(second.receipt, first.receipt);
  const { method, progress } = first.receipt;
  if (cancel) return { method, progress, launches };
  return {
    method,
    progress,
    interrupts: plan.interrupts,
    launches,
    calls,
    cancel: Boolean(read(state).jobs[0].cancel_requested_at),
  };
}

async function batchCase() {
  const jobs = ['first', 'second', 'third', 'fourth', 'unverified'].map((id) => {
    const extra =
      id === 'unverified'
        ? {}
        : { tree_cleanup: { confirmed: true }, worker_check: { state: 'reused' } };
    const j = job(id, { status: 'error', conversation_id: id, ...extra });
    write(j.spec_file, { ...j, prompt: 'original' });
    return j;
  });
  reset(...jobs);
  const snapshots = jobs.map(selection);
  const ok = [];
  const started = [];
  for (const [i, q] of snapshots.entries()) {
    const result = await control(i === 2 ? 'continue' : 'restart', { ...q, prompt: 'retry' });
    ok.push(result.ok);
    if (result.ok) {
      const child = read(state).jobs.find((item) => item.id === result.body.job_id);
      assert.equal(child.continued_from || child.restarted_from, q.id);
      started.push('abcde'[i]);
    }
    if (i === 0) {
      const snapshot = read(state);
      snapshot.jobs[1].reason = 'changed';
      snapshot.jobs[3].caller_session_id = 'other';
      write(state, snapshot);
    }
  }
  return { ok, started };
}

const callbacks = { webhookUrl: 'https://example.invalid/notify', webhookIdempotent: true };
async function webhookCase(code, webhookIdempotent = true) {
  const j = job('job');
  reset(j);
  const keys = [];
  const [row] = await dispatchJobCallbacks(j, {
    root,
    config: { callbacks: { ...callbacks, webhookIdempotent } },
    resultText: 'result',
    fetchImpl(url, req) {
      assert.equal(url, callbacks.webhookUrl);
      keys.push(req.headers['idempotency-key'] || null);
      const status = keys.length === 1 ? code : 204;
      return { status, ok: status === 204 };
    },
  });
  const { status, attempts, status_code, target_fingerprint } = row;
  return { status, attempts, status_code, target_fingerprint, keys };
}

async function commandCase() {
  const j = job('job');
  reset(j);
  const config = { callbacks: { command: 'notify', webhookIdempotent: true } };
  let calls = 0;
  const [row] = await dispatchJobCallbacks(j, {
    root,
    config,
    spawnImpl() {
      calls++;
      const child = new EventEmitter();
      queueMicrotask(() => child.emit('close', 7));
      return child;
    },
  });
  const retryDenied = Boolean(callbackRetryReason(read(state).jobs[0], config, 'command'));
  return {
    status: row.status,
    unknown: row.outcome_unknown,
    attempts: row.attempts,
    exit: row.exit_code,
    retryDenied,
    calls,
  };
}

async function manualCase() {
  await webhookCase(400);
  const j = read(state).jobs[0];
  const [failed] = j.callback_receipts;
  const refused = [];
  const retry = async (job, cfg = callbacks, expectedAttemptId = failed.attempt_id) => {
    reset(job);
    const rows = await dispatchJobCallbacks(job, {
      root,
      config: { callbacks: cfg },
      retryKind: 'webhook',
      expectedAttemptId,
      fetchImpl: () => assert.fail('unexpected retry'),
    });
    refused.push(rows.length === 0);
  };
  for (const patch of [
    { status: 'pending' },
    { status: 'unknown' },
    { status: 'delivered' },
    { outcome_unknown: true },
    { execution_seq: 2 },
    { event: 'error' },
    { target_fingerprint: 'old' },
    { kind: 'command' },
  ])
    await retry({ ...j, callback_receipts: [{ ...failed, ...patch }] });
  await retry(j, callbacks, 'wrong');
  for (const patch of [
    { webhookUrl: 'https://example.invalid/moved' },
    { webhookIdempotent: false },
    { events: ['error'] },
    { webhookUrl: null },
  ])
    await retry(j, { ...callbacks, ...patch });
  let calls = 0;
  const [row] = await dispatchJobCallbacks(j, {
    root,
    config: { callbacks },
    retryKind: 'webhook',
    expectedAttemptId: failed.attempt_id,
    fetchImpl() {
      calls++;
      return { status: 204, ok: true };
    },
  });
  await retry(read(state).jobs[0], callbacks, row.attempt_id);
  return { refused, status: row.status, attempts: row.attempts, calls };
}

async function dshCase() {
  let j = job('job', {
    status: 'attention',
    reason: 'waiting_approval',
    workflow: { phase: 'waiting_approval', execution_seq: 1, waiting_stage: 'review' },
  });
  const received = [];
  const statuses = [];
  const opts = { root, config: { dshReportReinject: true }, resultText: '  report  ' };
  const injectReport = ({ key, sessionId, text }) => {
    received.push([key, sessionId, text]);
    if (received.length === 1) throw new Error('ack lost');
    return true;
  };
  for (let i = 0; i < 6; i++) {
    if (i === 1) j.workflow.waiting_stage = 'publish';
    if (i === 2) j.workflow.execution_seq++;
    if (i === 3) {
      Object.assign(j, { status: 'done', reason: null });
      Object.assign(j.workflow, { phase: 'done', waiting_stage: null });
    }
    if (i === 4) j.finished_at = '2026-12-30T12:00:01.000Z';
    if (i === 5) j.caller_session_id = 'next';
    reset(j);
    queueDshReportReinject(j, opts);
    await reconcileDshReportReinject({ trajectoryDir: dir, injectReport });
    clearDshReportReinjectCache();
    queueDshReportReinject(j, opts);
    await reconcileDshReportReinject({ trajectoryDir: dir, injectReport });
    j = read(state).jobs[0];
    statuses.push(j.report_reinject.status);
    assert.equal(received.length, i + 1);
  }
  return { received, statuses };
}

function rustProjection(cases) {
  write(path.join(home, 'cases.json'), cases);
  const run = spawnSync(
    'cargo',
    [
      'test',
      '--manifest-path',
      'rust/Cargo.toml',
      '--locked',
      '-p',
      'braid-core',
      '--test',
      'dispatch',
      '--',
      '--ignored',
      '--exact',
      'dispatch_parity',
      '--nocapture',
    ],
    {
      cwd: ROOT_DIR,
      encoding: 'utf8',
      env: { ...env, BRAID_P504_FIXTURE: home },
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 120000,
    }
  );
  if (run.error) throw run.error;
  assert.equal(run.status, 0, run.stderr);
  const line = run.stdout.split(/\r?\n/u).find((v) => v.startsWith('P504:'));
  assert.ok(line, 'missing Rust projection');
  return JSON.parse(line.slice(5));
}

function compare(js, rust, key = '') {
  if (!js || typeof js !== 'object') {
    assert.equal(rust, js, `${key}: Rust=${JSON.stringify(rust)} JS=${JSON.stringify(js)}`);
    return 1;
  }
  assert.equal(Array.isArray(rust), Array.isArray(js), key);
  assert.deepEqual(Object.keys(rust).sort(), Object.keys(js).sort(), key);
  return Object.keys(js).reduce((n, k) => n + compare(js[k], rust[k], `${key}.${k}`), 0);
}

async function main() {
  fs.mkdirSync(path.join(root, 'nested', '.git'), { recursive: true });
  fs.mkdirSync(path.join(root, '.git'));
  fs.mkdirSync(path.join(dir, 'jobs'), { recursive: true });
  write(path.join(home, 'config.json'), { maxRetainedDays: 0 });
  const jobs = [
    job('job'),
    job('gone', { cwd: path.join(home, 'gone'), conversation_id: null }),
    job('cross', { cwd: path.join(root, 'nested'), conversation_id: null }),
    job('no-spec', { conversation_id: null }),
    job('other', { target: 'dsh' }),
  ];
  for (const j of jobs.slice(0, 3)) write(j.spec_file, { ...j, prompt: 'original' });
  const cases = dispatchCases(jobs);
  const js = { selection: selection(jobs[0]), dispatch: {}, route: {}, steer: {}, webhook: {} };
  for (const [name, input] of Object.entries(cases)) {
    js.dispatch[name] = await dispatchCase(input, jobs);
  }
  for (const mode of ['notStarted', 'unknown', 'started']) js.route[mode] = await routeCase(mode);
  for (const mode of [
    'continue',
    'accepted',
    'reject',
    'unknown',
    'query',
    'cleanup-true',
    'cleanup-false',
  ])
    js.steer[mode] = await steerCase(mode);
  js.batch = await batchCase();
  for (const code of [204, 400, 408, 409, 429, 500, 501, 502, 503, 504, 505]) {
    js.webhook[code] = await webhookCase(code);
  }
  js.webhook.noOptIn = await webhookCase(503, false);
  js.command = await commandCase();
  js.manual = await manualCase();
  js.dsh = await dshCase();
  reset(...jobs);
  const rust = rustProjection(cases);
  // P0 safety correction: JS catches all throws as launch failure. Rust needs positive evidence.
  assert.equal(js.route.unknown.after, 0);
  assert.equal(rust.route.unknown.after, 1);
  delete js.route.unknown.after;
  delete rust.route.unknown.after;
  const fields = compare(js, rust);
  console.log(`P5-04: ${fields} fields equal; route.unknown.after: JS=0 Rust=1 (P0 safety delta)`);
  console.log(`dispatch=${Object.keys(cases).length} steer=7 batch=${js.batch.ok} webhook=12`);
  console.log(`manual refusals=${js.manual.refused.length} DSH receipts=${js.dsh.received.length}`);
}

try {
  childProcess.spawn = fakeWorker;
  syncBuiltinESMExports();
  await main();
} finally {
  childProcess.spawn = spawn;
  syncBuiltinESMExports();
  process.env = env;
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 });
}
