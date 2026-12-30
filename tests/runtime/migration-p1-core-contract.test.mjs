import assert from 'node:assert/strict';
import { channel } from 'node:diagnostics_channel';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { executeControlAction } from '../../src/control-actions.mjs';
import * as core from '../../src/core-contract.mjs';
import { dispatchContinue } from '../../src/dispatch-service.mjs';
import { waitingStageKeys } from '../../src/flow/staged.mjs';
import { jobMonitor, loadState, workspaceStateDir } from '../../src/job-store.mjs';
import { boundSnapshot } from '../../src/observation.mjs';
import { evaluateRoute } from '../../src/routing.mjs';
import { FAKE_FILES } from '../helpers/paths.mjs';
import { recoveryTarget, runBraidInHome, withTempWorkspace } from '../helpers/sidebar.mjs';

const invalid = { category: 'invalid_input', effect: 'not_applied' };
const unavailable = { category: 'capability_unavailable', effect: 'not_applied' };
const scope = { entry: 'cli', host: 'cli', sessionId: null, workspace: '/tmp/ws' };

test('P1-03 wire values preserve absence, null, falsy values, inheritance and infinity', () => {
  const values = [undefined, null, false, 0, '', 'inherit'];
  const wire = core.encodeCoreJson(values.map(core.encodeValue));
  assert.deepEqual(JSON.parse(wire), [
    { kind: 'absent' },
    { kind: 'null' },
    { kind: 'value', value: false },
    { kind: 'value', value: 0 },
    { kind: 'value', value: '' },
    { kind: 'value', value: 'inherit' },
  ]);
  assert.deepEqual(JSON.parse(wire).map(core.decodeValue), values);
  for (const bad of [null, {}, { kind: 'value' }, { kind: 'null', value: false }]) {
    assert.throws(() => core.decodeValue(bad), invalid);
  }
  assert.deepEqual(core.encodeDuration(0), { kind: 'ms', ms: 0 });
  assert.equal(core.encodeCoreJson(core.encodeDuration(Infinity)), '{"kind":"infinite"}');
  for (const duration of [0, 1234, Number.MAX_SAFE_INTEGER, Infinity]) {
    const encoded = core.encodeCoreJson(core.encodeDuration(duration));
    assert.equal(core.decodeDuration(JSON.parse(encoded)), duration);
  }
  for (const bad of [null, {}, { kind: 'ms' }, { kind: 'infinite', ms: null }]) {
    assert.throws(() => core.decodeDuration(bad), invalid);
  }
  for (const bad of [Infinity, NaN, undefined, () => {}, 1n, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => core.encodeCoreJson({ nested: [bad] }), invalid);
  }
});

test('timestamps and offsets allow zero; PIDs are positive; no JS numeric coercion', () => {
  assert.equal(core.validateTimestamp(0), 0);
  assert.equal(core.validateByteOffset(Number.MAX_SAFE_INTEGER), Number.MAX_SAFE_INTEGER);
  assert.equal(core.validatePid(1), 1);
  assert.throws(() => core.validatePid(0), invalid);
  for (const bad of [-1, 0.5, NaN, -Infinity, 2 ** 53, '42', false, null, undefined]) {
    for (const check of [
      core.validateTimestamp,
      core.validateByteOffset,
      core.validatePid,
      core.encodeDuration,
    ]) {
      assert.throws(() => check(bad), invalid);
    }
    assert.throws(() => core.decodeDuration({ kind: 'ms', ms: bad }), invalid);
  }
  for (const check of [core.validateTimestamp, core.validateByteOffset, core.validatePid]) {
    assert.throws(() => check(Infinity), invalid);
  }
});

test('legacy state keeps extensions and JS execution, approval and receipt defaults', () => {
  const extension = { flag: false, extra: [null, '', 0] };
  const old = { id: 'old', target: 'codex', status: 'done', cwd: '/tmp/ws', extension };
  const workflow = {
    phase: 'waiting_approval',
    waiting_stage: 'ship',
    stages: [{ key: 'ship', phase: 'waiting_approval', extension }],
    tasks: {},
    extension,
  };
  const receipt = { kind: 'command', status: 'failed', outcome_unknown: true, extension };
  const flow = {
    id: 'flow-review',
    target: 'flow',
    status: 'attention',
    workflow,
    callback_receipts: [receipt],
  };
  const state = core.decodeState(JSON.stringify({ jobs: [old, flow], extension }));
  assert.deepEqual(state.sessions, {});
  assert.deepEqual(state.extension, extension);
  const [job, review] = state.jobs;
  assert.deepEqual(job, { ...old, execution_seq: 1, callback_receipts: [] });
  assert.equal(job.execution_seq, jobMonitor(old).execution_seq);
  assert.deepEqual(review.workflow, {
    ...workflow,
    execution_seq: 1,
    waiting_stages: waitingStageKeys(workflow),
  });
  assert.deepEqual(review.callback_receipts, [{ ...receipt, execution_seq: 1 }]);
  assert.deepEqual(jobMonitor(review).delivery, jobMonitor(flow).delivery);
  assert.deepEqual(core.decodeState(core.encodeCoreJson(state)), state);
  const second = { ...flow, workflow: { ...workflow, execution_seq: 2 } };
  const [rerun] = core.decodeState(JSON.stringify({ jobs: [second] })).jobs;
  assert.equal(rerun.execution_seq, 2);
  assert.equal(jobMonitor(rerun).delivery, undefined);
});

test('bad JSON, broken state and malformed execution identities never look empty', () => {
  const corrupt = { category: 'corrupt_state', effect: 'not_applied' };
  for (const text of ['{"jobs":', '[]', 'null', '{"jobs":{}}', '{"jobs":[{}]}']) {
    assert.throws(() => core.decodeState(text), corrupt);
  }
  const base = { id: 'old', target: 'codex', status: 'done' };
  for (const fields of [
    { target: null },
    { status: 'not-a-state' },
    { pid: -1 },
    { worker_identity: { pid: '1' } },
    { tree_cleanup: { confirmed: false, descendants: [{ pid: 1.5 }] } },
    { target_pid: 2 ** 53 },
    { started_at: '2026-02-30T00:00:00.000Z' },
    { workflow: { phase: 'running', execution_seq: 0 } },
    { callback_receipts: [{}] },
  ]) {
    const text = JSON.stringify({ jobs: [{ ...base, ...fields }] });
    assert.throws(() => core.decodeState(text), corrupt);
  }
});

test('JS observe and routing results keep distinct liveness and policy evidence', () => {
  const sample = boundSnapshot({
    job_id: 'old',
    target: 'codex',
    status: 'running',
    live_state: 'reconnecting',
    last_event_at: '2026-12-30T00:00:03.000Z',
    last_progress_at: '2026-12-30T00:00:00.000Z',
    latest_text: { text: '长'.repeat(8192), key: 'msg', status: 'running' },
  });
  const text = core.encodeCoreJson(sample);
  assert.ok(Buffer.byteLength(text + '\n') <= 8192);
  assert.equal(sample.truncated, true);
  assert.notEqual(sample.last_event_at, sample.last_progress_at);
  const route = evaluateRoute(
    { scenario: 'review', sessionId: 's1' },
    { config: { routing: { mode: 'off' } }, routingState: {}, env: {}, now: 1000 }
  );
  assert.deepEqual(JSON.parse(core.encodeCoreJson(route)), route);
  assert.equal(route.mode, 'off');
  assert.equal(route.decision, 'keep_local');
  assert.equal(route.recommended, null);
  assert.deepEqual(route.matched_rules, ['mode:off']);
  assert.equal(route.session_budget.used, 0);
});

test('the P0 business inventory has bounded P2-P6 operations and explicit replay policy', () => {
  const mapping = new URL('../../docs/migration/p0-01-contracts.md', import.meta.url);
  const operations = core.CORE_OPERATIONS;
  for (const row of fs.readFileSync(mapping, 'utf8').split('\n')) {
    if (!row.startsWith('| `')) continue;
    for (const name of row.split('|')[3].match(/[a-z]+\.[a-zA-Z]+/gu) ?? []) {
      assert.ok(Object.hasOwn(operations, name === 'dispatch.resume' ? 'continueJob' : name), name);
    }
  }
  assert.equal(operations['query.observe'].maxBytes, 8192);
  assert.equal(operations['runtime.wait'].cancel, 'stop_wait');
  assert.equal(operations['runtime.ask'].cancel, 'stop_tree');
  assert.equal(operations.continueJob.replayable, false);
  assert.equal(operations.readJobEventTimeline.phase, 'P2');
  assert.deepEqual(core.CORE_CAPABILITIES.operations, Object.keys(operations));
  const phases = new Set();
  for (const [name, op] of Object.entries(operations)) {
    phases.add(op.phase);
    assert.ok(['query', 'action', 'hostFact'].includes(op.kind), name);
    assert.equal(op.mode, op.kind === 'query' ? 'sync' : 'async', name);
    assert.equal(op.replayable, op.kind === 'query', name);
    assert.ok(['none', 'before_commit', 'detach', 'stop_tree', 'stop_wait'].includes(op.cancel));
    assert.equal(op.cancel === 'none', op.mode === 'sync');
    assert.ok(Number.isSafeInteger(op.maxBytes) && op.maxBytes > 0, name);
    assert.ok(op.errors.length && op.errors.every((e) => core.CORE_ERROR_CATEGORIES.includes(e)));
    assert.ok(Object.isFrozen(op) && Object.isFrozen(op.errors), name);
  }
  assert.deepEqual([...phases].sort(), ['P2', 'P3', 'P4', 'P5', 'P6']);
});

test('each frozen operation has exactly one matching specification row', () => {
  const spec = new URL('../../docs/migration/p1-03-core-contract.md', import.meta.url);
  const rows = fs
    .readFileSync(spec, 'utf8')
    .split('\n')
    .filter((line) => /^\| `[^`]+` \| P[2-6] \|/u.test(line));
  const expected = Object.entries(core.CORE_OPERATIONS).map(([name, op]) => {
    const mode = `${op.mode}/${op.kind}`;
    const errors = op.errors.includes('stale_evidence') ? 'A' : 'R';
    const replay = op.replayable ? 'yes' : 'no';
    return (
      `| \`${name}\` | ${op.phase} | ${mode} | ${op.cancel} | ` +
      `${op.maxBytes / 1024} | ${replay} | ${errors} |`
    );
  });
  assert.deepEqual(rows.sort(), expected.sort());
});

test('version and operation checks fail closed before consuming input or replacing scope', () => {
  const query = {
    version: 1,
    kind: 'query',
    operation: 'readJobEventTimeline',
    payload: { eventsFile: 'events.jsonl', byteOffset: 0, maxItems: 250 },
  };
  const decode = (request, caps = core.CORE_CAPABILITIES) =>
    core.decodeRequest(JSON.stringify(request), scope, caps);
  assert.deepEqual(decode(query), { ...query, scope });
  assert.throws(() => core.decodeRequest('{', scope, core.CORE_CAPABILITIES), invalid);
  for (const bad of [
    null,
    {},
    { ...query, kind: 'action' },
    { ...query, scope },
    { ...query, payload: null },
    { ...query, payload: { ...query.payload, byteOffset: -1 } },
    { ...query, payload: { ...query.payload, byteOffset: 2 ** 53 } },
    { ...query, kind: 'action', operation: 'store.archive', payload: { job: {} } },
  ]) {
    assert.throws(() => decode(bad), invalid);
  }
  for (const operation of ['store.replace', 'constructor', '__proto__']) {
    assert.throws(() => decode({ ...query, kind: 'action', operation }), unavailable);
  }
  assert.throws(() => decode({ ...query, version: 2 }), unavailable);
  assert.throws(() => decode(query, { ...core.CORE_CAPABILITIES, version: 0 }), unavailable);
  assert.throws(() => decode(query, { version: 1, operations: [] }), unavailable);
  assert.throws(() => core.decodeRequest(JSON.stringify(query), null, core.CORE_CAPABILITIES), {
    category: 'unauthorized',
    effect: 'not_applied',
  });
  const payload = { id: 'old', cwd: '/requested', sessionId: 'other', permissions: 'requested' };
  const request = decode({ ...query, operation: 'query.detail', payload });
  assert.deepEqual(request.scope, scope);
  assert.deepEqual(request.payload, payload);
});

test('host facts report an attempt, not a verdict; errors carry separate effects', () => {
  const payload = {
    requestId: 'r1',
    executionId: 'e1',
    attemptId: 'a1',
    fact: { kind: 'exit', code: 0, signal: null },
  };
  const host = { ...scope, host: 'dsh', entry: 'host', sessionId: 's1' };
  const decode = (body) => {
    const request = { version: 1, kind: 'hostFact', operation: 'host.reportFact', payload: body };
    return core.decodeRequest(JSON.stringify(request), host, core.CORE_CAPABILITIES);
  };
  assert.deepEqual(decode(payload).payload, payload);
  for (const bad of [
    { ...payload, requestId: '' },
    { ...payload, attemptId: null },
    { ...payload, done: true },
    { ...payload, fact: { ...payload.fact, can_retry: true } },
    { ...payload, fact: { kind: 'done' } },
  ]) {
    assert.throws(() => decode(bad), invalid);
  }
  for (const category of [
    'invalid_input',
    'unauthorized',
    'not_found',
    'corrupt_state',
    'stale_evidence',
    'capability_unavailable',
    'execution_failed',
  ]) {
    for (const effect of ['not_applied', 'applied', 'unknown']) {
      assert.deepEqual(core.coreError(category, effect), { category, effect });
    }
  }
  assert.throws(() => core.coreError('retry', 'unknown'), TypeError);
  assert.throws(() => core.coreError('execution_failed', 'retry'), TypeError);
});

const stale = { category: 'stale_evidence', effect: 'not_applied' };
const control = { ...scope, entry: 'control', host: 'agy', sessionId: 's1' };

function intent(source, payload, current) {
  const request = { version: 1, kind: 'action', operation: 'continueJob', payload };
  const text = core.encodeCoreJson(request);
  return core.decodeRequest(text, source, core.CORE_CAPABILITIES, current).payload;
}

test('continueJob binds selector, bytes and snapshot to the trusted entry', () => {
  const current = {
    id: 'old',
    trajectory_id: 't1',
    execution_id: 'e1',
    recovery: { revision: 'r1' },
    readonly: true,
    permissions: 'restricted',
  };
  const snapshot = { id: 'old', trajectoryId: 't1', executionId: 'e1', recoveryRevision: 'r1' };
  const prompt = '😀'.repeat(8192);
  const request = { ...snapshot, prompt };
  assert.deepEqual(intent(control, { ...request, prompt: ` ${prompt} ` }, current), request);
  assert.throws(() => intent(control, { ...request, prompt: prompt + 'a' }, current), invalid);
  assert.throws(() => intent(control, request), stale);
  for (const key of Object.keys(snapshot)) {
    const missing = { ...request };
    delete missing[key];
    assert.throws(() => intent(control, missing, current), stale);
    assert.throws(() => intent(control, { ...request, [key]: 'changed' }, current), stale);
  }
  assert.throws(() => intent(control, { ...request, last: true }, current), invalid);
  assert.throws(() => intent(control, { ...request, entry: 'cli' }, current), invalid);
  assert.throws(() => intent(control, { ...request, model: {} }, current), invalid);
  assert.throws(() => intent(control, { ...request, readonly: false }, current), {
    category: 'unauthorized',
    effect: 'not_applied',
  });
  const cli = { id: 'old', prompt: prompt.repeat(16) };
  assert.deepEqual(intent(scope, cli), cli);
  assert.throws(() => intent(scope, { ...cli, prompt: cli.prompt + ' ' }), invalid);
  const last = { last: true, to: 'codex', prompt: ' next ', raw: false };
  assert.deepEqual(intent(scope, last), last);
  for (const bad of [{ prompt }, { id: 'old' }, { ...cli, prompt: ' ' }, { last: 'yes', prompt }]) {
    assert.throws(() => intent(scope, bad), invalid);
  }
  assert.equal(core.continueControlStatus(stale), 409);
  assert.equal(core.continueControlStatus(invalid), 400);
  assert.notEqual(core.continueControlStatus({ ...stale, effect: 'unknown' }), 409);
});

// As in P0, count real worker and fake driver starts, not version probes or CLI invocations.
const observer = `import fs from 'node:fs';
const [, file, command, mode] = process.argv;
const log = (event) => fs.appendFileSync(process.env.P1_LOG, event + '\\n');
if (command === '_worker') {
  log('worker:' + mode);
  process.on('exit', () => log('exit:' + mode));
}
if (file === process.env.CODEX_BIN && command === 'exec') log(mode === 'resume' ? mode : 'exec');
`;

function withContinuation(run) {
  return withTempWorkspace(async ({ repo, home }) => {
    const saved = process.env;
    const system = /^(path|pathext|systemroot|comspec|windir|temp|tmp|tmpdir)$/iu;
    const preload = path.join(home, 'observer.mjs');
    const log = path.join(home, 'starts.log');
    fs.writeFileSync(preload, observer);
    fs.writeFileSync(log, '');
    process.env = {
      ...Object.fromEntries(Object.entries(saved).filter(([key]) => system.test(key))),
      HOME: home,
      USERPROFILE: home,
      BRAID_HOME: home,
      BRAID_CONFIG_DIR: home,
      BRAID_NO_UPDATE_CHECK: '1',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_TERMINAL_PROMPT: '0',
      NODE_OPTIONS: `--import=${pathToFileURL(preload).href}`,
      P1_LOG: log,
    };
    try {
      for (const [target, file] of Object.entries(FAKE_FILES)) {
        process.env[`${target.toUpperCase()}_BIN`] = file;
      }
      const dir = workspaceStateDir(repo);
      const state = path.join(dir, 'state.json');
      const source = {
        id: 'source',
        target: 'codex',
        cwd: repo,
        started_at: new Date().toISOString(),
        status: 'done',
        conversation_id: 'codex-thread-999',
        caller_host: 'agy',
        caller_session_id: 's1',
        raw: true,
        readonly: true,
        permissions: 'restricted',
        timeout: '30s',
      };
      const seed = (jobs) =>
        fs.writeFileSync(state, JSON.stringify({ workspace_root: repo, jobs }));
      seed([source]);
      const events = () => fs.readFileSync(log, 'utf8').split('\n').filter(Boolean);
      const specs = () =>
        fs.readdirSync(path.join(dir, 'jobs')).filter((s) => s.endsWith('.spec.json'));
      const cli = (args) => runBraidInHome(args, { cwd: repo, home });
      async function settle(id) {
        const wait = cli(['wait', id, '--timeout', '30s']);
        const deadline = Date.now() + 10000;
        while (!events().includes(`exit:${id}`) && Date.now() < deadline) await delay(25);
        assert.equal(wait.code, 0, wait.stderr);
        assert.match(wait.stdout, /resumed=true thread=codex-thread-999/u);
        assert.deepEqual(events(), [`worker:${id}`, 'resume', `exit:${id}`]);
        assert.deepEqual(specs(), [`${id}.spec.json`]);
        const raw = loadState(repo);
        const view = core.decodeState(fs.readFileSync(state, 'utf8'));
        assert.equal(view.jobs.length, raw.jobs.length);
        const jobs = view.jobs.filter((job) => job.continued_from === source.id);
        assert.equal(jobs.length, 1);
        const [record] = jobs;
        assert.equal(record.id, id);
        assert.equal(record.status, 'done');
        assert.equal(record.conversation_id, source.conversation_id);
        assert.equal(record.readonly, true);
        assert.equal(record.permissions, 'restricted');
        return record;
      }
      await run({ repo, state, source, seed, cli, settle, events, specs });
    } finally {
      process.env = saved;
    }
  });
}

test('dispatchContinue resumes an explicit ID using the validated CLI intent', () =>
  withContinuation(async ({ repo, source, settle }) => {
    const payload = intent({ ...scope, workspace: repo }, { id: source.id, prompt: 'next' });
    const { record, prev } = dispatchContinue({ ...payload, cwd: repo });
    const receipt = core.projectContinueJob('cli', record);
    const finished = await settle(record.id);
    assert.equal(receipt.status, 'running');
    assert.equal(receipt.continued_from, prev.id);
    assert.equal(receipt.conversation_id, finished.conversation_id);
    assert.equal(receipt.job_id, finished.id);
    assert.equal(receipt.target, 'codex');
    assert.equal(receipt.readonly, true);
    assert.equal(receipt.permissions, 'restricted');
  }));

test('CLI selects the last local stopped session and projects one resume', () =>
  withContinuation(async ({ repo, source, seed, cli, settle }) => {
    const missing = { ...source, id: 'missing', conversation_id: null };
    seed([source, missing, { ...source, id: 'another', target: 'agy', conversation_id: 'other' }]);
    assert.throws(() => dispatchContinue({ cwd: repo }), /requires .*--id.*--last/u);
    assert.throws(() => dispatchContinue({ cwd: repo, id: missing.id }), /no recorded session/u);
    const file = path.join(repo, 'large.txt');
    fs.writeFileSync(file, '😀'.repeat(131072) + 'x');
    const denied = cli(['continue', '--id', source.id, '--prompt-file', file]);
    assert.equal(denied.code, 1);
    assert.match(denied.stderr, /exceeds 524288 bytes/u);
    const payload = { last: true, to: 'codex', prompt: ' next ' };
    const expected = intent({ ...scope, workspace: repo }, payload);
    const args = ['continue', '--last', '--to', 'codex', '--prompt', payload.prompt, '--json'];
    const response = cli(args);
    assert.equal(response.code, 0, response.stderr);
    const result = JSON.parse(response.stdout);
    const record = await settle(result.job_id);
    assert.equal(JSON.parse(fs.readFileSync(record.spec_file)).prompt, expected.prompt);
    assert.deepEqual(result, core.projectContinueJob('cli', { ...record, status: 'running' }));
  }));

test('control rejects stale evidence with zero launches, specs or records; fresh runs once', () =>
  withContinuation(async ({ repo, source, state, settle, events, specs }) => {
    const trusted = { ...control, workspace: repo };
    const call = (action, payload) =>
      executeControlAction({
        action,
        workspace: repo,
        sessionId: trusted.sessionId,
        currentHost: trusted.host,
        payload,
      });
    const [card] = (await call('list', {})).body.jobs;
    const fresh = { id: source.id, prompt: ' next ', ...recoveryTarget(card) };
    const before = fs.readFileSync(state, 'utf8');
    const children = [];
    const launches = channel('child_process');
    const capture = ({ process: child }) => children.push(child);
    launches.subscribe(capture);
    const workers = () => children.filter((child) => child.spawnargs.includes('_worker'));
    try {
      for (const payload of [
        { id: source.id, prompt: 'next' },
        { ...fresh, recoveryRevision: 'expired' },
        { ...fresh, executionId: 'previous' },
      ]) {
        assert.throws(() => intent(trusted, payload, card), stale);
        const denied = await call('continue', payload);
        assert.equal(denied.status, 409);
        assert.equal(denied.status, core.continueControlStatus(stale));
        assert.equal(denied.body.reason, 'stale_snapshot');
      }
      const large = { ...fresh, prompt: '😀'.repeat(8192) + 'x' };
      assert.equal((await call('continue', large)).status, 400);
      const escalation = await call('continue', { ...fresh, readonly: false });
      assert.equal(escalation.status, 409);
      assert.equal(escalation.body.reason, 'permission_denied');
      assert.equal(workers().length, 0);
      assert.deepEqual(events(), []);
      assert.deepEqual(specs(), []);
      assert.equal(fs.readFileSync(state, 'utf8'), before);
      const accepted = intent(trusted, fresh, card);
      const result = await call('continue', fresh);
      assert.equal(result.status, 200, result.body.reason);
      const record = await settle(result.body.job_id);
      assert.equal(workers().length, 1);
      assert.equal(JSON.parse(fs.readFileSync(record.spec_file)).prompt, accepted.prompt);
      const receipt = core.projectContinueJob('control', { ...record, status: 'running' });
      assert.deepEqual(result.body, receipt);
    } finally {
      launches.unsubscribe(capture);
    }
  }));
