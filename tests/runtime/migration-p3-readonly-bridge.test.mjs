import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { loadEffectiveConfig, workspaceTrajectoryDir } from '../../src/config.mjs';
import { CORE_OPERATIONS } from '../../src/core-contract.mjs';
import { readJobEventTimeline } from '../../src/job-events-stream.mjs';
import {
  getNativeCoreStatus as status,
  invokeNativeReadonlyQuery as invoke,
  resetNativeCoreForTest,
} from '../../src/native-core.mjs';
import { evaluateRoute } from '../../src/routing.mjs';
import { FAKE_FILES, ROOT_DIR } from '../helpers/paths.mjs';

const require = createRequire(import.meta.url);
const nodePath = path.join(ROOT_DIR, 'rust', 'target', 'release', 'braid_node.node');
const release = { skip: !fs.existsSync(nodePath) && process.env.BRAID_REQUIRE_RUST_NODE !== '1' };
const now = '2026-12-30T00:00:00.000Z';
const job = { id: 'j1', target: 'codex', status: 'done', result_file: 'reply' };
const failure = (category) => ({ category, effect: 'not_applied' });

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'braid-p3-'));
  const root = path.join(dir, 'repo');
  const home = path.join(dir, 'home');
  fs.mkdirSync(root);
  const env = process.env;
  process.env = { ...env, BRAID_HOME: home, BRAID_CONFIG_DIR: home };
  delete process.env.BRAID_CONFIG;
  delete process.env.BRAID_CORE_BACKEND;
  delete process.env.BRAID_RUST_NODE_PATH;
  t.after(() => {
    process.env = env;
    resetNativeCoreForTest();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  });
  return { home, root };
}

function fakeAddon(t, file, addon) {
  fs.writeFileSync(file, 'not a native module');
  const key = require.resolve(file);
  require.cache[key] = { exports: addon, loaded: true };
  t.after(() => {
    delete require.cache[key];
  });
  return file;
}

test('release binding accepts only a v1 query envelope and advertises sync reads', release, () => {
  const addon = require(nodePath);
  const handshake = JSON.parse(addon.getHandshakeJson());
  for (const operation of handshake.operations) {
    assert.equal(CORE_OPERATIONS[operation]?.kind, 'query', operation);
    assert.equal(CORE_OPERATIONS[operation].mode, 'sync', operation);
  }
  const wire = (text) => JSON.parse(addon.invokeReadonlyQueryJson(text));
  const payload = { job, facts: { result_exists: true } };
  const request = { version: 1, kind: 'query', operation: 'query.result', payload };
  assert.deepEqual(wire(JSON.stringify(request)), {
    version: 1,
    ok: true,
    result: { result_available: true },
    reasons: [],
    evidenceVersion: null,
  });
  const rejected = (category) => ({ version: 1, ok: false, error: failure(category) });
  assert.deepEqual(wire('{'), rejected('invalid_input'));
  for (const change of [
    { kind: 'action' },
    { scope: {} },
    { version: undefined },
    { operation: '' },
    { payload: [] },
    { payload: {} },
  ]) {
    assert.deepEqual(wire(JSON.stringify({ ...request, ...change })), rejected('invalid_input'));
  }
  for (const change of [{ version: 2 }, { operation: 'query.flow' }, { operation: 'unknown' }]) {
    assert.deepEqual(
      wire(JSON.stringify({ ...request, ...change })),
      rejected('capability_unavailable')
    );
  }
});

test(
  'all advertised reads replay through the release addon without creating a trajectory',
  release,
  (t) => {
    const paths = fixture(t);
    const { root, home } = paths;
    const replayed = new Set();
    const read = (operation, payload) => {
      const result = invoke(operation, payload, { mode: 'rust', nodePath });
      assert.equal(status().backend, 'rust');
      replayed.add(operation);
      return result;
    };
    const timeline = read('readJobEventTimeline', {
      eventsFile: path.join(root, 'missing.jsonl'),
      maxItems: 10,
      byteOffset: 0,
    });
    assert.deepEqual(timeline.items, []);
    const family = read('query.trajectories', paths);
    assert.equal(family.trajectories[0].trajectory_dir, workspaceTrajectoryDir(root));
    assert.throws(() => read('query.status', paths), failure('not_found'));
    assert.deepEqual(read('policy.effective', paths), loadEffectiveConfig({ workspaceRoot: root }));
    assert.throws(
      () => invoke('store.registerJob', {}, { mode: 'auto', nodePath }),
      failure('capability_unavailable')
    );
    const request = { cwd: root, sessionId: 's' };
    const facts = {
      cwd: root,
      env: {},
      now: Date.parse(now),
      config: { routing: { mode: 'off' } },
      routingState: { sessions: { s: { count: 1 } } },
    };
    assert.deepEqual(read('policy.route', { request, facts }), evaluateRoute(request, facts));
    const catalog = read('policy.models', { target: 'codex', facts: {}, now: facts.now });
    assert.ok(catalog.models.length > 0);
    assert.equal(catalog.cached, false);

    const snapshot = { job, facts: { observed_at: now, result_exists: true } };
    assert.equal(read('query.status', snapshot).status, 'done');
    assert.equal(read('query.observe', snapshot).result_available, true);
    assert.equal(read('query.result', snapshot).result_available, true);
    const rerun = { ...job, workflow: { execution_seq: 2 } };
    assert.equal(read('query.result', { ...snapshot, job: rerun }).result_available, false);
    assert.equal(read('recovery.preview', snapshot).checked_at, now);
    const context = read('query.context', {
      target: 'codex',
      model: '',
      officialContext: { used_tokens: 800, limit_tokens: 1000 },
    });
    assert.equal(context.context_window.used_tokens, 800);
    const row = { job, result: 'complete' };
    const board = { workspace: root, trajectory: 'main', now, entries: [row] };
    assert.deepEqual(read('query.board', { ...board, entries: [] }).jobs, []);
    assert.equal(read('query.board', board).jobs[0].id, job.id);
    assert.equal(
      read('query.detail', { ...board, detail: { id: job.id } }).result_text,
      row.result
    );
    assert.equal(read('query.diff', { row, facts: {}, mode: 'turn' }).diff_mode, 'turn');
    assert.equal(read('query.export', { entries: [row], id: job.id }).turn_count, 1);
    assert.match(read('query.handoff', { row }).summary, /Handoff Summary: j1/u);
    const jobs = [{ ...job, workspace: root, usage: { input_tokens: 40, output_tokens: 2 } }];
    const ledger = read('query.usage', { jobs, workspace: root, now });
    assert.equal(ledger.window_days, 30);
    assert.equal(ledger.by_target.codex.total_tokens, 42);
    const lock = { present: true, owner_pid: 123, alive: false };
    const diagnosis = read('admin.diagnose', { jobs, lock });
    assert.equal(diagnosis.jobs.total, 1);
    assert.equal(diagnosis.state_lock.stale, true);
    assert.equal(
      read('workspace.preflight', { name: 'demo', inside_bucket: true }).reason,
      'worktree_missing'
    );
    assert.deepEqual(replayed, new Set(status().handshake.operations));
    assert.equal(fs.existsSync(home), false);
    assert.deepEqual(fs.readdirSync(root), []);
  }
);

test(
  'observe fits 8192 UTF-8 bytes including LF and clips oversized Unicode progress',
  release,
  () => {
    const observe = (latest_text) =>
      invoke(
        'query.observe',
        {
          job: { ...job, status: 'running' },
          facts: {
            observed_at: now,
            worker_check: { state: 'matched' },
            progress: { latest_text },
          },
        },
        { mode: 'auto', nodePath }
      );
    const bytes = (value) => Buffer.byteLength(JSON.stringify(value)) + 1;
    const room = 8192 - bytes(observe(''));
    assert.equal(bytes(observe('a'.repeat(room))), 8192);
    const clipped = observe('界🌍'.repeat(2000));
    assert.equal(clipped.truncated, true);
    assert.equal(clipped.job_id, job.id);
    assert.ok(bytes(clipped) <= 8192);
  }
);

test(
  'auto reads owned state and never retries corruption, foreign roots or bad inputs',
  release,
  (t) => {
    const paths = fixture(t);
    const dir = workspaceTrajectoryDir(paths.root);
    fs.mkdirSync(dir, { recursive: true });
    const state = path.join(dir, 'state.json');
    const read = (payload) => invoke('query.status', payload, { mode: 'auto', nodePath });
    fs.writeFileSync(state, JSON.stringify({ jobs: [job] }));
    assert.equal(read(paths).id, job.id);
    assert.throws(() => read({ ...paths, id: 'absent' }), failure('not_found'));
    assert.throws(() => read({ ...paths, job }), failure('invalid_input'));
    assert.throws(() => read({ job: {} }), failure('invalid_input'));
    assert.throws(() => read({ job: { ...job, status: 'bogus' } }), failure('invalid_input'));
    assert.throws(() => read({ job, facts: { now: 2 ** 53 } }), failure('invalid_input'));
    const board = { workspace: paths.root, now, entries: [{ job }] };
    for (const [op, payload, category] of [
      ['query.board', { ...board, entries: [{ job: {} }] }, 'corrupt_state'],
      ['query.board', { ...board, detail: { id: job.id } }, 'invalid_input'],
      [
        'query.board',
        { ...board, entries: [{ job, inspection: { worker_check: 1 } }] },
        'invalid_input',
      ],
      ['query.detail', board, 'invalid_input'],
      ['query.detail', { ...board, detail: { id: job.id, execution_id: 'old' } }, 'not_found'],
      ['query.usage', { jobs: [{}], all: true, now }, 'invalid_input'],
      ['query.export', { entries: [], id: job.id }, 'not_found'],
    ]) {
      assert.throws(() => invoke(op, payload, { mode: 'auto', nodePath }), failure(category));
    }
    for (const bad of ['{', '{"jobs":[{}]}']) {
      fs.writeFileSync(state, bad);
      assert.throws(() => read(paths), failure('corrupt_state'));
      assert.equal(fs.readFileSync(state, 'utf8'), bad);
    }
    fs.writeFileSync(state, JSON.stringify({ workspace_root: paths.home, jobs: [job] }));
    assert.throws(() => read(paths), failure('unauthorized'));
    assert.equal(status().backend, 'rust');
  }
);

test('unavailable queries drop warm delta mirrors and fail closed until repair', (t) => {
  const paths = fixture(t);
  const { root } = paths;
  const versions = [];
  const file = path.join(root, 'events.jsonl');
  const timeline = fakeAddon(t, path.join(root, 'timeline.node'), {
    getHandshakeJson: () => JSON.stringify({ version: 1, operations: ['readJobEventTimeline'] }),
    readJobEventTimelineJson: () => assert.fail('expected delta'),
    readJobEventTimelineDeltaJson(_file, _max, version) {
      versions.push(version);
      const delta = { mode: 'full', evidence_version: 42, result: { items: [], byte_offset: 0 } };
      return JSON.stringify({ version: 1, ok: true, delta });
    },
  });
  const warm = () => readJobEventTimeline(file, { mode: 'rust', nodePath: timeline });
  const broken = path.join(root, 'broken.node');
  fs.writeFileSync(broken, Buffer.from([0, 1, 2, 3]));
  const operation = 'policy.effective';
  const handshake = (version) => JSON.stringify({ version, operations: [operation] });
  const old = fakeAddon(t, path.join(root, 'old.node'), { getHandshakeJson: () => handshake(2) });
  const partial = fakeAddon(t, path.join(root, 'partial.node'), {
    getHandshakeJson: () => handshake(1),
  });
  const retired = {
    mode: 'js',
    get nodePath() {
      throw new Error('forced JS must fail before loading an addon');
    },
  };
  assert.throws(() => invoke(operation, paths, retired), failure('capability_unavailable'));
  for (const [filePath, reason] of [
    [broken + '.missing.node', 'missing'],
    [broken, 'load_failed'],
    [old, 'version_mismatch'],
    [timeline, 'missing_operation'],
    [partial, 'missing_export'],
  ]) {
    versions.length = 0;
    warm();
    warm();
    assert.deepEqual(versions, [0, 42]);
    const read = (mode) => invoke(operation, paths, { mode, nodePath: filePath });
    assert.throws(() => read('auto'), failure('capability_unavailable'));
    assert.equal(status().backend, null);
    assert.equal(status().reason, reason);
    warm();
    assert.deepEqual(versions, [0, 42, 0]);
    assert.throws(() => read('rust'), failure('capability_unavailable'));
    assert.equal(status().backend, null);
  }
  // A failed load must not permanently suppress a newly available peer at the same path.
  const restored = path.join(root, 'restored.node');
  const options = { mode: 'auto', nodePath: restored };
  assert.throws(() => invoke(operation, paths, options), failure('capability_unavailable'));
  fakeAddon(t, restored, {
    getHandshakeJson: () => handshake(1),
    invokeReadonlyQueryJson: () =>
      JSON.stringify({
        version: 1,
        ok: true,
        result: { loadedFiles: [] },
        reasons: [],
        evidenceVersion: null,
      }),
  });
  assert.deepEqual(invoke(operation, paths, options), { loadedFiles: [] });
  assert.equal(status().backend, 'rust');
});

test('P3-only peers cannot expand the contract or mask a rejected or oversized reply', (t) => {
  const { root } = fixture(t);
  let reply;
  let calls = 0;
  const operations = ['query.observe', 'query.result', 'store.registerJob', 'unknown'];
  const file = fakeAddon(t, path.join(root, 'queries.node'), {
    getHandshakeJson: () => JSON.stringify({ version: 1, operations }),
    invokeReadonlyQueryJson() {
      calls++;
      if (!reply) throw new Error('private input');
      return reply;
    },
  });
  const read = (op) => invoke(op, { job, facts: {} }, { mode: 'auto', nodePath: file });
  for (const op of ['store.registerJob', 'unknown']) {
    assert.throws(() => read(op), failure('capability_unavailable'));
  }
  assert.equal(calls, 0);
  for (const category of [
    'invalid_input',
    'unauthorized',
    'not_found',
    'corrupt_state',
    'stale_evidence',
  ]) {
    reply = JSON.stringify({ version: 1, ok: false, error: failure(category) });
    assert.throws(() => read('query.result'), failure(category));
    assert.equal(status().backend, 'rust');
  }
  const success = { version: 1, ok: true, result: {}, reasons: [], evidenceVersion: null };
  reply = JSON.stringify({ ...success, version: 2 });
  assert.throws(() => read('query.observe'), failure('capability_unavailable'));
  for (reply of [null, '{', JSON.stringify({ ...success, result: null })]) {
    assert.throws(() => read('query.observe'), {
      ...failure('execution_failed'),
      message: 'execution_failed',
    });
  }
  reply = JSON.stringify({ ...success, result: { text: '界'.repeat(3000) } });
  assert.throws(() => read('query.observe'), failure('execution_failed'));
  assert.equal(read('query.result').text.length, 3000);
});

test('MCP fd 1 contains only the ping reply across P3 dispatch and native failures', (t) => {
  const { root } = fixture(t);
  const broken = path.join(root, 'broken.node');
  fs.writeFileSync(broken, Buffer.from([0, 1, 2, 3]));
  const source = `
    import assert from 'node:assert/strict';
    import { invokeNativeReadonlyQuery as read } from './src/native-core.mjs';
    import './src/mcp/braid-mcp.mjs';
    const query = (nodePath) => read('admin.diagnose', { jobs: [] }, { nodePath });
    if (process.env.RELEASE_ADDON) assert.equal(query(process.env.RELEASE_ADDON).jobs.total, 0);
    const unavailable = { category: 'capability_unavailable', effect: 'not_applied' };
    assert.throws(() => query(process.env.BROKEN), unavailable);
    assert.throws(() => query(process.env.BROKEN + '.missing.node'), unavailable);
  `;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', source], {
    cwd: ROOT_DIR,
    windowsHide: true,
    input: '{"jsonrpc":"2.0","id":1,"method":"ping"}\n',
    encoding: 'utf8',
    env: {
      ...process.env,
      ...Object.fromEntries(
        Object.entries(FAKE_FILES).map(([id, file]) => [`${id.toUpperCase()}_BIN`, file])
      ),
      BRAID_CORE_BACKEND: 'auto',
      BRAID_NO_UPDATE_CHECK: '1',
      BROKEN: broken,
      RELEASE_ADDON: release.skip ? '' : nodePath,
    },
  });
  assert.equal(child.status, 0, child.error?.message ?? child.stderr);
  assert.equal(child.stdout, '{"jsonrpc":"2.0","id":1,"result":{}}\n');
});
