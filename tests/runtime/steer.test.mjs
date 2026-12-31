import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { syncBuiltinESMExports } from 'node:module';
import cp, { execFile, execFileSync } from 'node:child_process';
import { parseCliArgs } from '../../src/cli-args.mjs';
import {
  braidDshSessionsDir,
  dshSessionStoreStatus,
  resolveDshSessionIsolation,
  writeDshModelPatchFile,
} from '../../src/drivers/dsh-protocol.mjs';
import { createManagedWorktree } from '../../src/worktree.mjs';
import { workspaceTrajectoryDir } from '../../src/config.mjs';
import { resetNativeCoreForTest } from '../../src/native-core.mjs';
import { createWorkerProbe } from '../../src/process-tree.mjs';
import {
  previewSteer,
  steerExecutionId,
  registerSteer,
  readSteerReceipt,
} from '../../src/steer.mjs';
import { BRAID_BIN, FAKE_FILES } from '../helpers/paths.mjs';
import { executeSteer } from '../../src/steer-runtime.mjs';
import { executeControlAction } from '../../src/control-actions.mjs';
import { dispatchContinue, dispatchRestart } from '../../src/dispatch-service.mjs';
import { continueJobFromControl } from '../../src/sidecar/exec-actions.mjs';
import { setTimeout as delay } from 'node:timers/promises';
import { runBraidInHome, withTempWorkspaces } from '../helpers/sidebar.mjs';

test('trusted scope binds parent, trajectory and execution; ambiguous IDs fail closed', () =>
  fixture(({ repos, file, job, scope, request, options, save }) => {
    const preview = (input, auth = scope) => previewSteer(auth, { ...request, ...input }, options);
    for (const prompt of [true, null, ' \n ', '中'.repeat(175000)])
      assert.equal(preview({ prompt }).ok, false);
    assert.equal(
      preview({ prompt: '中文' }, { ...scope, maxPromptBytes: 5 }).reason,
      'prompt_too_long'
    );
    for (const field of ['jobId', 'operationId', 'trajectoryId'])
      assert.equal(preview({ [field]: '../bad' }).reason, 'invalid_id');
    assert.equal(preview({}, { ...scope, canSteer: false }).reason, 'forbidden');
    const board = { ...scope, entry: 'workbench', host: 'codex', sessionId: 'owner' };
    const selected = {
      trajectoryId: path.basename(path.dirname(file)),
      executionId: steerExecutionId(job),
    };
    assert.equal(preview({}, board).ok, false);
    assert.equal(preview(selected, { ...board, stale: true }).reason, 'stale_snapshot');
    assert.equal(registerSteer(scope, request, options).reason, 'selection_required');
    assert.equal(preview(selected, board).ok, true);
    assert.equal(
      preview({ ...selected, sessionId: 'owner' }, { ...board, sessionId: 'other' }).reason,
      'forbidden'
    );
    assert.equal(preview(selected, { ...board, host: 'dsh' }).reason, 'forbidden');
    const other = workspaceTrajectoryDir(repos[1]);
    fs.mkdirSync(other, { recursive: true });
    fs.writeFileSync(
      path.join(other, 'state.json'),
      JSON.stringify({ jobs: [{ ...job, cwd: repos[1] }] })
    );
    assert.equal(
      preview({ trajectoryId: path.basename(other), workspace: repos[1] }).reason,
      'not_found'
    );
    scope.roots = repos;
    assert.equal(preview({}).reason, 'ambiguous_job');
    assert.equal(preview({ trajectoryId: 'invalid:id' }).reason, 'invalid_id');
    assert.equal(preview(selected).reason, 'session_busy');
    fs.writeFileSync(
      path.join(other, 'state.json'),
      JSON.stringify({ jobs: [{ ...job, cwd: repos[1], conversation_id: 'other' }] })
    );
    assert.equal(preview(selected).ok, true);
    // 另一条轨迹的同名任务有后继，不代表当前任务已被续问。
    const sibling = { ...job, cwd: repos[1], conversation_id: 'other' };
    fs.writeFileSync(
      path.join(other, 'state.json'),
      JSON.stringify({ jobs: [sibling, { ...sibling, id: 'other-child', continued_from: job.id }] })
    );
    assert.equal(preview(selected).method, 'cancel_continue');
    job.started_at = '2026-01-02T01:00:00.000Z';
    save();
    assert.equal(preview(selected, board).reason, 'stale_execution');
    job.workflow = { execution_seq: 1 };
    const first = steerExecutionId(job);
    job.workflow.execution_seq++;
    save();
    assert.equal(preview({ ...selected, executionId: first }, board).reason, 'stale_execution');
  }));

test('preview rejects unsafe launch, Flow, conflicting sessions', () =>
  fixture(({ repos, file, home, job, scope, request, options, save }) => {
    const original = { ...job };
    function rejects(patch, reason, others = []) {
      Object.assign(job, patch);
      save(others);
      const before = fs.readFileSync(file, 'utf8');
      const result = previewSteer(scope, request, options);
      assert.equal(result.reason, reason, JSON.stringify(result));
      assert.equal(result.ok, false);
      assert.equal(fs.readFileSync(file, 'utf8'), before);
      for (const key of Object.keys(patch)) delete job[key];
      Object.assign(job, original);
      return result;
    }
    for (const conversation_id of [null, ' ', '--bad', {}, 'a\nb'])
      rejects({ conversation_id }, 'missing_session');
    rejects({ target: 'flow' }, 'flow_managed');
    rejects({ workflow: { phase: 'waiting_approval' } }, 'waiting_approval');
    assert.equal(rejects({ flow_id: 'flow-1' }, 'flow_managed').parent_job_id, 'flow-1');
    rejects({ cwd: null }, 'cwd_unavailable');
    rejects({ cwd: repos[1] }, 'workspace_mismatch');
    rejects({ worktree_path: repos[1], worktree_branch: 'braid/other' }, 'worktree_mismatch');
    rejects({ permissions: null }, 'permission_denied');
    rejects({ readonly: 'false' }, 'permission_denied');
    rejects({ model: '   ' }, 'invalid_model');
    rejects({ effort: 'bad' }, 'invalid_model');
    rejects({ timeout: '0invalid' }, 'invalid_timeout');
    rejects({ target: 'missing' }, 'unsupported_target');
    rejects({ spec_file: path.join(home, 'unrelated.spec.json') }, 'cancel_unavailable');
    rejects({ cancel_requested_at: job.started_at }, 'cancel_pending');
    rejects({ status: 'canceled', cancel_requested_at: job.started_at }, 'cancel_pending');
    rejects({ status: 'canceled' }, 'cancel_pending');
    rejects({ status: 'error', reason: 'incomplete_teardown' }, 'cancel_pending');
    rejects({ worker_started_at: 'not-a-date' }, 'worker_unverified');
    rejects({}, 'session_busy', [{ ...job, id: 'busy' }]);
    rejects({}, 'session_busy', [
      { ...job, id: 'stopping', status: 'canceled', cancel_requested_at: job.started_at },
    ]);
    rejects(
      { status: 'canceled', pid: null, cancel_requested_at: job.started_at },
      'cancel_pending'
    );
    rejects({ started_at: null }, 'execution_unknown');
    const child = { ...job, status: 'done', id: 'next', continued_from: job.id };
    assert.equal(rejects({}, 'successor_exists', [child]).successor_job_id, 'next');
    for (const [state, expectedReason] of [
      ['unknown', 'worker_unverified'],
      ['reused', 'pid_reused'],
      ['exited', 'stale_execution'],
    ]) {
      options.probe = () => ({ state });
      rejects({}, expectedReason);
    }
    options.probe = () => ({ state: 'matched' });
    fs.writeFileSync(job.spec_file + '.cancel', job.started_at);
    rejects({}, 'cancel_pending');
    fs.unlinkSync(job.spec_file + '.cancel');
    const config = path.join(home, 'config.json');
    fs.writeFileSync(config, JSON.stringify({ agents: { codex: { enabled: false } } }));
    rejects({}, 'target_disabled');
    fs.writeFileSync(config, JSON.stringify({ permissions: 'restricted' }));
    rejects({ permissions: 'unrestricted' }, 'permission_denied');
    process.env.CODEX_BIN = path.join(home, 'missing');
    rejects({}, 'binary_unavailable');
    assert.equal(fs.existsSync(job.spec_file + '.cancel'), false);
  }));

test('registration reconfirms interruption and replays across entries after cwd loss', () =>
  fixture(({ file, job, scope, request, options, save }) => {
    job.cwd = path.join(job.cwd, 'subdir');
    fs.mkdirSync(job.cwd);
    save();
    const before = fs.readFileSync(file, 'utf8');
    const native = { verified: true, requestId: true, acknowledgement: true, receiptQuery: true };
    const first = previewSteer(scope, request, {
      ...options,
      capabilities: () => ({ nativeSteer: native }),
    });
    request.executionId = first.execution_id;
    request.trajectoryId = first.trajectory_id;
    const submit = (patch = {}) => registerSteer(scope, { ...request, ...patch }, options);
    assert.equal(submit().reason, 'interrupt_confirmation_required');
    assert.equal(fs.readFileSync(file, 'utf8'), before);
    request.confirmedWorkerId = previewSteer(scope, request, options).worker_id;
    const claim = submit();
    assert.equal(claim.claimed, true);
    assert.equal(claim.receipt.progress, 'registered');
    assert.equal(claim.receipt.operation_id, 'op-1');
    assert.equal(claim.receipt.execution_id, first.execution_id);
    assert.equal(claim.receipt.method, 'cancel_continue');
    assert.equal(claim.receipt.continued_job_id, null);
    assert.ok(Number.isFinite(Date.parse(claim.receipt.updated_at)));
    assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /private correction|original private text/);
    const after = fs.readFileSync(file, 'utf8');
    assert.equal(submit({ prompt: 'changed' }).reason, 'operation_conflict');
    assert.equal(submit({ operationId: 'op-2' }).reason, 'operation_busy');
    assert.equal(
      previewSteer(scope, { ...request, operationId: 'op-2' }, options).reason,
      'operation_busy'
    );
    fs.rmdirSync(job.cwd);
    const board = { ...scope, entry: 'workbench', host: 'codex', sessionId: 'owner' };
    const replay = registerSteer(board, request, options);
    assert.equal(replay.claimed, false);
    assert.deepEqual(replay.receipt, claim.receipt);
    const query = { ...request, prompt: undefined };
    assert.deepEqual(readSteerReceipt(board, query).receipt, claim.receipt);
    assert.deepEqual(
      readSteerReceipt(scope, { jobId: job.id, operationId: 'op-1' }).receipt,
      claim.receipt
    );
    assert.equal(readSteerReceipt({ ...board, sessionId: 'wrong' }, query).reason, 'forbidden');
    const misplaced = JSON.parse(after);
    misplaced.workspace_root = path.dirname(misplaced.workspace_root);
    fs.writeFileSync(file, JSON.stringify(misplaced));
    assert.equal(readSteerReceipt(board, query).reason, 'workspace_mismatch');
    assert.equal(registerSteer(board, request, options).reason, 'workspace_mismatch');
    fs.writeFileSync(file, after);
    assert.doesNotMatch(
      JSON.stringify(replay),
      /private correction|original private text|digest|thread-1|spec\.json|owner/
    );
    assert.equal(fs.readFileSync(file, 'utf8'), after);
    assert.equal(fs.existsSync(job.spec_file + '.cancel'), false);
  }));

test('native and finished claims only register, even on a same-ID race', () =>
  fixture(({ file, scope, request, options, job }) => {
    const jobsDir = path.dirname(job.spec_file);
    const files = fs.readdirSync(jobsDir);
    const nativeSteer = {
      verified: true,
      requestId: true,
      acknowledgement: true,
      receiptQuery: true,
    };
    options.capabilities = () => ({ nativeSteer, supportsResume: true });
    const plan = previewSteer(scope, request, options);
    request.executionId = plan.execution_id;
    let winner;
    const replay = registerSteer(scope, request, {
      ...options,
      probe(current) {
        winner = registerSteer(scope, request, options);
        return options.probe(current);
      },
    });
    assert.equal(winner.claimed, true);
    assert.equal(winner.receipt.method, 'native');
    assert.equal(replay.claimed, false);
    assert.deepEqual(replay.receipt, winner.receipt);
    const state = JSON.parse(fs.readFileSync(file));
    assert.equal(state.steer_receipts.length, 1);

    job.status = 'done';
    job.started_at = '2026-01-03T00:00:00.000Z';
    state.jobs = [job];
    fs.writeFileSync(file, JSON.stringify(state));
    request.executionId = steerExecutionId(job);
    const finished = registerSteer(scope, request, options);
    assert.equal(finished.claimed, true);
    assert.equal(finished.receipt.method, 'continue');
    assert.equal(finished.receipt.continued_job_id, null);
    assert.equal(readSteerReceipt(scope, request).receipt.method, 'continue');
    assert.equal(
      readSteerReceipt(scope, { ...request, executionId: plan.execution_id }).receipt.method,
      'native'
    );
    assert.equal(
      readSteerReceipt(scope, { ...request, executionId: undefined }).reason,
      'ambiguous_operation'
    );
    assert.equal(JSON.parse(fs.readFileSync(file)).jobs.length, 1);
    assert.deepEqual(fs.readdirSync(jobsDir), files);
  }));

test('registration rejects changed worker, parent, marker or competing claim', () =>
  fixture(({ file, job, scope, request, options, save }) => {
    const plan = previewSteer(scope, request, options);
    request.confirmedWorkerId = plan.worker_id;
    request.executionId = plan.execution_id;
    const race = (change) =>
      registerSteer(scope, request, {
        probe() {
          change();
          return { state: 'matched' };
        },
      });
    const original = structuredClone(job);
    for (const change of [
      () => {
        job.pid++;
      },
      () => {
        job.root_caller.session_id = 'other';
      },
      () => {
        job.readonly = false;
      },
      () => {
        job.started_at = '2026-02-02T00:00:00Z';
      },
    ]) {
      const result = race(() => {
        change();
        save();
      });
      assert.equal(result.reason, 'stale_execution');
      assert.equal(readSteerReceipt(scope, request).reason, 'receipt_not_found');
      Object.assign(job, structuredClone(original));
      save();
    }
    assert.equal(race(() => fs.writeFileSync(file, '{')).reason, 'state_unavailable');
    assert.equal(fs.readFileSync(file, 'utf8'), '{');
    save();
    const marker = job.spec_file + '.cancel';
    assert.equal(race(() => fs.writeFileSync(marker, job.started_at)).reason, 'cancel_pending');
    fs.unlinkSync(marker);
    const losing = race(() => {
      const winner = registerSteer(scope, { ...request, operationId: 'op-2' }, options);
      assert.equal(winner.claimed, true);
    });
    assert.equal(losing.reason, 'operation_busy');
    assert.equal(JSON.parse(fs.readFileSync(file)).steer_receipts.length, 1);
  }));

test('unverifiable legacy receipts and unreadable state do not authorize a new operation', () =>
  fixture(({ file, scope, request, options, job }) => {
    const initial = JSON.parse(fs.readFileSync(file));
    const row = {
      trajectory_id: path.basename(path.dirname(file)),
      job_id: job.id,
      operation_id: 'old',
      progress: 'unknown',
    };
    const plan = previewSteer(scope, request, options);
    request.executionId = plan.execution_id;
    request.confirmedWorkerId = plan.worker_id;
    for (const execution_id of [undefined, 'bad', { secret: 'private' }]) {
      initial.steer_receipts = [{ ...row, execution_id }];
      const before = JSON.stringify(initial);
      fs.writeFileSync(file, before);
      assert.equal(previewSteer(scope, request, options).reason, 'operation_unverified');
      assert.equal(registerSteer(scope, request, options).reason, 'operation_unverified');
      assert.equal(fs.readFileSync(file, 'utf8'), before);
    }
    fs.writeFileSync(file, '{');
    assert.equal(previewSteer(scope, request, options).reason, 'state_unavailable');
    assert.equal(fs.readFileSync(file, 'utf8'), '{');
  }));

test('failed state commit cannot claim an operation or expose the write error', (t) =>
  fixture(({ file, scope, request, options }) => {
    const plan = previewSteer(scope, request, options);
    request.executionId = plan.execution_id;
    request.confirmedWorkerId = plan.worker_id;
    const before = fs.readFileSync(file, 'utf8');
    const prevNodePath = process.env.BRAID_RUST_NODE_PATH;
    const write = fs.writeFileSync;
    const failure = t.mock.method(fs, 'writeFileSync', (name, ...args) => {
      if (name.startsWith(file + '.tmp-')) throw new Error('private write error');
      return write(name, ...args);
    });
    process.env.BRAID_RUST_NODE_PATH = path.join(path.dirname(file), 'missing-private.node');
    resetNativeCoreForTest();
    let failed;
    try {
      failed = registerSteer(scope, request, options);
    } finally {
      failure.mock.restore();
      if (prevNodePath === undefined) delete process.env.BRAID_RUST_NODE_PATH;
      else process.env.BRAID_RUST_NODE_PATH = prevNodePath;
      resetNativeCoreForTest();
    }
    assert.equal(failed.reason, 'state_unavailable');
    assert.doesNotMatch(
      JSON.stringify(failed),
      /private write error|private correction|original private text/
    );
    assert.equal(fs.readFileSync(file, 'utf8'), before);
    assert.equal(readSteerReceipt(scope, request).reason, 'receipt_not_found');
    assert.equal(registerSteer(scope, request, options).claimed, true);
  }));

test('only proven no-effect releases a claim', () =>
  fixture(({ file, scope, request, options }) => {
    const plan = previewSteer(scope, request, options);
    request.confirmedWorkerId = plan.worker_id;
    request.executionId = plan.execution_id;
    assert.equal(registerSteer(scope, request, options).claimed, true);
    const state = JSON.parse(fs.readFileSync(file));
    const row = state.steer_receipts[0];
    const next = { ...request, operationId: 'op-2' };
    const save = () => fs.writeFileSync(file, JSON.stringify(state));
    Object.assign(row, {
      progress: 'unknown',
      continued_job_id: 'reserved',
      reason: 'raw secret log',
      env: 'private',
    });
    save();
    assert.equal(registerSteer(scope, next, options).reason, 'operation_busy');
    const view = readSteerReceipt(scope, request);
    assert.doesNotMatch(JSON.stringify(view), /reserved|secret|private/);
    row.progress = 'continued';
    row.continued_job_id = 'verified-child';
    save();
    assert.equal(registerSteer(scope, next, options).successor_job_id, 'verified-child');
    row.progress = 'stopped';
    row.continued_job_id = null;
    save();
    assert.equal(registerSteer(scope, next, options).reason, 'operation_busy');
    row.no_effect = true;
    save();
    assert.equal(registerSteer(scope, next, options).claimed, true);
    const latest = JSON.parse(fs.readFileSync(file));
    latest.jobs[0].started_at = '2026-02-02T00:00:00Z';
    fs.writeFileSync(file, JSON.stringify(latest));
    assert.equal(readSteerReceipt(scope, next).receipt.execution_id, plan.execution_id);
    assert.equal(
      registerSteer(scope, { ...next, operationId: 'op-3' }, options).reason,
      'stale_execution'
    );
  }));

function fixture(run) {
  return withTempWorkspaces(2, async ({ repos, home }) => {
    const env = process.env;
    process.env = { ...env, BRAID_CONFIG_DIR: home, BRAID_CONFIG: '' };
    for (const [id, file] of Object.entries(FAKE_FILES))
      process.env[`${id.toUpperCase()}_BIN`] = file;
    try {
      const [root] = repos;
      const dir = workspaceTrajectoryDir(root);
      const file = path.join(dir, 'state.json');
      const born = '2026-01-02T00:00:00.000Z';
      const job = {
        id: 'codex-260102000000-abcdef',
        target: 'codex',
        status: 'running',
        cwd: root,
        readonly: true,
        permissions: 'restricted',
        conversation_id: 'thread-1',
        root_caller: { host: 'codex', session_id: 'owner' },
        started_at: born,
        pid: 12345,
        worker_identity: { pid: 12345, born },
        worker_started_at: born,
        spec_file: path.join(dir, 'jobs', 'codex-260102000000-abcdef.spec.json'),
      };
      fs.mkdirSync(path.dirname(job.spec_file), { recursive: true });
      fs.writeFileSync(
        job.spec_file,
        JSON.stringify({ id: job.id, prompt: 'original private text' })
      );
      const save = (others = []) =>
        fs.writeFileSync(file, JSON.stringify({ workspace_root: root, jobs: [job, ...others] }));
      save();
      const scope = { roots: [root], entry: 'cli', canSteer: true };
      const request = { jobId: job.id, prompt: 'private correction', operationId: 'op-1' };
      const options = {
        probe: createWorkerProbe({ kill() {}, table: () => [job.worker_identity] }),
      };
      return await run({ repos, home, file, job, scope, request, options, save });
    } finally {
      process.env = env;
    }
  });
}

test('managed worktree requires its original branch and matching name for all five targets', () =>
  fixture(({ job, scope, request, options }) => {
    const git = (cwd, ...args) => execFileSync('git', args, { cwd, windowsHide: true });
    git(
      job.cwd,
      '-c',
      'user.email=test@example.org',
      '-c',
      'user.name=Test',
      'commit',
      '--allow-empty',
      '-qm',
      'seed'
    );
    const wt = createManagedWorktree(job.cwd, { name: 'steer' });
    scope.roots = [wt.path];
    const dir = workspaceTrajectoryDir(wt.path);
    fs.mkdirSync(dir, { recursive: true });
    Object.assign(job, {
      status: 'done',
      cwd: wt.path,
      worktree_path: wt.path,
      worktree_branch: wt.branch,
      worktree_name: wt.name,
    });
    const plan = () => {
      fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({ jobs: [job] }));
      return previewSteer(scope, request, options);
    };
    for (const target of Object.keys(FAKE_FILES)) {
      job.target = target;
      assert.equal(plan().method, 'continue', target);
    }
    job.worktree_name = 'different';
    assert.equal(plan().reason, 'worktree_mismatch');
    job.worktree_name = wt.name;
    git(wt.path, 'switch', '--detach', '-q');
    assert.equal(plan().reason, 'worktree_mismatch');
  }));

test('steer preview distinguishes resume, verified native injection and continuation', () =>
  fixture(({ file, job, scope, request, options, save }) => {
    const before = fs.readFileSync(file, 'utf8');
    const preview = () => previewSteer(scope, request, options);
    const plan = preview();
    assert.equal(plan.method, 'cancel_continue');
    assert.equal(plan.interrupts, true);
    assert.equal(plan.trajectory_id, path.basename(path.dirname(file)));
    assert.equal(plan.job_id, job.id);
    assert.ok(plan.execution_id);
    assert.equal(plan.workspace, path.basename(job.cwd));
    assert.equal(fs.readFileSync(file, 'utf8'), before);
    assert.doesNotMatch(
      JSON.stringify(plan),
      /private correction|original private text|thread-1|spec\.json/
    );
    for (const target of Object.keys(FAKE_FILES)) {
      job.target = target;
      save();
      assert.equal(preview().method, 'cancel_continue', target);
    }
    options.capabilities = () => ({ supportsResume: false });
    assert.equal(preview().reason, 'resume_unsupported');
    const native = { verified: true, requestId: true, acknowledgement: true, receiptQuery: true };
    options.capabilities = () => ({ nativeSteer: native, supportsResume: false });
    assert.equal(preview().method, 'native');
    assert.equal(preview().interrupts, false);
    for (const key of Object.keys(native)) {
      options.capabilities = () => ({
        nativeSteer: { ...native, [key]: false },
        supportsResume: true,
      });
      assert.equal(preview().method, 'cancel_continue');
    }
    job.status = 'done';
    save();
    assert.equal(preview().method, 'continue');
    assert.equal(preview().interrupts, false);
    assert.equal(fs.existsSync(job.spec_file + '.cancel'), false);
  }));

function select({ scope, request, options }) {
  const plan = previewSteer(scope, request, options);
  assert.equal(plan.ok, true, JSON.stringify(plan));
  Object.assign(request, {
    trajectoryId: plan.trajectory_id,
    executionId: plan.execution_id,
    confirmedWorkerId: plan.worker_id,
  });
}

test('CLI steer interrupts once, preserves edits and replays by operation ID', () =>
  fixture(async ({ repos: [cwd], home, file, job }) => {
    fs.rmSync(file);
    fs.rmSync(job.spec_file);
    const git = (...args) =>
      execFileSync('git', args, { cwd, windowsHide: true, encoding: 'utf8' }).trim();
    git(
      '-c',
      'user.email=test@example.org',
      '-c',
      'user.name=Test',
      'commit',
      '--allow-empty',
      '-qm',
      'seed'
    );
    const run = (args, env) =>
      runBraidInHome(args, { cwd, home, env: { BRAID_NO_UPDATE_CHECK: '1', ...env } });
    const start = run(
      [
        'send',
        '--to',
        'codex',
        '--worktree',
        'correct',
        '--readonly',
        '--restricted',
        '--json',
        '--prompt',
        'start',
      ],
      { FAKE_CODEX_HANG: '1' }
    );
    assert.equal(start.code, 0, start.stderr);
    const { job_id: id, worktree_path: wtPath, worktree_branch: branch } = JSON.parse(start.stdout);
    const wt = { path: wtPath, branch };
    const edited = path.join(wt.path, 'uncommitted.txt');
    fs.writeFileSync(edited, 'keep me');
    const stateFile = path.join(workspaceTrajectoryDir(wt.path), 'state.json');
    const state = () => JSON.parse(fs.readFileSync(stateFile));
    try {
      const end = Date.now() + 20000;
      while (
        (!state().jobs[0].conversation_id || !state().jobs[0].target_identity) &&
        Date.now() < end
      )
        await delay(50);
      const source = state().jobs[0];
      assert.ok(source.conversation_id);
      assert.equal(source.branch, wt.branch);
      const args = ['steer', id, '--prompt', 'keep files', '--json'];
      const dry = run([...args, '--dry-run']);
      assert.equal(dry.code, 0, dry.stderr + dry.stdout);
      assert.equal(JSON.parse(dry.stdout).method, 'cancel_continue');
      assert.equal(state().steer_receipts, undefined);
      const out = run(args, {
        BRAID_CALLER_HOST: 'codex',
        BRAID_CALLER_SESSION_ID: 'unrelated-session',
        BRAID_PARENT_JOB_ID: 'unrelated-parent',
        BRAID_FLOW_ID: 'unrelated-flow',
      });
      assert.equal(out.code, 0, out.stderr + out.stdout);
      const { receipt } = JSON.parse(out.stdout);
      assert.ok(out.stderr.includes(receipt.operation_id));
      assert.equal(receipt.progress, 'continued');
      assert.equal(receipt.original_status, 'canceled');
      const query = run([
        'steer',
        id,
        '--receipt',
        '--operation-id',
        receipt.operation_id,
        '--json',
      ]);
      assert.deepEqual(JSON.parse(query.stdout).receipt, receipt);
      const replay = run([...args, '--operation-id', receipt.operation_id]);
      assert.equal(JSON.parse(replay.stdout).claimed, false);
      const waited = run(['wait', receipt.continued_job_id, '--timeout', '30s']);
      assert.equal(waited.code, 0, waited.stderr + waited.stdout);
      const { jobs, steer_receipts } = state();
      assert.equal(jobs.length, 2);
      assert.equal(steer_receipts.length, 1);
      const child = jobs[1];
      assert.equal(steer_receipts[0].reserved_job_id, child.id);
      assert.equal(child.steer_operation_id, receipt.operation_id);
      assert.equal(child.continued_from, id);
      assert.ok(Date.parse(receipt.exit_verified_at) <= Date.parse(child.started_at));
      assert.ok(Date.parse(jobs[0].finished_at) <= Date.parse(receipt.exit_verified_at));
      for (const key of [
        'conversation_id',
        'permissions',
        'readonly',
        'model',
        'effort',
        'cwd',
        'root_caller',
        'caller_host',
        'caller_session_id',
        'parent_job_id',
        'flow_id',
        'thread_id',
        'worktree_path',
        'worktree_name',
        'worktree_branch',
        'worktree_base_commit',
      ])
        assert.deepEqual(child[key], source[key]);
      assert.equal(fs.readFileSync(edited, 'utf8'), 'keep me');
      assert.equal(
        execFileSync('git', ['branch', '--show-current'], {
          cwd: wt.path,
          windowsHide: true,
          encoding: 'utf8',
        }).trim(),
        wt.branch
      );
    } finally {
      for (const item of state().jobs) if (item.status === 'running') run(['cancel', item.id]);
    }
  }));

test('native receipts: accept, reject, bounded query and late ACK never cancel or resume', () =>
  fixture(async (f) => {
    const { scope, request, options, file, job, save } = f;
    const nativeSteer = {
      verified: true,
      requestId: true,
      acknowledgement: true,
      receiptQuery: true,
    };
    options.capabilities = () => ({ nativeSteer, supportsResume: true });
    options.timeoutMs = 20;
    for (const mode of ['accepted', 'rejected', 'query', 'late', 'stale', 'unrelated']) {
      save();
      select(f);
      let reply;
      let sent = 0,
        queried = 0;
      options.native = {
        inject(key) {
          sent++;
          if (mode === 'accepted' || mode === 'rejected') return { ...key, status: mode };
          return new Promise((resolve) => {
            reply = () => resolve({ ...key, status: 'accepted' });
          });
        },
        query(key) {
          queried++;
          if (mode === 'query') return { ...key, status: 'accepted' };
          if (mode === 'unrelated') return { ...key, operationId: 'else', status: 'accepted' };
          return new Promise(() => {});
        },
      };
      const first = await executeSteer(scope, request, options);
      const expected =
        { accepted: 'injected', rejected: 'stopped', query: 'injected' }[mode] || 'unknown';
      assert.equal(first.receipt.progress, expected);
      assert.equal((await executeSteer(scope, request, options)).claimed, false);
      assert.equal(sent, 1);
      assert.equal(queried, ['accepted', 'rejected'].includes(mode) ? 0 : 1);
      if (mode === 'stale') {
        const state = JSON.parse(fs.readFileSync(file));
        state.jobs[0].started_at = '2026-02-01T01:00:00.000Z';
        fs.writeFileSync(file, JSON.stringify(state));
      }
      reply?.();
      await delay(0);
      const after = readSteerReceipt(scope, request).receipt;
      assert.equal(after.progress, mode === 'late' || mode === 'unrelated' ? 'injected' : expected);
      assert.equal(fs.existsSync(job.spec_file + '.cancel'), false);
      assert.equal(JSON.parse(fs.readFileSync(file)).jobs.length, 1);
    }
  }));

test('exit barrier checks workers, targets, sibling descendants and source drift', () =>
  fixture(async (f) => {
    const { scope, request, options, file, job, save, repos } = f;
    const sibling = workspaceTrajectoryDir(repos[1]);
    fs.mkdirSync(sibling, { recursive: true });
    scope.roots = repos;
    options.waitMs = 0;
    job.target_pid = 23456;
    for (const mode of [
      'matched',
      'unknown',
      'descendant',
      'target_missing',
      'target_mismatch',
      'cleanup_unconfirmed',
      'cleanup_changed',
      'target',
      'cwd',
      'session',
      'disabled',
      'unreadable',
    ]) {
      const child = {
        ...job,
        id: 'desc',
        parent_job_id: job.id,
        conversation_id: 'other',
        pid: 34567,
        worker_identity: { pid: 34567, born: job.started_at },
        status: 'canceled',
      };
      if (mode === 'cleanup_unconfirmed') child.tree_cleanup = { confirmed: false };
      if (mode === 'target_missing') {
        delete child.target_pid;
        child.execution_started_at = child.started_at;
      }
      if (mode === 'target_mismatch') child.target_identity = { pid: 45678, born: job.started_at };
      const otherFile = path.join(sibling, 'state.json');
      fs.writeFileSync(otherFile, JSON.stringify({ jobs: [child] }));
      // 已完成的历史轮次不再探测 PID。用取消后的轮次验证登记后退出屏障。
      job.status = 'canceled';
      save();
      options.probe = ({ pid }) => {
        if (!JSON.parse(fs.readFileSync(file)).steer_receipts) return { state: 'exited' };
        if (pid === job.pid && ['matched', 'unknown'].includes(mode)) return { state: mode };
        if (
          (pid === child.pid && mode === 'descendant') ||
          (pid === job.target_pid && mode === 'target')
        )
          return { state: 'matched' };
        return { state: 'exited' };
      };
      select(f);
      const before = options.probe;
      let changed = false;
      options.probe = (current) => {
        const state = JSON.parse(fs.readFileSync(file));
        if (mode === 'cleanup_changed' && state.steer_receipts?.[0].progress === 'verifying') {
          state.jobs[0].tree_cleanup = { confirmed: false };
          fs.writeFileSync(file, JSON.stringify(state));
        }
        if (!changed && state.steer_receipts) {
          changed = true;
          if (mode === 'cwd') state.jobs[0].cwd = repos[1];
          if (mode === 'session') state.jobs[0].conversation_id = 'swapped';
          if (mode === 'disabled')
            fs.writeFileSync(
              path.join(f.home, 'config.json'),
              JSON.stringify({ agents: { codex: { enabled: false } } })
            );
          if (mode === 'unreadable') fs.writeFileSync(otherFile, '{');
          fs.writeFileSync(file, JSON.stringify(state));
        }
        return before(current);
      };
      const out = await executeSteer(scope, request, options);
      if (out.receipt.continued_job_id)
        runBraidInHome(['wait', out.receipt.continued_job_id, '--timeout', '30s'], {
          cwd: job.cwd,
          home: f.home,
        });
      assert.equal(out.receipt.progress, 'stopped', mode);
      assert.equal(JSON.parse(fs.readFileSync(file)).jobs.length, 1);
      assert.equal(fs.existsSync(job.spec_file + '.cancel'), false);
      if (mode === 'disabled') fs.unlinkSync(path.join(f.home, 'config.json'));
    }
  }));

test('a sibling descendant appearing during the final exit probe blocks dispatch', () =>
  fixture(async (f) => {
    const { scope, request, options, job, file, save, repos, home } = f;
    job.status = 'canceled';
    options.probe = () => ({ state: 'exited' });
    save();
    scope.roots = repos;
    const sibling = workspaceTrajectoryDir(repos[1]);
    fs.mkdirSync(sibling, { recursive: true });
    select(f);
    options.probe = () => {
      const state = JSON.parse(fs.readFileSync(file));
      if (state.steer_receipts?.[0].progress === 'verifying') {
        const child = { id: 'late', parent_job_id: job.id, status: 'running' };
        fs.writeFileSync(path.join(sibling, 'state.json'), JSON.stringify({ jobs: [child] }));
      }
      return { state: 'exited' };
    };
    const { receipt } = await executeSteer(scope, request, options);
    if (receipt.continued_job_id)
      runBraidInHome(['wait', receipt.continued_job_id, '--timeout', '30s'], {
        cwd: job.cwd,
        home,
      });
    assert.equal(receipt.reason, 'descendant_changed', JSON.stringify(receipt));
    assert.equal(JSON.parse(fs.readFileSync(file)).steer_receipts[0].reserved_job_id, undefined);
  }));

test('cancel failure and timeout block follow-ups and repeat signals', () =>
  fixture(async (f) => {
    const { scope, request, options, file, job, save } = f;
    options.platform = 'win32';
    options.waitMs = 0;
    select(f);
    const original = options.probe;
    let probes = 0;
    options.probe = (current) => (++probes === 3 ? { state: 'unknown' } : original(current));
    assert.equal((await executeSteer(scope, request, options)).receipt.reason, 'cancel_failed');
    assert.equal(fs.existsSync(job.spec_file + '.cancel'), false);
    save();
    options.probe = original;
    const pending = await executeSteer(scope, request, options);
    assert.equal(pending.receipt.reason, 'exit_unverified');
    const marker = job.spec_file + '.cancel';
    const stamp = fs.statSync(marker).mtimeMs;
    const state = JSON.parse(fs.readFileSync(file));
    state.jobs[0].status = 'canceled';
    fs.writeFileSync(file, JSON.stringify(state));
    assert.equal((await executeSteer(scope, request, options)).claimed, false);
    assert.equal(fs.statSync(marker).mtimeMs, stamp);
    assert.throws(
      () => dispatchContinue({ cwd: job.cwd, id: job.id, prompt: 'other' }),
      /already claimed/
    );
    assert.equal(JSON.parse(fs.readFileSync(file)).jobs.length, 1);
  }));

test('natural completion between selection and registration continues without cancellation', () =>
  fixture(async (f) => {
    const { scope, request, options, job, save, file, home } = f;
    select(f);
    options.probe = () => {
      if (job.status === 'running') {
        job.status = 'done';
        job.finished_at = new Date().toISOString();
        save();
        return { state: 'matched' };
      }
      return { state: 'exited' };
    };
    const result = await executeSteer(scope, request, options);
    const child = result.receipt?.continued_job_id;
    if (child) runBraidInHome(['wait', child, '--timeout', '30s'], { cwd: job.cwd, home });
    assert.equal(result.receipt?.progress, 'continued', JSON.stringify(result));
    assert.equal(result.receipt.method, 'continue');
    assert.equal(result.receipt.original_status, 'done');
    assert.equal(fs.existsSync(job.spec_file + '.cancel'), false);
    assert.equal(JSON.parse(fs.readFileSync(file)).jobs.length, 2);
  }));

test('natural completion races the marker; control and CLI share one successor', () =>
  fixture(async (f) => {
    const { scope, request, options, file, job, home } = f;
    const run = (args) => runBraidInHome(args, { cwd: job.cwd, home });
    options.platform = 'win32';
    select(f);
    const marker = job.spec_file + '.cancel';
    let killed = 0;
    options.kill = () => killed++;
    options.probe = () => {
      if (!fs.existsSync(marker)) return { state: 'matched' };
      const state = JSON.parse(fs.readFileSync(file));
      if (state.jobs[0].status === 'running') {
        state.jobs[0].status = 'done';
        state.jobs[0].finished_at = new Date().toISOString();
        fs.writeFileSync(file, JSON.stringify(state));
      }
      return { state: 'reused' };
    };
    const action = {
      action: 'steer',
      workspace: job.cwd,
      sessionId: 'owner',
      currentHost: 'codex',
      payload: request,
    };
    assert.equal((await executeControlAction(action)).status, 403);
    action.steerAccess = { canSteer: true };
    const first = executeSteer(scope, request, options);
    const other = await executeControlAction(action);
    assert.equal(other.body.claimed, false);
    const out = await first;
    try {
      assert.equal(out.receipt.original_status, 'done', JSON.stringify(out));
      assert.equal(out.receipt.progress, 'continued');
      assert.equal(killed, 0);
      assert.deepEqual(
        (
          await executeControlAction({
            ...action,
            action: 'steer:receipt',
            payload: { ...request, prompt: undefined },
          })
        ).body.receipt,
        out.receipt
      );
      assert.equal((await executeControlAction({ ...action, sessionId: 'other' })).status, 403);
      assert.equal(JSON.parse(fs.readFileSync(file)).jobs.length, 2);
    } finally {
      if (out.receipt.continued_job_id)
        run(['wait', out.receipt.continued_job_id, '--timeout', '30s']);
    }
  }));

test('interrupted cancellation never borrows exit evidence from a replacement worker', () =>
  fixture(async (f) => {
    const { scope, request, options, job, file } = f;
    select(f);
    registerSteer(scope, request, options);
    const state = JSON.parse(fs.readFileSync(file));
    Object.assign(state.steer_receipts[0], { progress: 'waiting_exit', dispatcher_pid: -1 });
    fs.writeFileSync(job.spec_file + '.cancel', job.started_at);
    fs.writeFileSync(file, JSON.stringify(state));
    const first = readSteerReceipt(scope, request).receipt;
    assert.equal(first.reason, 'dispatcher_interrupted');
    assert.equal(first.cancel_requested, true);
    assert.equal(first.exit_verified, false);
    assert.equal(first.original_status, 'running');
    Object.assign(state.jobs[0], { pid: null, worker_identity: null, status: 'done' });
    const raw = JSON.stringify(state);
    fs.writeFileSync(file, raw);
    const replay = await executeSteer(scope, request, options);
    assert.equal(replay.claimed, false);
    assert.equal(replay.receipt.progress, 'unknown');
    assert.equal(replay.receipt.original_status, undefined);
    assert.equal(replay.receipt.cancel_requested, undefined);
    assert.equal(replay.receipt.exit_verified, undefined);
    assert.equal(fs.readFileSync(file, 'utf8'), raw);
  }));

test('interrupted reservations are read-only, require a matching child, and never redispatch', () =>
  fixture(async (f) => {
    const { scope, request, options, file, job, save } = f;
    job.status = 'done';
    options.probe = () => ({ state: 'exited' });
    save();
    select(f);
    registerSteer(scope, request, options);
    const state = JSON.parse(fs.readFileSync(file));
    const row = state.steer_receipts[0];
    row.dispatcher_pid = -1;
    const check = async (progress, reason) => {
      const raw = JSON.stringify(state);
      fs.writeFileSync(file, raw);
      const view = readSteerReceipt(scope, request);
      assert.equal(view.receipt.progress, progress);
      assert.equal(view.receipt.reason, reason);
      assert.deepEqual(await executeSteer(scope, request, options), view);
      assert.equal(fs.readFileSync(file, 'utf8'), raw);
      return view.receipt;
    };
    await check('unknown', 'dispatcher_interrupted');
    Object.assign(row, { progress: 'verifying', reserved_job_id: 'reserved' });
    const unknown = await check('unknown', 'launch_unverified');
    assert.equal(unknown.continued_job_id, null);
    assert.equal(unknown.launch_evidence, 'unverified');
    fs.writeFileSync(
      path.join(path.dirname(job.spec_file), 'reserved.spec.json'),
      JSON.stringify({
        id: 'reserved',
        continued_from: job.id,
        steer_execution_id: request.executionId,
        steer_operation_id: request.operationId,
        prompt: 'sensitive',
      })
    );
    const specOnly = await check('unknown', 'launch_unverified');
    assert.equal(specOnly.launch_evidence, 'spec_only');
    assert.doesNotMatch(JSON.stringify(specOnly), /sensitive|reserved/);
    const log = path.join(path.dirname(job.spec_file), 'reserved.log');
    fs.writeFileSync(log, '[braid] worker started unrelated pid=9876\n');
    assert.equal((await check('unknown', 'launch_unverified')).launch_evidence, 'spec_only');
    fs.appendFileSync(log, '[braid] worker started reserved pid=9876\nsensitive\n');
    const started = await check('unknown', 'launch_unverified');
    assert.equal(started.launch_evidence, 'worker_started');
    assert.equal(started.continued_job_id, null);
    // Omit execution_id (random SHA-256 hex) so a coincidental '9876' substring never flakes.
    assert.doesNotMatch(
      JSON.stringify({ ...started, execution_id: undefined }),
      /sensitive|reserved|9876/
    );
    assert.equal(
      (await executeSteer(scope, { ...request, operationId: 'new' }, options)).reason,
      'operation_busy'
    );
    const child = {
      ...job,
      id: 'reserved',
      continued_from: job.id,
      steer_execution_id: request.executionId,
      steer_operation_id: 'wrong',
    };
    state.jobs.push(child);
    await check('unknown', 'launch_unverified');
    child.steer_operation_id = request.operationId;
    assert.equal((await check('continued', null)).continued_job_id, child.id);
    state.jobs[0].started_at = '2026-05-01T00:00:00.000Z';
    await check('continued', null);
  }));

test('ordinary continuation wins before spawn and blocks steering', (t) =>
  fixture(async (f) => {
    const { scope, request, options, file, job, save, home } = f;
    job.status = 'done';
    save();
    select(f);
    const write = fs.writeFileSync;
    let race;
    const spy = t.mock.method(fs, 'writeFileSync', (name, ...args) => {
      if (name.endsWith('.spec.json') && name !== job.spec_file)
        race = registerSteer(scope, request, options);
      return write(name, ...args);
    });
    const { record } = dispatchContinue({ id: job.id, cwd: job.cwd, prompt: 'ordinary' });
    spy.mock.restore();
    try {
      assert.equal(race.reason, 'operation_busy');
      const after = await executeSteer(scope, request, options);
      assert.equal(after.successor_job_id, record.id);
      assert.equal(JSON.parse(fs.readFileSync(file)).pending_followups, undefined);
    } finally {
      runBraidInHome(['wait', record.id, '--timeout', '30s'], { cwd: job.cwd, home });
    }
  }));

test('pre-spawn reservation survives spec failure; no second launch or restart', (t) =>
  fixture(async (f) => {
    const { scope, request, options, file, job, save } = f;
    job.status = 'done';
    save();
    fs.writeFileSync(job.spec_file, JSON.stringify(job));
    options.probe = () => ({ state: 'exited' });
    select(f);
    const write = fs.writeFileSync;
    let attempts = 0;
    const spy = t.mock.method(fs, 'writeFileSync', (name, ...args) => {
      if (name.endsWith('.spec.json') && name !== job.spec_file) {
        const row = JSON.parse(fs.readFileSync(file)).steer_receipts[0];
        if (row.reserved_job_id === JSON.parse(args[0]).id) attempts++;
        throw new Error('private failure');
      }
      return write(name, ...args);
    });
    const out = await executeSteer(scope, request, options);
    spy.mock.restore();
    assert.equal(attempts, 1);
    assert.equal(out.receipt.progress, 'unknown');
    assert.equal(out.receipt.continued_job_id, null);
    assert.equal((await executeSteer(scope, request, options)).claimed, false);
    assert.throws(() => dispatchRestart({ id: job.id, cwd: job.cwd }), /already claimed/);
    assert.equal(JSON.parse(fs.readFileSync(file)).jobs.length, 1);
  }));

test('finished job: concurrent CLI submissions link exactly one continuation without cancel', () =>
  fixture(async ({ file, job, home }) => {
    const cwd = job.cwd;
    fs.rmSync(file);
    const release = path.join(home, 'release');
    const start = runBraidInHome(['send', '--to', 'codex', '--prompt', 'finished'], {
      cwd,
      home,
      env: { BRAID_NO_UPDATE_CHECK: '1', FAKE_CODEX_RELEASE_FILE: release },
    });
    assert.equal(start.code, 0, start.stderr);
    const state = () => JSON.parse(fs.readFileSync(file));
    // 让进程表先采到目标身份；过快结束的假驱动不能提供进程树退出证据。
    const deadline = Date.now() + 15000;
    while (
      !state().jobs[0].target_identity &&
      state().jobs[0].status === 'running' &&
      Date.now() < deadline
    )
      await delay(50);
    fs.writeFileSync(release, 'ready');
    const done = runBraidInHome(['wait', state().jobs[0].id, '--timeout', '30s'], { cwd, home });
    assert.equal(done.code, 0, done.stderr);
    const source = state().jobs.at(-1);
    assert.equal(source.status, 'done');
    const args = [
      BRAID_BIN,
      'steer',
      source.id,
      '--prompt',
      'same',
      '--json',
      '--operation-id',
      'double-click',
    ];
    const submit = async () => {
      try {
        return (await promisify(execFile)(process.execPath, args, { cwd, windowsHide: true }))
          .stdout;
      } catch (err) {
        if (err.code === 2) return err.stdout;
        throw err;
      }
    };
    try {
      const replies = (await Promise.all([submit(), submit(), submit()])).map((out) =>
        JSON.parse(out)
      );
      assert.equal(replies.filter((result) => result.claimed).length, 1);
      const receipt = replies.find((result) => result.claimed).receipt;
      assert.equal(receipt.method, 'continue');
      assert.equal(receipt.progress, 'continued');
      const children = state().jobs.filter((item) => item.continued_from === source.id);
      assert.equal(children.length, 1);
      assert.equal(children[0].id, receipt.continued_job_id);
      assert.equal(fs.existsSync(source.spec_file + '.cancel'), false);
      assert.equal(state().steer_receipts.length, 1);
    } finally {
      for (const child of state().jobs.filter((item) => item.continued_from === source.id))
        runBraidInHome(['wait', child.id, '--timeout', '30s'], { cwd, home });
    }
  }));

test('a completed job cannot resume on a different recorded branch', () =>
  fixture(async (f) => {
    const { scope, request, options, job, save, file, home } = f;
    job.status = 'done';
    job.branch = 'original';
    save();
    request.executionId = steerExecutionId(job);
    options.probe = () => ({ state: 'exited' });
    const result = await executeSteer(scope, request, options);
    const child = result.receipt?.continued_job_id;
    if (child) runBraidInHome(['wait', child, '--timeout', '30s'], { cwd: job.cwd, home });
    assert.equal(result.reason, 'branch_changed', JSON.stringify(result));
    assert.equal(JSON.parse(fs.readFileSync(file)).steer_receipts, undefined);
  }));

test('branch change during controlled exit stops before reservation', () =>
  fixture(async (f) => {
    const { scope, request, options, job, file } = f;
    const git = (...args) => execFileSync('git', args, { cwd: job.cwd, windowsHide: true });
    git(
      '-c',
      'user.email=test@example.org',
      '-c',
      'user.name=Test',
      'commit',
      '--allow-empty',
      '-qm',
      'seed'
    );
    select(f);
    options.platform = 'win32';
    options.probe = () => {
      if (!fs.existsSync(job.spec_file + '.cancel')) return { state: 'matched' };
      const state = JSON.parse(fs.readFileSync(file));
      if (state.jobs[0].status === 'running') {
        git('switch', '-q', '-c', 'other');
        state.jobs[0].status = 'canceled';
        fs.writeFileSync(file, JSON.stringify(state));
      }
      return { state: 'exited' };
    };
    const out = await executeSteer(scope, request, options);
    assert.equal(out.receipt.reason, 'branch_changed');
    const state = JSON.parse(fs.readFileSync(file));
    assert.equal(state.steer_receipts[0].reserved_job_id, undefined);
    assert.equal(state.jobs.length, 1);
  }));

test('interruption after spawn leaves spec evidence but cannot launch a second worker', (t) =>
  fixture(async (f) => {
    const { scope, request, options, job, save, file } = f;
    job.status = 'done';
    save();
    options.probe = () => ({ state: 'exited' });
    select(f);
    process.env.BRAID_CALLER_HOST = 'dsh';
    process.env.BRAID_CALLER_SESSION_ID = 'unrelated-session';
    process.env.BRAID_PARENT_JOB_ID = 'unrelated-parent';
    process.env.BRAID_FLOW_ID = 'unrelated-flow';
    const spawn = cp.spawn;
    const write = fs.writeFileSync;
    const realpath = fs.realpathSync;
    const prevNodePath = process.env.BRAID_RUST_NODE_PATH;
    let launches = 0;
    let interrupted = false;
    const restoreNodePath = () => {
      if (!interrupted) return;
      interrupted = false;
      if (prevNodePath === undefined) delete process.env.BRAID_RUST_NODE_PATH;
      else process.env.BRAID_RUST_NODE_PATH = prevNodePath;
      resetNativeCoreForTest();
    };
    const worker = t.mock.method(cp, 'spawn', (cmd, args, opts) => {
      if (!opts?.detached || !args.includes('_worker')) return spawn(cmd, args, opts);
      launches++;
      interrupted = true;
      process.env.BRAID_RUST_NODE_PATH = path.join(path.dirname(file), 'interrupted-commit.node');
      resetNativeCoreForTest();
      return { pid: 34567, unref() {} };
    });
    const fail = t.mock.method(fs, 'writeFileSync', (name, ...args) => {
      if (launches && name.startsWith(file + '.tmp-') && JSON.parse(args[0]).jobs.length > 1)
        throw new Error('interrupted child commit');
      return write(name, ...args);
    });
    const restoreAfterCommitFail = t.mock.method(fs, 'realpathSync', (target, ...args) => {
      if (interrupted && String(target).endsWith('interrupted-commit.node')) {
        restoreNodePath();
        throw Object.assign(new Error('interrupted child commit'), { code: 'ENOENT' });
      }
      return realpath(target, ...args);
    });
    syncBuiltinESMExports();
    try {
      const out = await executeSteer(scope, request, options);
      restoreNodePath();
      assert.equal(out.receipt.progress, 'unknown');
      const replay = await executeSteer(scope, request, options);
      assert.equal(replay.receipt.launch_evidence, 'spec_only');
      assert.equal(replay.receipt.continued_job_id, null);
      assert.equal(launches, 1);
      const state = JSON.parse(fs.readFileSync(file));
      assert.equal(state.jobs.length, 1);
      const id = state.steer_receipts[0].reserved_job_id;
      const spec = JSON.parse(
        fs.readFileSync(path.join(path.dirname(job.spec_file), id + '.spec.json'))
      );
      assert.deepEqual(spec.root_caller, job.root_caller);
      assert.doesNotMatch(JSON.stringify(spec), /unrelated-/);
    } finally {
      restoreNodePath();
      restoreAfterCommitFail.mock.restore();
      fail.mock.restore();
      worker.mock.restore();
      syncBuiltinESMExports();
    }
  }));

test('P1/P4/P6: flag after --prompt rejected, no-effect cancel releases lock, grok max', () =>
  fixture(async (f) => {
    assert.throws(
      () => parseCliArgs(['steer', 'job-1', '--prompt', '--dry-run', '--json']),
      /--prompt requires a value/u
    );
    const { scope, request, options, job, save, file } = f;
    job.target = 'grok';
    job.effort = 'max';
    job.model = 'grok-4.7';
    save();
    process.env.GROK_BIN = FAKE_FILES.grok;
    const grokPreview = previewSteer(scope, request, options);
    assert.equal(grokPreview.ok, true, JSON.stringify(grokPreview));

    job.target = 'codex';
    job.effort = 'high';
    job.model = 'gpt-6.2-sol';
    save();
    options.platform = 'win32';
    options.waitMs = 0;
    select(f);
    const original = options.probe;
    let probes = 0;
    options.probe = (current) => (++probes === 3 ? { state: 'unknown' } : original(current));
    const failed = await executeSteer(scope, request, options);
    assert.equal(failed.receipt.reason, 'cancel_failed');
    assert.equal(failed.receipt.can_retry, true);
    assert.equal(fs.existsSync(job.spec_file + '.cancel'), false);
    // 无副作用的取消失败必须释放占用，不再永久锁死新操作或后续续问。
    options.probe = original;
    const retryPreview = previewSteer(
      scope,
      { ...request, operationId: 'op-retry-after-cancel' },
      options
    );
    assert.equal(retryPreview.ok, true, JSON.stringify(retryPreview));
    assert.equal(JSON.parse(fs.readFileSync(file)).jobs.length, 1);
  }));

test('P3: DSH session isolation is pinned to the original job across config drift', () =>
  fixture(({ repos, home, job, scope, request, options, save }) => {
    const repo = repos[0];
    const dshHome = path.join(home, 'dsh-legacy-home');
    process.env.DSH_HOME = dshHome;
    assert.equal(resolveDshSessionIsolation({ workspace: repo, isolateSessions: true }), true);
    assert.equal(resolveDshSessionIsolation({ workspace: repo, isolateSessions: false }), false);
    const prevEnv = process.env.BRAID_DSH_ISOLATE_SESSIONS;
    process.env.BRAID_DSH_ISOLATE_SESSIONS = '0';
    try {
      assert.equal(resolveDshSessionIsolation({ workspace: repo }), false);
      assert.equal(resolveDshSessionIsolation({ workspace: repo, isolateSessions: true }), true);
      const patch = writeDshModelPatchFile({
        workspace: repo,
        conversationId: 'dsh-conv-pinned',
        isolateSessions: true,
      });
      assert.ok(patch);
      const body = JSON.parse(fs.readFileSync(patch, 'utf8'));
      assert.ok(body.some((entry) => entry.id === 'session-persistence-jsonl'));

      // Unpinned legacy session present only in isolated store stays isolated even when env=0.
      const isoSessions = path.join(braidDshSessionsDir(), 'sessions');
      const legSessions = path.join(dshHome, 'sessions');
      fs.mkdirSync(isoSessions, { recursive: true });
      fs.mkdirSync(legSessions, { recursive: true });
      fs.writeFileSync(path.join(isoSessions, 'legacy-iso-only.jsonl'), '{}\n');
      assert.equal(dshSessionStoreStatus('legacy-iso-only'), 'isolated');
      assert.equal(
        resolveDshSessionIsolation({ workspace: repo, conversationId: 'legacy-iso-only' }),
        true
      );
      fs.writeFileSync(path.join(legSessions, 'legacy-old-only.jsonl'), '{}\n');
      assert.equal(dshSessionStoreStatus('legacy-old-only'), 'legacy');
      assert.equal(
        resolveDshSessionIsolation({ workspace: repo, conversationId: 'legacy-old-only' }),
        false
      );

      // Legacy DSH steer without dsh_session_isolated fails closed when both stores collide.
      job.target = 'dsh';
      job.model = 'v4.1-flash';
      job.effort = 'high';
      delete job.dsh_session_isolated;
      fs.writeFileSync(path.join(isoSessions, 'legacy-both.jsonl'), '{}\n');
      fs.writeFileSync(path.join(legSessions, 'legacy-both.jsonl'), '{}\n');
      job.conversation_id = 'legacy-both';
      save();
      assert.equal(dshSessionStoreStatus('legacy-both'), 'ambiguous');
      assert.throws(
        () => resolveDshSessionIsolation({ conversationId: 'legacy-both' }),
        /ambiguous/
      );
      for (const isolateSessions of [true, false])
        assert.equal(
          resolveDshSessionIsolation({ conversationId: 'legacy-both', isolateSessions }),
          isolateSessions
        );
      assert.equal(previewSteer(scope, request, options).reason, 'missing_session');

      job.conversation_id = 'legacy-iso-only';
      save();
      assert.equal(previewSteer(scope, request, options).ok, true);
    } finally {
      if (prevEnv === undefined) delete process.env.BRAID_DSH_ISOLATE_SESSIONS;
      else process.env.BRAID_DSH_ISOLATE_SESSIONS = prevEnv;
      assert.ok(home);
    }
  }));

test('executeSteer exit wait throttles async OS probes and performs a fresh verify pass', () =>
  fixture(async ({ file, job, scope, request, save }) => {
    job.status = 'running';
    save();
    let clock = 1000;
    let alive = true;
    let tableCalls = 0;
    const result = await executeSteer(
      scope,
      {
        ...request,
        trajectoryId: path.basename(path.dirname(file)),
        executionId: steerExecutionId(job),
        confirmedWorkerId: previewSteer(scope, request, {
          probe: createWorkerProbe({ kill() {}, table: () => [job.worker_identity] }),
        }).worker_id,
      },
      {
        platform: 'win32',
        waitMs: 1500,
        recheckMs: 1000,
        now: () => clock,
        sleep: async (ms) => {
          clock += ms;
          if (clock >= 2100 && alive) {
            alive = false;
            const state = JSON.parse(fs.readFileSync(file, 'utf8'));
            state.jobs[0].status = 'canceled';
            state.jobs[0].finished_at = new Date().toISOString();
            fs.writeFileSync(file, JSON.stringify(state));
          }
        },
        kill(pid, sig) {
          assert.equal(sig, 0);
          if (!alive) throw Object.assign(new Error('gone'), { code: 'ESRCH' });
        },
        tableAsync: async () => {
          tableCalls++;
          return [job.worker_identity];
        },
      }
    );
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.receipt.progress, 'continued');
    assert.equal(tableCalls, 2, `expected 2 throttled async probes, got ${tableCalls}`);
  }));

test('recoverReceipt verifies dispatcher identity against PID reuse without leaking fields', () =>
  fixture((f) => {
    const { scope, request, options, file, job, save } = f;
    job.status = 'done';
    options.probe = () => ({ state: 'exited' });
    save();
    select(f);
    const claim = registerSteer(scope, request, options);
    assert.equal(claim.claimed, true);
    assert.doesNotMatch(
      JSON.stringify(claim),
      /dispatcher_pid|dispatcher_started_at|dispatcher_identity/
    );

    const state = JSON.parse(fs.readFileSync(file, 'utf8'));
    const row = state.steer_receipts[0];
    assert.equal(row.dispatcher_pid, process.pid);
    assert.ok(Number.isFinite(Date.parse(row.dispatcher_started_at)));
    assert.equal(row.dispatcher_identity?.pid, process.pid);
    assert.equal(typeof row.dispatcher_identity?.born, 'string');

    // 活着的当前派发者身份匹配时保持活跃，且回执投影不泄露内部字段。
    const active = readSteerReceipt(scope, request);
    assert.equal(active.receipt.progress, 'registered');
    assert.equal(active.receipt.reason, null);
    assert.doesNotMatch(
      JSON.stringify(active),
      /dispatcher_pid|dispatcher_started_at|dispatcher_identity/
    );

    // 模拟活 PID 被复用：创建时间陈旧时恢复为 unknown，并保留只读属性。
    const writeAndRead = () => {
      const raw = JSON.stringify(state);
      fs.writeFileSync(file, raw);
      const view = readSteerReceipt(scope, request);
      assert.equal(fs.readFileSync(file, 'utf8'), raw);
      assert.doesNotMatch(
        JSON.stringify(view),
        /dispatcher_pid|dispatcher_started_at|dispatcher_identity|2020-01-01/
      );
      return view.receipt;
    };

    row.progress = 'waiting_exit';
    row.dispatcher_pid = process.pid;
    row.dispatcher_identity = { pid: process.pid, born: '2020-01-01T00:00:00.000Z' };
    const reused = writeAndRead();
    assert.equal(reused.progress, 'unknown');
    assert.equal(reused.reason, 'dispatcher_interrupted');

    row.progress = 'verifying';
    row.reserved_job_id = 'reserved-reused';
    const reusedReserved = writeAndRead();
    assert.equal(reusedReserved.progress, 'unknown');
    assert.equal(reusedReserved.reason, 'launch_unverified');
    assert.equal(reusedReserved.launch_evidence, 'unverified');

    // 无 dispatcher_identity 时仍可凭陈旧 dispatcher_started_at 识别 PID 复用。
    delete row.reserved_job_id;
    delete row.dispatcher_identity;
    row.progress = 'registered';
    row.dispatcher_started_at = '2020-01-01T00:00:00.000Z';
    const staleStarted = writeAndRead();
    assert.equal(staleStarted.progress, 'unknown');
    assert.equal(staleStarted.reason, 'dispatcher_interrupted');

    // 仅含 dispatcher_pid 的旧版回执保持兼容行为。
    delete row.dispatcher_started_at;
    row.dispatcher_pid = process.pid;
    const legacyLive = writeAndRead();
    assert.equal(legacyLive.progress, 'registered');
    assert.equal(legacyLive.reason, null);

    row.dispatcher_pid = -1;
    const legacyDead = writeAndRead();
    assert.equal(legacyDead.progress, 'unknown');
    assert.equal(legacyDead.reason, 'dispatcher_interrupted');

    row.reserved_job_id = 'reserved-legacy';
    const legacyDeadReserved = writeAndRead();
    assert.equal(legacyDeadReserved.progress, 'unknown');
    assert.equal(legacyDeadReserved.reason, 'launch_unverified');
  }));

test('dispatchContinue fails closed on ambiguous legacy DSH session and honors pinned flag', () =>
  fixture(({ home, job, file, save }) => {
    const prevDshHome = process.env.DSH_HOME;
    const dshHome = path.join(home, 'dsh-continue-home');
    process.env.DSH_HOME = dshHome;
    try {
      const isoSessions = path.join(braidDshSessionsDir(), 'sessions');
      const legSessions = path.join(dshHome, 'sessions');
      fs.mkdirSync(isoSessions, { recursive: true });
      fs.mkdirSync(legSessions, { recursive: true });
      fs.writeFileSync(path.join(isoSessions, 'legacy-ambig-cont.jsonl'), '{}\n');
      fs.writeFileSync(path.join(legSessions, 'legacy-ambig-cont.jsonl'), '{}\n');

      job.target = 'dsh';
      job.status = 'done';
      job.pid = -1;
      job.conversation_id = 'legacy-ambig-cont';
      delete job.dsh_session_isolated;
      save();

      assert.throws(
        () => dispatchContinue({ id: job.id, cwd: job.cwd, prompt: 'continue' }),
        /ambiguous legacy DSH session/i
      );
      const result = continueJobFromControl({
        workspace: job.cwd,
        payload: { id: job.id, prompt: 'continue' },
      });
      assert.equal(result.ok, false);
      assert.match(result.body.error, /ambiguous legacy DSH session/i);
      assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).jobs.length, 1);

      // 显式固定 dsh_session_isolated 后不再被旧版歧义检查阻断。
      job.dsh_session_isolated = true;
      save();
      const { record } = dispatchContinue({ id: job.id, cwd: job.cwd, prompt: 'continue' });
      try {
        assert.equal(record.continued_from, job.id);
        assert.equal(record.dsh_session_isolated, true);
      } finally {
        runBraidInHome(['wait', record.id, '--timeout', '30s'], { cwd: job.cwd, home });
      }
    } finally {
      if (prevDshHome === undefined) delete process.env.DSH_HOME;
      else process.env.DSH_HOME = prevDshHome;
    }
  }));

test('executeSteer probes same-conversation siblings and normalizes scope roots', () =>
  fixture(async ({ file, job, scope, request, save, home }) => {
    const born = job.started_at;
    job.status = 'done';
    job.pid = 55551;
    job.worker_identity = { pid: 55551, born };
    const sibling = {
      ...job,
      id: 'codex-260102000001-sibling',
      status: 'canceled',
      cancel_requested_at: born,
      pid: 55552,
      worker_identity: { pid: 55552, born },
    };
    save([sibling]);
    // 非规范尾部路径分隔符应通过 isSameDirPath 匹配，而非误报 family_changed。
    scope.roots = [job.cwd + path.sep];

    let tableCalls = 0;
    const result = await executeSteer(
      scope,
      {
        ...request,
        trajectoryId: path.basename(path.dirname(file)),
        executionId: steerExecutionId(job),
      },
      {
        waitMs: 500,
        kill(pid) {
          if (pid === job.pid) throw Object.assign(new Error('gone'), { code: 'ESRCH' });
        },
        tableAsync: async () => {
          tableCalls++;
          return [{ pid: sibling.pid, born: '2026-01-03T00:00:00.000Z' }];
        },
      }
    );
    try {
      assert.equal(result.ok, true, JSON.stringify(result));
      assert.equal(result.receipt.progress, 'continued');
      assert.ok(tableCalls >= 1, `expected async probe for sibling, got ${tableCalls}`);
    } finally {
      if (result.receipt?.continued_job_id) {
        runBraidInHome(['wait', result.receipt.continued_job_id, '--timeout', '30s'], {
          cwd: job.cwd,
          home,
        });
      }
    }
  }));
