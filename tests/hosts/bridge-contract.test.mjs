import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { setTimeout as delay } from 'node:timers/promises';
import { workspaceTrajectoryDir } from '../../src/workspace-paths.mjs';
import {
  collectText,
  createFakeDom,
  flushMicrotasks,
  withFakeBoardEnv,
} from '../helpers/fake-dom.mjs';
import { readAppResource } from '../helpers/mcp.mjs';
import { boardAction } from '../helpers/native.mjs';
import { FAKE_FILES, ROOT_DIR } from '../helpers/paths.mjs';
import { startSidecarServer } from '../helpers/sidecar.mjs';
import { loadDshClientModule, runBraidInHome, withTempWorkspace } from '../helpers/sidebar.mjs';

const CANONICAL_ADAPTER_METHODS = [
  'fetchBoard',
  'fetchDetail',
  'fetchDiff',
  'exportMarkdown',
  'handoffSummary',
  'setSessionNote',
  'runDoctor',
  'fetchUsage',
  'listTrajectories',
  'fetchTrajectoryJobs',
  'deleteTrajectory',
  'openConfig',
  'cancelJob',
  'deleteJobs',
  'archiveJobs',
  'continueJob',
  'previewSteer',
  'steerJob',
  'readSteerReceipt',
  'restartJob',
  'handoffJob',
  'sendJob',
  'listWorktrees',
  'cleanupWorktree',
  'listModels',
  'saveConfig',
  'getSettings',
  'patchSettings',
  'checkUpdate',
  'applyUpdate',
];

function assertCanonicalAdapter(adapter, expectedHost, label, unsupported = []) {
  assert.ok(adapter, `${label}: adapter must be created`);
  assert.equal(adapter.host, expectedHost, `${label}: unexpected host`);
  for (const name of CANONICAL_ADAPTER_METHODS) {
    if (unsupported.includes(name)) assert.equal(adapter[name], undefined, `${label}: ${name}`);
    else
      assert.equal(typeof adapter[name], 'function', `${label}: missing canonical method ${name}`);
  }
}

test('BraidBoard.createControlAdapter builds canonical methods and normalizes errors', async () => {
  await withFakeBoardEnv(async ({ BraidBoard }) => {
    assert.equal(typeof BraidBoard.createControlAdapter, 'function');
    assert.throws(() => BraidBoard.createControlAdapter({}), /requires an invoke/u);

    const calls = [];
    const writes = [];
    const adapter = BraidBoard.createControlAdapter({
      host: 'dsh',
      invoke: async (action, payload, opts) => {
        calls.push({ action, payload, opts });
        return { ok: true, action };
      },
      writeInvoke: async (action, payload, opts) => {
        writes.push({ action, payload, opts });
        if (action === 'worktree:cleanup' && !payload.force) {
          const err = new Error('Dirty worktree');
          err.dirty = true;
          err.dirty_count = 3;
          throw err;
        }
        if (action === 'worktree:cleanup' && payload.name === 'busy-wt') {
          const err = new Error('Running jobs block cleanup');
          err.active_jobs = ['j9'];
          throw err;
        }
        return { ok: true, action };
      },
      overrides: { customExtra: () => 'ok' },
    });

    assertCanonicalAdapter(adapter, 'dsh', 'createControlAdapter');
    assert.equal(adapter.customExtra(), 'ok');

    await adapter.fetchBoard({ scope: 'workspace', trajectoryId: 't1' });
    await adapter.fetchDetail('j1', { full: true, sinceOffset: 42, timelineOnly: true });
    await adapter.fetchDiff('j1', { trajectoryId: 't1', mode: 'turn' });
    await adapter.exportMarkdown('j1', { includeThread: false });
    await adapter.handoffSummary('j1', { trajectoryId: 't1' });
    await adapter.runDoctor();
    await adapter.fetchUsage({ all: true, days: 7 });
    await adapter.listTrajectories();
    await adapter.fetchTrajectoryJobs('t1');
    await adapter.deleteTrajectory({ id: 't1', dryRun: true });
    await adapter.openConfig({ dryRun: true });
    await adapter.listModels({ target: 'codex', refresh: true, fast: true });
    await adapter.saveConfig({ target: 'codex', key: 'model', value: 'sol' });
    await adapter.getSettings({ includeTargets: true });
    await adapter.patchSettings({ ui: { theme: 'dark' } });
    await adapter.listWorktrees({ allWorkspaces: true });
    await adapter.listWorktrees({ trajectoryId: 't1' });

    await adapter.cancelJob('j1', { trajectoryId: 't1' });
    await adapter.deleteJobs({ id: 'j1', includeThread: true, cancelRunning: true });
    await adapter.archiveJobs({ ids: ['j1'], archived: false });
    await adapter.continueJob({ jobId: 'j1', prompt: 'more', model: 'sol', effort: 'high' });
    await adapter.restartJob({ id: 'j1', timeout: '5m' });
    await adapter.handoffJob({ id: 'j1', to: 'claude', prompt: 'take over' });
    await adapter.sendJob({ to: 'codex', prompt: 'hello', readonly: true });
    await adapter.setSessionNote({
      sessionKey: 'agy:s1',
      note: 'hello',
      trajectoryId: 't1',
    });

    const dirtyRes = await adapter.cleanupWorktree({
      name: 'wt-1',
      path: '/repo/worktrees/wt-1',
      force: false,
      trajectoryId: 't1',
    });
    assert.deepEqual(dirtyRes, {
      ok: false,
      dirty: true,
      dirty_count: 3,
      error: 'Dirty worktree',
    });
    const forcedRes = await adapter.cleanupWorktree({ name: 'wt-1', force: true });
    assert.equal(forcedRes.ok, true);
    const busyRes = await adapter.cleanupWorktree({ name: 'busy-wt', force: true });
    assert.deepEqual(busyRes, {
      ok: false,
      dirty: false,
      dirty_count: 0,
      error: 'Running jobs block cleanup',
      active_jobs: ['j9'],
    });

    assert.deepEqual(
      calls.map((c) => c.action),
      [
        'list',
        'detail',
        'diff',
        'export-markdown',
        'handoff-summary',
        'doctor',
        'usage',
        'trajectories:list',
        'trajectory:jobs',
        'trajectory:delete',
        'open-config',
        'models',
        'config',
        'settings:get',
        'settings:patch',
        'worktree:list',
        'worktree:list',
      ]
    );
    assert.equal(calls[1].payload.sinceOffset, 42);
    assert.equal(calls[1].payload.timelineOnly, true);
    assert.equal(calls[2].payload.mode, 'turn');
    assert.equal(calls[3].payload.includeThread, false);
    assert.equal(calls[4].payload.id, 'j1');
    assert.equal(calls[4].payload.trajectoryId, 't1');
    assert.equal(calls.at(-2).payload.allWorkspaces, true);
    assert.equal(calls.at(-1).payload.trajectoryId, 't1');
    assert.deepEqual(
      writes.map((c) => c.action),
      [
        'cancel',
        'delete',
        'archive',
        'continue',
        'restart',
        'handoff',
        'send',
        'session:note',
        'worktree:cleanup',
        'worktree:cleanup',
        'worktree:cleanup',
      ]
    );
    assert.deepEqual(writes[7].payload, {
      sessionKey: 'agy:s1',
      note: 'hello',
      trajectoryId: 't1',
    });
    assert.deepEqual(writes[1].payload.ids, ['j1']);
    assert.equal(writes[6].payload.to, 'codex');
    assert.equal(writes[6].payload.prompt, 'hello');
    assert.equal(writes[8].payload.path, '/repo/worktrees/wt-1');
    assert.equal(writes[8].payload.name, 'wt-1');
    assert.equal(writes[8].payload.force, false);
    assert.equal(writes[8].payload.trajectoryId, 't1');
  });
});

test('BraidBoard.createSseSubscriber handles ready, events, eviction & revive', async () => {
  await withFakeBoardEnv(async ({ BraidBoard, doc, timeouts }) => {
    const sources = [];
    class FakeEventSource {
      constructor(url) {
        this.url = url;
        this.closed = false;
        this.handlers = new Map();
        sources.push(this);
      }
      addEventListener(type, fn) {
        this.handlers.set(type, fn);
      }
      emit(type, ev) {
        this.handlers.get(type)?.(ev);
      }
      close() {
        this.closed = true;
      }
    }
    const savedWin = globalThis.window;
    globalThis.window = {
      EventSource: FakeEventSource,
      addEventListener() {},
      removeEventListener() {},
    };
    const changes = [];
    const statuses = [];
    const urlWatchers = new Set();
    let currentPath = '/api/events?ws=a';
    let cleaned = false;

    try {
      const unsub = BraidBoard.createSseSubscriber({
        buildUrl: () => currentPath,
        onChange: (data) => changes.push(data),
        onStatus: (ok) => statuses.push(ok),
        readyTimeoutMs: 4000,
        onConnectedUrlChanged: (fn) => {
          urlWatchers.add(fn);
          return () => urlWatchers.delete(fn);
        },
        onExtraCleanup: () => {
          cleaned = true;
        },
      });

      assert.equal(sources.length, 1);
      assert.equal(sources[0].url, '/api/events?ws=a');
      sources[0].emit('ready');
      assert.equal(statuses.at(-1), true);
      sources[0].emit('board_changed', { data: JSON.stringify({ jobId: 'j1' }) });
      assert.deepEqual(changes, [{ jobId: 'j1' }]);

      assert.deepEqual(statuses, [true], 'timeline traffic must not reset the board poll');
      sources[0].emit('error');
      sources[0].emit('ready');
      assert.deepEqual(statuses, [true, false, true]);

      // Unchanged URL keeps current EventSource alive; new URL reconnects.
      for (const fn of urlWatchers) fn();
      assert.equal(sources.length, 1);
      currentPath = '/api/events?ws=b';
      for (const fn of urlWatchers) fn();
      assert.equal(sources.length, 2);
      assert.equal(sources[0].closed, true);

      sources[0].emit('board_changed', { data: '{"jobId":"old"}' });
      assert.deepEqual(changes, [{ jobId: 'j1' }]);

      // Visibility hide closes stream, reveal reopens.
      doc.hidden = true;
      doc.emit('visibilitychange');
      assert.equal(sources[1].closed, true);
      doc.hidden = false;
      doc.emit('visibilitychange');
      assert.equal(sources.length, 3);

      // Eviction disables SSE; revive brings it back.
      sources[2].emit('evicted');
      assert.equal(sources[2].closed, true);
      doc.emit('visibilitychange');
      assert.equal(sources.length, 3, 'evicted stream must stay disabled until revived');
      unsub.revive();
      assert.equal(sources.length, 4);

      // 瞬时错误和就绪超时应退避重连，显式驱逐才需要 revive。
      sources[3].emit('error');
      assert.equal(sources[3].closed, false);
      sources[3].emit('error');
      assert.equal(sources[3].closed, true);
      const tick = (ms) => {
        const [id, timer] = [...timeouts].find(([, value]) => value.ms === ms);
        timeouts.delete(id);
        timer.cb();
      };
      tick(2000);
      assert.equal(sources.length, 5);
      tick(4000);
      assert.equal(sources[4].closed, true);
      tick(4000);
      sources[5].emit('ready');
      assert.equal(statuses.at(-1), true);
      sources[5].emit('error');
      sources[5].emit('error');

      // Unsubscribe cleans up watchers and timers.
      unsub();
      assert.equal(cleaned, true);
      assert.equal(urlWatchers.size, 0);
      assert.equal(timeouts.size, 0);
    } finally {
      if (savedWin === undefined) delete globalThis.window;
      else globalThis.window = savedWin;
    }
  });
});

test('BraidBoard.createUiStore patches, notifies on change only, and unsubscribes', async () => {
  await withFakeBoardEnv(async ({ BraidBoard }) => {
    const store = BraidBoard.createUiStore({ lang: 'en', workspace: '/a' });
    assert.deepEqual(store.get(), { lang: 'en', workspace: '/a' });
    const seen = [];
    const unsub = store.subscribe((next, prev) => seen.push({ next, prev }));
    store.patch({ lang: 'en' });
    assert.equal(seen.length, 0, 'no-op patch must not notify');
    store.patch({ lang: 'zh' });
    assert.equal(seen.length, 1);
    assert.equal(seen[0].prev.lang, 'en');
    assert.equal(seen[0].next.lang, 'zh');
    store.patch((cur) => ({ workspace: `${cur.workspace}/sub` }));
    assert.equal(store.get().workspace, '/a/sub');
    unsub();
    store.patch({ lang: 'en' });
    assert.equal(seen.length, 2);
  });
});

test('AGY sidecar-bridge routes GET reads, legacy POST writes, and /api/ctl send', async () => {
  await withFakeBoardEnv(async ({ BraidBoard }) => {
    const bridgeCode = fs.readFileSync(
      path.join(ROOT_DIR, 'src', 'sidecar', 'sidecar-bridge.js'),
      'utf8'
    );
    let captured = null;
    const requests = [];
    const { doc, container } = createFakeDom();
    doc.readyState = 'complete';
    doc.getElementById = (id) => (id === 'braid-root' ? container : null);
    const fakeWin = {
      location: { search: '?view=sidebar?token=tok123&workspace=%2Frepo%2Fagy', pathname: '/' },
      history: { replaceState() {} },
      addEventListener() {},
      removeEventListener() {},
      BraidBoard: {
        createControlAdapter: BraidBoard.createControlAdapter,
        createSseSubscriber: BraidBoard.createSseSubscriber,
        mountWorkbench: (_node, adapter) => {
          captured = adapter;
          return { destroy() {} };
        },
        mount: () => ({ destroy() {} }),
      },
    };
    const responses = [];
    const fakeFetch = async (url, opts) => {
      requests.push({
        url,
        method: (opts && opts.method) || 'GET',
        opts: opts || {},
        body: opts && opts.body ? JSON.parse(opts.body) : null,
      });
      return responses.shift() || { ok: true, status: 200, json: async () => ({ ok: true }) };
    };
    vm.runInContext(
      bridgeCode,
      vm.createContext({
        window: fakeWin,
        document: doc,
        fetch: fakeFetch,
        URLSearchParams,
        AbortSignal,
        setTimeout,
        clearTimeout,
      })
    );

    assertCanonicalAdapter(captured, 'agy', 'sidecar-bridge');
    assert.equal(typeof captured.subscribeEvents, 'function');
    await captured.fetchBoard({ scope: 'workspace' });
    await captured.sendJob({ to: 'codex', prompt: 'check', readonly: true });
    await captured.listModels({ target: 'codex', fast: true });
    await captured.getSettings({ includeTargets: true });
    await captured.saveConfig({ target: 'codex', key: 'model', value: 'sol' });
    await captured.patchSettings({ ui: { theme: 'dark' } });
    await captured.cleanupWorktree({
      name: 'wt-1',
      path: '/repo/worktrees/wt-1',
      force: false,
      trajectoryId: 'traj-1',
    });
    await captured.fetchDiff('job-1', { mode: 'branch' });
    await captured.listWorktrees({ allWorkspaces: true });
    await captured.listWorktrees({ trajectoryId: 'traj-1' });

    assert.equal(requests.length, 10);
    for (const req of requests) {
      assert.equal(req.opts.headers['X-Sidecar-Token'], 'tok123');
    }
    assert.equal(requests[0].method, 'GET');
    assert.equal(requests[0].url, '/api/board?workspace=%2Frepo%2Fagy&scope=workspace');
    assert.equal(requests[1].method, 'POST');
    assert.equal(requests[1].url, '/api/ctl');
    assert.equal(requests[1].body.action, 'send');
    assert.equal(requests[1].body.workspace, '/repo/agy');
    assert.equal(requests[2].method, 'GET');
    assert.match(requests[2].url, /^\/api\/models\?/u);
    assert.equal(requests[3].method, 'GET');
    assert.match(requests[3].url, /^\/api\/settings\?/u);
    assert.equal(requests[4].method, 'POST');
    assert.equal(requests[4].url, '/api/config');
    assert.equal(requests[5].method, 'POST');
    assert.equal(requests[5].url, '/api/settings');
    assert.equal(requests[6].method, 'POST');
    assert.equal(requests[6].url, '/api/worktree/cleanup');
    assert.equal(requests[6].body.trajectoryId, 'traj-1');
    assert.equal(requests[6].body.path, '/repo/worktrees/wt-1');
    assert.equal(requests[7].method, 'GET');
    assert.match(requests[7].url, /^\/api\/diff\?/u);
    assert.match(requests[7].url, /(?:[?&])mode=branch(?:&|$)/u);
    assert.equal(requests[8].method, 'POST');
    assert.equal(requests[8].url, '/api/ctl');
    assert.equal(requests[8].body.action, 'worktree:list');
    assert.equal(requests[8].body.allWorkspaces, true);
    assert.equal(requests[9].body.trajectoryId, 'traj-1');

    const snapshot = { ok: true, jobs: [{ id: 'A' }] };
    const full = {
      ok: true,
      status: 200,
      headers: { get: () => '"v1"' },
      json: async () => snapshot,
    };
    const unchanged = { ok: false, status: 304 };
    responses.push(full, unchanged, full, unchanged, full);
    await captured.fetchBoard();
    assert.deepEqual(await captured.fetchBoard(), snapshot);
    assert.equal(requests.at(-1).opts.headers['If-None-Match'], '"v1"');
    await captured.fetchTrajectoryJobs('other');
    assert.equal(requests.at(-1).opts.headers['If-None-Match'], undefined);
    assert.deepEqual(await captured.fetchTrajectoryJobs('missing'), snapshot);
    assert.equal(requests.length, 15, 'one unconditional retry for an orphan 304');
    assert.equal(requests.at(-1).opts.headers['If-None-Match'], undefined);
    responses.push(unchanged, unchanged);
    await assert.rejects(captured.fetchTrajectoryJobs('absent'), /304/u);
    assert.equal(requests.length, 17);
    let resolveOld;
    const fresh = { ok: true, jobs: [{ id: 'B' }] };
    responses.push(
      new Promise((resolve) => {
        resolveOld = resolve;
      }),
      { ...full, headers: { get: () => '"v2"' }, json: async () => fresh },
      unchanged
    );
    const old = captured.fetchBoard();
    await captured.fetchBoard();
    resolveOld(unchanged);
    await old;
    assert.deepEqual(await captured.fetchBoard(), fresh);
    assert.equal(requests.at(-1).opts.headers['If-None-Match'], '"v2"');
    const empty = { ok: true, jobs: [] };
    responses.push({ ...full, json: async () => ({ ok: true, deleted: ['B'] }) }, unchanged, {
      ...full,
      json: async () => empty,
    });
    await captured.deleteJobs({ ids: ['B'] });
    assert.deepEqual(await captured.fetchBoard(), empty);
    assert.equal(requests.at(-2).opts.headers['If-None-Match'], undefined);
    responses.push(full, full, {
      ok: false,
      status: 409,
      json: async () => ({ ok: false, reason: 'missing_session' }),
    });
    await captured.fetchTrajectoryJobs('keep');
    await captured.fetchTrajectoryJobs('affected');
    const p = {
      id: 'job',
      trajectoryId: 'affected',
      operationId: 'op',
      executionId: 'exec',
      prompt: 'private',
    };
    assert.equal((await captured.previewSteer(p)).reason, 'missing_session');
    assert.equal(requests.at(-1).url, '/api/ctl');
    await captured.steerJob(p);
    assert.equal(requests.at(-1).opts.headers['X-Sidecar-Token'], 'tok123');
    responses.push(unchanged, full);
    await captured.fetchTrajectoryJobs('keep');
    assert.equal(requests.at(-1).opts.headers['If-None-Match'], '"v1"');
    await captured.fetchTrajectoryJobs('affected');
    assert.equal(requests.at(-1).opts.headers['If-None-Match'], undefined);
  });
});

test('sidecar reload restores HTTP and SSE access with a clean URL', async () => {
  const source = fs.readFileSync(path.join(ROOT_DIR, 'src/sidecar/sidecar-bridge.js'), 'utf8');
  const { doc, container } = createFakeDom();
  doc.getElementById = () => container;
  const storage = new Map();
  const location = {
    pathname: '/',
    search: '?view=sidebar&workspace=demo&token=fixture',
    hash: '#job',
  };
  let adapter;
  let status = 200;
  let authorized;
  const win = {
    location,
    addEventListener() {},
    history: {
      state: { existing: true },
      replaceState(state, _, url) {
        this.state = state;
        location.search = new URL(url, 'http://localhost').search;
        assert.equal(url, '/?view=sidebar&workspace=demo#job');
      },
    },
    sessionStorage: {
      setItem: (key, value) => storage.set(key, value),
      getItem: (key) => storage.get(key),
      removeItem: (key) => storage.delete(key),
    },
    BraidBoard: {
      createControlAdapter: (options) => options,
      createSseSubscriber: (options) =>
        new URL(options.buildUrl(), 'http://localhost').searchParams,
      mountWorkbench: (_, options) => {
        adapter = options;
      },
    },
  };
  const boot = () =>
    vm.runInNewContext(source, {
      window: win,
      document: doc,
      URLSearchParams,
      fetch: async (_, options) => {
        authorized = options.headers['X-Sidecar-Token'] === 'fixture';
        return { ok: status === 200, status, json: async () => ({ ok: status === 200 }) };
      },
    });
  boot();
  assert.equal(location.search, '?view=sidebar&workspace=demo');
  assert.ok(win.history.state.existing);
  assert.ok(!JSON.stringify(win.history.state).includes('fixture'));
  boot();
  await adapter.invoke('list', {});
  assert.ok(authorized);
  assert.ok(adapter.overrides.subscribeEvents().get('token') === 'fixture');
  assert.equal(adapter.overrides.getInitialState().workspaceLabel, 'demo');
  const entry = win.history.state;
  win.history.state = null;
  boot();
  await adapter.invoke('list', {});
  assert.equal(authorized, false, 'a fresh navigation does not inherit access');
  win.history.state = entry;
  boot();
  status = 401;
  await assert.rejects(adapter.invoke('list', {}), { status: 401 });
  assert.equal(storage.size, 0);
  status = 200;
  location.search += '&token=fixture';
  Object.defineProperty(win, 'sessionStorage', {
    get() {
      throw new Error('blocked');
    },
  });
  boot();
  assert.equal(location.search, '?view=sidebar&workspace=demo');
  await adapter.invoke('list', {});
  assert.ok(authorized);
  boot();
  await adapter.invoke('list', {});
  assert.equal(authorized, false);
});

test('DSH client-bridge exposes canonical adapter methods including sendJob', async () => {
  const clientCode = fs.readFileSync(path.join(ROOT_DIR, 'dsh', 'client.js'), 'utf8');
  let captured = null;
  const bodies = [];
  const queue = [];
  const saved = { document: globalThis.document, fetch: globalThis.fetch };
  globalThis.document = undefined;
  globalThis.__braidCap = (adapter) => {
    captured = adapter;
  };
  globalThis.fetch = async (_url, init) => {
    bodies.push(JSON.parse(init.body));
    const next = queue.shift() || { status: 200, body: { ok: true } };
    return new Response(JSON.stringify(next.body), {
      status: next.status,
      headers: { 'content-type': 'application/json' },
    });
  };
  try {
    const stubMount = '(globalThis.__braidCap(adapter), { destroy() {} })';
    const loaded = loadDshClientModule(
      clientCode.replace(/BraidBoard\.mountWorkbench\(node,\s*adapter\)/u, stubMount),
      { runEffects: true, firstRefCurrent: { textContent: '' } }
    );
    const comps = new Map();
    loaded.apply({
      effect: (fn) => fn(),
      sidebarRightTabs: { register: () => {} },
      sidebarRight: {},
      slots: {
        inject: (_slot, cb) => cb(),
        register: (meta, comp) => comps.set(meta.name, comp),
      },
    });
    comps.get('main')({}).children[0].type({});

    assertCanonicalAdapter(captured, 'dsh', 'dsh/client-bridge');
    assert.equal(typeof captured.subscribeEvents, 'function');

    // Unpinned write refuses cleanly.
    const unpinned = await captured.sendJob({ to: 'codex', prompt: 'hi' });
    assert.equal(unpinned.ok, false);

    // After pinning via fetchBoard, sendJob and cleanupWorktree route to pinned session/traj.
    queue.push({
      status: 200,
      body: { ok: true, trajectory_id: 'traj-dsh', resolved_session_id: 'sess-dsh', jobs: [] },
    });
    await captured.fetchBoard({ scope: 'workspace' });
    queue.push({ status: 200, body: { ok: true, job_id: 'codex-1' } });
    await captured.sendJob({ to: 'codex', prompt: 'from dsh', readonly: true });
    queue.push({ status: 200, body: { ok: true, diff: '', files: [] } });
    await captured.fetchDiff('job-1', { mode: 'branch' });
    queue.push({ status: 200, body: { ok: true, worktrees: [] } });
    await captured.listWorktrees({ allWorkspaces: true });
    queue.push({ status: 409, body: { ok: false, dirty: true, dirty_count: 2, error: 'dirty' } });
    const dirty = await captured.cleanupWorktree({
      name: 'wt-a',
      path: '/repo/worktrees/wt-a',
      trajectoryId: 'traj-dsh',
    });
    assert.equal(dirty.dirty, true);
    assert.equal(dirty.dirty_count, 2);

    assert.equal(bodies[1].action, 'send');
    assert.equal(bodies[1].sessionId, 'sess-dsh');
    assert.equal(bodies[1].trajectoryId, 'traj-dsh');
    assert.equal(bodies[2].action, 'diff');
    assert.equal(bodies[2].mode, 'branch');
    assert.equal(bodies[3].action, 'worktree:list');
    assert.equal(bodies[3].allWorkspaces, true);
    assert.equal(bodies[4].action, 'worktree:cleanup');
    assert.equal(bodies[4].trajectoryId, 'traj-dsh');
    assert.equal(bodies[4].path, '/repo/worktrees/wt-a');
    const p = {
      id: 'job-1',
      trajectoryId: 'traj-dsh',
      operationId: 'op',
      executionId: 'exec',
      prompt: 'text',
      sessionId: 'ignored',
    };
    queue.push({ status: 409, body: { ok: false, reason: 'missing_session' } });
    assert.equal((await captured.previewSteer(p)).reason, 'missing_session');
    await captured.steerJob(p);
    await captured.readSteerReceipt(p);
    assert.deepEqual(
      bodies.slice(-3).map((b) => b.action),
      ['steer:preview', 'steer', 'steer:receipt']
    );
    assert.equal(bodies.at(-1).prompt, undefined);
    assert.equal(bodies.at(-2).sessionId, 'sess-dsh');
  } finally {
    delete globalThis.__braidCap;
    Object.assign(globalThis, saved);
  }
});

test('Codex view exposes canonical adapter methods via createControlAdapter', async () => {
  const html = readAppResource('ui://braid/global').contents[0].text;
  const scriptMatch = /<script>([\s\S]*)<\/script>/u.exec(html);
  assert.ok(scriptMatch, 'expected inline script in codex global html');

  const { doc, container: boardEl } = createFakeDom();
  const noticeEl = doc.createElement('div');
  doc.documentElement = { dataset: {} };
  doc.body.dataset.surface = 'global';
  doc.getElementById = (id) => (id === 'board' ? boardEl : id === 'notice' ? noticeEl : null);
  const listeners = new Map();
  const rpcCalls = [];
  const parentWin = {
    postMessage(msg) {
      if (msg.method === 'ui/initialize') {
        queueMicrotask(() =>
          listeners.get('message')?.({
            source: parentWin,
            data: { jsonrpc: '2.0', id: msg.id, result: { hostContext: { theme: 'light' } } },
          })
        );
        return;
      }
      if (msg.method !== 'tools/call') return;
      const { action, payload } = msg.params.arguments;
      rpcCalls.push({ action, payload });
      const structuredContent =
        action === 'context' ? { trajectories: [], primary: 'traj-1' } : { ok: true };
      queueMicrotask(() =>
        listeners.get('message')?.({
          source: parentWin,
          data: { jsonrpc: '2.0', id: msg.id, result: { isError: false, structuredContent } },
        })
      );
    },
  };
  const fakeWin = {
    parent: parentWin,
    addEventListener: (type, fn) => listeners.set(type, fn),
    removeEventListener: (type) => listeners.delete(type),
    localStorage: { getItem: () => null, setItem() {} },
  };
  let captured = null;
  const ctx = vm.createContext({
    window: fakeWin,
    navigator: { language: 'en-US' },
    document: doc,
    localStorage: fakeWin.localStorage,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
  });
  const marker = '// MCP Apps 的 iframe 脚本';
  const splitAt = scriptMatch[1].indexOf(marker);
  vm.runInContext(scriptMatch[1].slice(0, splitAt), ctx);
  ctx.BraidBoard.mountWorkbench = (_el, adapter) => {
    captured = adapter;
    return { destroy() {} };
  };
  vm.runInContext(scriptMatch[1].slice(splitAt), ctx);
  await flushMicrotasks();
  await flushMicrotasks();

  assertCanonicalAdapter(captured, 'codex', 'codex-view', [
    'fetchUsage',
    'openConfig',
    'deleteTrajectory',
  ]);
  await captured.sendJob({ to: 'codex', prompt: 'run check' });
  await captured.listModels({ target: 'codex', fast: true });
  await captured.getSettings({ includeTargets: false });
  await captured.saveConfig({ target: 'codex', key: 'model', value: 'sol' });
  await captured.patchSettings({ ui: { theme: 'dark' } });
  await captured.listWorktrees({ allWorkspaces: true });
  await captured.cleanupWorktree({ name: 'wt-1', force: true, trajectoryId: 'traj-1' });
  await captured.fetchDiff('job-1', { mode: 'branch' });
  assert.deepEqual(
    rpcCalls.slice(1).map((c) => c.action),
    [
      'send',
      'models',
      'settings:get',
      'config',
      'settings:patch',
      'worktree:list',
      'worktree:cleanup',
      'diff',
    ]
  );
  assert.equal(rpcCalls.at(-1).payload.mode, 'branch');
  const cleanupCall = rpcCalls.find((call) => call.action === 'worktree:cleanup');
  assert.equal(cleanupCall.payload.trajectoryId, 'traj-1');
  assert.equal(cleanupCall.payload.force, true);
  listeners.get('message')?.({
    source: parentWin,
    data: { jsonrpc: '2.0', id: 99, method: 'ui/resource-teardown' },
  });
});

test('Sidecar POST /api/ctl enforces auth, dispatches actions, keeps legacy routes', async () => {
  await withTempWorkspace(async ({ repo }) => {
    const sidecar = await startSidecarServer({
      port: 0,
      token: 'ctl-tok',
      workspaceFallback: repo,
      quiet: true,
    });
    try {
      const unauth = await fetch(`${sidecar.url}/api/ctl`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'list' }),
      });
      assert.equal(unauth.status, 401);

      const post = (body) =>
        fetch(`${sidecar.url}/api/ctl`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': 'ctl-tok' },
          body: JSON.stringify(body),
        });

      assert.equal((await post({})).status, 400);
      assert.equal((await post({ action: 'no-such-action' })).status, 400);

      const listRes = await post({ action: 'list', workspace: repo });
      assert.equal(listRes.status, 200);
      const listJson = await listRes.json();
      assert.equal(listJson.ok, true);
      assert.ok(Array.isArray(listJson.jobs));

      const settingsRes = await post({ action: 'settings:get', workspace: repo });
      assert.equal(settingsRes.status, 200);
      assert.equal((await settingsRes.json()).ok, true);

      const doctorRes = await post({ action: 'doctor', workspace: repo });
      assert.equal(doctorRes.status, 200);
      assert.equal((await doctorRes.json()).ok, true);

      const trajRes = await post({ action: 'trajectories:list', workspace: repo });
      assert.equal(trajRes.status, 200);
      assert.ok(Array.isArray((await trajRes.json()).trajectories));

      const worktreesRes = await post({ action: 'worktree:list', allWorkspaces: true });
      assert.equal(worktreesRes.status, 200);
      const worktreesJson = await worktreesRes.json();
      assert.equal(worktreesJson.ok, true);
      assert.ok(Array.isArray(worktreesJson.worktrees));

      // Legacy GET /api/board stays 100% compatible.
      const legacy = await fetch(`${sidecar.url}/api/board`);
      assert.equal(legacy.status, 200);
      assert.equal((await legacy.json()).ok, true);
    } finally {
      await sidecar.close();
    }
  });
});

function steerReply(p, progress) {
  const origin = {
    job_id: p.id,
    execution_id: p.executionId,
    trajectory_id: p.trajectoryId,
    method: 'cancel_continue',
  };
  if (!progress)
    return {
      ok: true,
      ...origin,
      workspace: 'repo',
      interrupts: true,
      worker_id: 'worker',
      preview_id: 'proof',
    };
  return {
    ok: true,
    receipt: {
      ...origin,
      operation_id: p.operationId,
      progress,
      updated_at: '2026-12-01T00:00:00Z',
      continued_job_id: 'child',
    },
  };
}

async function steerBoard({ BraidBoard, container }, overrides = {}) {
  const jobs = ['a', 'b'].map((id) => ({
    id,
    target: 'codex',
    status: 'running',
    trajectory_id: 'traj',
    execution_id: 'exec-' + id,
    caller_session_id: 'parent',
    conversation_id: 'conv-' + id,
    started_at: '2026-12-01T00:00:00Z',
  }));
  const calls = [];
  const adapter = BraidBoard.createControlAdapter({
    invoke: async (action, p, opts) => {
      calls.push({ action, p, opts });
      return steerReply(p, action === 'steer:preview' ? null : 'continued');
    },
    overrides: {
      fetchBoard: async () => ({ ok: true, workspace: '/repo', trajectory_id: 'traj', jobs }),
      fetchDetail: async (id) => ({ ok: true, job: jobs.find((j) => j.id === id), job_id: id }),
      listTrajectories: undefined,
      getSettings: undefined,
      listModels: undefined,
      ...overrides,
    },
  });
  const ctrl = BraidBoard.mountWorkbench(container, adapter);
  await flushMicrotasks();
  const select = async (i) => {
    container.querySelectorAll('.braid-wb-card')[i].click();
    await flushMicrotasks();
  };
  await select(0);
  const input = () => container.querySelector('.braid-followup-input');
  const type = (s) => {
    const ta = input();
    ta.value = s;
    ta.emit('input', { target: ta });
  };
  const action = (name) => container.querySelector('[data-action="steer-' + name + '"]');
  return { ctrl, calls, select, input, type, action, jobs };
}

test('steer: IME, dismiss, edit and double confirm send only one bound business request', () =>
  withFakeBoardEnv(async (env) => {
    const { ctrl, calls, input, type, action } = await steerBoard(env);
    try {
      type('keep edits');
      const enter = { ctrlKey: true, key: 'Enter' };
      input().emit('keydown', { ...enter, isComposing: true });
      assert.equal(calls.length, 0);
      input().emit('keydown', enter);
      await flushMicrotasks();
      assert.ok(action('confirm'));
      action('dismiss').click();
      assert.equal(input().value, 'keep edits');
      assert.deepEqual(
        calls.map((c) => c.action),
        ['steer:preview']
      );
      action('preview').click();
      await flushMicrotasks();
      const stale = action('confirm');
      type('new instruction');
      stale.click();
      assert.equal(calls.length, 2);
      action('preview').click();
      await flushMicrotasks();
      const confirm = action('confirm');
      confirm.click();
      confirm.click();
      await flushMicrotasks();
      assert.deepEqual(
        calls.filter((c) => c.opts.write).map((c) => c.action),
        ['steer']
      );
      assert.equal(calls.length, 4);
      const write = calls.at(-1).p;
      assert.deepEqual(write, {
        ...calls.at(-2).p,
        confirmedWorkerId: 'worker',
        previewId: 'proof',
      });
      assert.equal(write.prompt, 'new instruction');
      assert.equal(write.executionId, 'exec-' + write.id);
      assert.equal(write.trajectoryId, 'traj');
      assert.ok(action('successor'));
    } finally {
      ctrl.destroy();
    }
  }));

test('steer: bilingual interruption preview and receipt link open the confirmed successor', () =>
  withFakeBoardEnv(async (env) => {
    const { ctrl, jobs, calls, type, action } = await steerBoard(env);
    const text = () => collectText(env.container.querySelector('.braid-followup-wrap'));
    try {
      type('change course');
      action('preview').click();
      await flushMicrotasks();
      assert.match(text(), /工作区 repo · 父会话 parent · 第 1 轮/);
      assert.match(text(), /中断当前执行.*后代退出.*原会话续问.*保留已有文件.*未落盘/);
      assert.equal(action('successor'), null);
      env.container.querySelector('.braid-wb-lang-btn').click();
      await flushMicrotasks();
      assert.match(text(), /Workspace repo · Parent session parent · Run 1/);
      assert.match(text(), /interrupts.*descendants to exit.*same session.*files stay.*unsaved/);
      assert.equal(action('confirm').textContent, 'Interrupt and resume');
      action('confirm').click();
      await flushMicrotasks();
      assert.match(text(), /Resumed.*Interrupt and resume.*2026-12-01/);
      assert.equal(action('successor').textContent, 'Open successor child');
      jobs.push({
        ...jobs[0],
        id: 'child',
        execution_id: 'exec-child',
        conversation_id: 'conv-child',
      });
      action('successor').click();
      await flushMicrotasks();
      assert.match(text(), /Task child ·/);
      assert.deepEqual(
        calls.map((c) => c.action),
        ['steer:preview', 'steer']
      );
    } finally {
      ctrl.destroy();
    }
  }));

test('steer: lost response queries the original key, never replays, and keeps later edits', () =>
  withFakeBoardEnv(async (env) => {
    let reject, sent;
    const { ctrl, calls, input, type, action } = await steerBoard(env, {
      steerJob(p) {
        sent = p;
        return new Promise((_, r) => {
          reject = r;
        });
      },
    });
    try {
      type('draft');
      action('preview').click();
      await flushMicrotasks();
      action('confirm').click();
      type('new draft');
      reject(new Error('timeout'));
      await flushMicrotasks();
      assert.equal(input().value, 'new draft');
      assert.deepEqual(
        calls.map((c) => c.action),
        ['steer:preview', 'steer:receipt']
      );
      const { id, operationId, executionId, trajectoryId } = sent;
      assert.deepEqual(calls.at(-1).p, { id, operationId, executionId, trajectoryId });
      assert.ok(action('successor'));
    } finally {
      ctrl.destroy();
    }
  }));

test('steer: late response after task switch cannot steal selection or erase either draft', () =>
  withFakeBoardEnv(async (env) => {
    let finish;
    const { ctrl, select, input, type, action, calls } = await steerBoard(env, {
      steerJob(p) {
        return new Promise((r) => {
          finish = () => r(steerReply(p, 'continued'));
        });
      },
    });
    try {
      type('first');
      action('preview').click();
      await flushMicrotasks();
      action('confirm').click();
      await select(1);
      type('second');
      finish();
      await flushMicrotasks();
      assert.equal(input().value, 'second');
      assert.equal(action('successor'), null);
      await select(0);
      assert.equal(input().value, 'first');
      assert.equal(calls.at(-1).action, 'steer:receipt');
      assert.ok(action('successor'));
    } finally {
      ctrl.destroy();
    }
  }));

test('steer: one Codex/CLI successor, no cross-host receipt access', () =>
  withTempWorkspace(async ({ repo, home }) => {
    const env = process.env;
    process.env = {
      ...env,
      BRAID_CONFIG_DIR: home,
      BRAID_CONFIG: '',
      CODEX_BIN: FAKE_FILES.codex,
      ANTIGRAVITY_CONVERSATION_ID: '',
    };
    const run = (args, extra) =>
      runBraidInHome(args, { cwd: repo, home, env: { BRAID_NO_UPDATE_CHECK: '1', ...extra } });
    const sessionId = 'thread-owner';
    const start = run(
      ['send', '--to', 'codex', '--readonly', '--restricted', '--json', '--prompt', 'original'],
      { FAKE_CODEX_HANG: '1', BRAID_CALLER_HOST: 'codex', BRAID_CALLER_SESSION_ID: sessionId }
    );
    let id, sidecar;
    try {
      assert.equal(start.code, 0, start.stderr);
      id = JSON.parse(start.stdout).job_id;
      const dir = workspaceTrajectoryDir(repo);
      const state = () => JSON.parse(fs.readFileSync(path.join(dir, 'state.json')));
      const end = Date.now() + 20000;
      while (
        (!state().jobs[0].conversation_id || !state().jobs[0].target_identity) &&
        Date.now() < end
      )
        await delay(50);
      const payload = {
        workspace: repo,
        sessionId,
        trajectoryId: path.basename(dir),
        id,
        operationId: 'bridge-op',
        prompt: 'correct',
      };
      const call = (action, extra = {}, sid = sessionId) =>
        boardAction({ surface: 'thread', action, payload: { ...payload, ...extra } }, sid);
      const detail = await call('detail');
      payload.executionId = detail.job.execution_id;
      assert.equal(detail.job.steer_capability, 'cancel_continue');
      const preview = await call('steer:preview');
      assert.equal(preview.method, 'cancel_continue', JSON.stringify(preview));
      assert.equal(state().steer_receipts, undefined);
      await assert.rejects(
        call('steer', { sessionId: 'other', ids: [id] }, 'other'),
        /unavailable/u
      );
      await assert.rejects(call('steer', { id: 'wrong', ids: [id], jobId: id }), /unavailable/u);
      assert.match(
        (await call('steer', { previewId: preview.preview_id })).reason,
        /^(interrupt_confirmation_required|stale_execution)$/u
      );
      payload.confirmedWorkerId = preview.worker_id;
      payload.previewId = preview.preview_id;
      assert.match(
        (await call('steer', { prompt: 'changed' })).reason,
        /^(stale_snapshot|stale_execution)$/u
      );
      assert.equal(state().steer_receipts, undefined);
      const result = await call('steer');
      assert.equal(result.receipt?.progress, 'continued', JSON.stringify(result));
      const replay = await boardAction({ surface: 'global', action: 'steer', payload });
      assert.equal(replay.ok, true);
      assert.notEqual(replay.claimed, true);
      assert.deepEqual(replay.receipt, result.receipt);
      assert.deepEqual(
        (await call('steer:receipt', { prompt: undefined })).receipt,
        result.receipt
      );
      const cli = run([
        'steer',
        id,
        '--operation-id',
        payload.operationId,
        '--prompt',
        payload.prompt,
        '--json',
      ]);
      assert.equal(JSON.parse(cli.stdout).claimed, false);
      sidecar = await startSidecarServer({
        port: 0,
        token: 'token',
        workspaceFallback: repo,
        quiet: true,
      });
      const post = async (body) =>
        fetch(sidecar.url + '/api/ctl', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': 'token' },
          body: JSON.stringify(body),
        });
      const denied = await post({
        ...payload,
        action: 'steer:receipt',
        currentHost: 'codex',
        steerAccess: { canSteer: true },
      });
      assert.equal(denied.status, 403);
      assert.equal((await denied.json()).reason, 'forbidden');
      assert.equal(state().jobs.length, 2);
      assert.equal(state().steer_receipts.length, 1);
      const done = run(['wait', result.receipt.continued_job_id, '--timeout', '30s']);
      assert.equal(done.code, 0, done.stderr);
    } finally {
      if (sidecar) await sidecar.close();
      if (id) run(['cancel', id]);
      process.env = env;
    }
  }));

test('steer: host change, missing session and native rejection keep the draft', () =>
  withFakeBoardEnv(async (env) => {
    let sid = 'first',
      attempt = 0,
      writes = 0;
    const { ctrl, type, input, action } = await steerBoard(env, {
      getInitialState: () => ({ sessionId: sid }),
      previewSteer(p) {
        if (++attempt === 1)
          return { ok: false, reason: 'missing_session', error: 'private details' };
        return { ...steerReply(p), method: 'native', interrupts: false, worker_id: null };
      },
      steerJob(p) {
        writes++;
        assert.equal(p.confirmedWorkerId, undefined);
        const result = steerReply(p, 'stopped');
        return {
          ok: true,
          receipt: { ...result.receipt, method: 'native', reason: 'native_rejected' },
        };
      },
    });
    try {
      type('still editable');
      action('preview').click();
      await flushMicrotasks();
      const text = () => collectText(env.container.querySelector('.braid-followup-wrap'));
      assert.match(text(), /没有可续问/);
      assert.doesNotMatch(text(), /private details/);
      action('preview').click();
      await flushMicrotasks();
      assert.match(text(), /不中断执行/);
      sid = 'other';
      action('confirm').click();
      await flushMicrotasks();
      assert.equal(writes, 0);
      action('preview').click();
      await flushMicrotasks();
      action('confirm').click();
      await flushMicrotasks();
      assert.equal(writes, 1);
      assert.match(text(), /已停止/);
      assert.equal(input().value, 'still editable');
      assert.equal(action('successor'), null);
    } finally {
      ctrl.destroy();
    }
  }));

test('steer: hide pauses checks; reload reads the persisted operation', () =>
  withFakeBoardEnv(async (env) => {
    let sent;
    const first = await steerBoard(env, {
      steerJob(p) {
        sent = p;
        return steerReply(p, 'waiting_exit');
      },
    });
    try {
      first.type('draft');
      first.action('preview').click();
      await flushMicrotasks();
      first.action('confirm').click();
      await flushMicrotasks();
      assert.equal(first.action('successor'), null);
      env.doc.hidden = true;
      env.doc.emit('visibilitychange');
      first.action('check').click();
      await flushMicrotasks();
      assert.equal(first.calls.length, 1);
    } finally {
      first.ctrl.destroy();
    }
    env.doc.hidden = false;
    const next = await steerBoard(env);
    try {
      assert.equal(next.input().value, 'draft');
      assert.deepEqual(
        next.calls.map((c) => c.action),
        ['steer:receipt']
      );
      assert.equal(next.calls[0].p.operationId, sent.operationId);
      assert.ok(next.action('successor'));
    } finally {
      next.ctrl.destroy();
    }
  }));

test('steer: missing receipt across reload keeps edits and only retries the original read', () =>
  withFakeBoardEnv(async (env) => {
    const requests = [];
    const disconnected = {
      steerJob(p) {
        requests.push(p);
        throw new Error('timeout');
      },
      readSteerReceipt(p) {
        requests.push(p);
        return { ok: false, reason: 'receipt_not_found' };
      },
    };
    const first = await steerBoard(env, disconnected);
    try {
      first.type('original');
      first.action('preview').click();
      await flushMicrotasks();
      first.action('confirm').click();
      await flushMicrotasks();
      assert.equal(first.input().value, 'original');
      assert.equal(first.action('successor'), null);
      first.type('revised');
    } finally {
      first.ctrl.destroy();
    }
    const next = await steerBoard(env, disconnected);
    try {
      assert.equal(next.input().value, 'revised');
      assert.equal(next.action('preview').disabled, true);
      next.input().emit('keydown', { key: 'Enter', ctrlKey: true });
      next.action('check').click();
      await flushMicrotasks();
      const [write, ...reads] = requests;
      const { id, trajectoryId, executionId, operationId } = write;
      const key = { id, trajectoryId, executionId, operationId };
      assert.equal(write.prompt, 'original');
      assert.deepEqual(reads, [key, key, key]);
      assert.deepEqual(next.calls, []);
      assert.equal(next.input().value, 'revised');
      assert.equal(next.action('successor'), null);
    } finally {
      next.ctrl.destroy();
    }
  }));

test('steer: SSE gap checks original ID; ignore wrong receipts and late writes', () =>
  withFakeBoardEnv(async (env) => {
    let status, finish, sent;
    const reads = [];
    const { ctrl, action, input, type } = await steerBoard(env, {
      subscribeEvents(_, onStatus) {
        status = onStatus;
        return () => {};
      },
      steerJob(p) {
        sent = p;
        return new Promise((resolve) => {
          finish = resolve;
        });
      },
      readSteerReceipt(p) {
        reads.push(p.operationId);
        return steerReply(reads.length === 1 ? { ...p, operationId: 'wrong' } : p, 'continued');
      },
    });
    try {
      status(true);
      type('draft');
      action('preview').click();
      await flushMicrotasks();
      action('confirm').click();
      status(false);
      status(true);
      await flushMicrotasks();
      assert.deepEqual(reads, [sent.operationId]);
      assert.equal(action('successor'), null);
      assert.equal(action('preview').disabled, true);
      action('check').click();
      await flushMicrotasks();
      assert.ok(action('successor'));
      finish(steerReply(sent, 'registered'));
      await flushMicrotasks();
      assert.ok(action('successor'));
      assert.deepEqual(reads, [sent.operationId, sent.operationId]);
      assert.equal(input().value, '');
    } finally {
      ctrl.destroy();
    }
  }));

test('steer: changed execution invalidates confirmation and isolates the old draft', () =>
  withFakeBoardEnv(async (env) => {
    const { ctrl, jobs, calls, type, input, action } = await steerBoard(env);
    try {
      type('first execution');
      action('preview').click();
      await flushMicrotasks();
      const confirm = action('confirm');
      const job = jobs.find((j) => j.id === calls[0].p.id);
      const original = job.execution_id;
      job.execution_id = 'replacement';
      ctrl.refresh();
      await flushMicrotasks();
      confirm.click();
      assert.equal(action('confirm'), null);
      assert.equal(input().value, '');
      type('second execution');
      job.execution_id = original;
      ctrl.refresh();
      await flushMicrotasks();
      assert.equal(input().value, 'first execution');
      assert.deepEqual(
        calls.filter((c) => c.opts.write),
        []
      );
    } finally {
      ctrl.destroy();
    }
  }));

test('steer: cancellation failure and exit timeout keep editable drafts without a retry', () =>
  withFakeBoardEnv(async (env) => {
    const { ctrl, type, input, action, select } = await steerBoard(env, {
      steerJob(p) {
        const result = steerReply(p, 'stopped');
        result.receipt.reason = p.id === 'a' ? 'cancel_failed' : 'exit_unverified';
        return result;
      },
    });
    try {
      for (const i of [0, 1]) {
        await select(i);
        type('keep');
        action('preview').click();
        await flushMicrotasks();
        action('confirm').click();
        await flushMicrotasks();
        assert.equal(input().value, 'keep');
        assert.equal(action('retry'), null);
        assert.equal(action('successor'), null);
        assert.match(collectText(env.container.querySelector('.braid-followup-wrap')), /未续问/);
        type('edited');
        assert.equal(input().value, 'edited');
      }
    } finally {
      ctrl.destroy();
    }
  }));

test('steer: approval, missing session, unknown worker and old host allow drafts only', () =>
  withFakeBoardEnv(async (env) => {
    const { ctrl, type, input, action, jobs, calls } = await steerBoard(env);
    try {
      type('safe');
      for (const [patch, copy] of [
        [{ worker_state: 'unknown' }, /身份待核验/],
        [{ steer_capability: 'missing_session' }, /没有可续问/],
        [{ steer_capability: 'resume_unsupported' }, /不支持恢复/],
        [{ status: 'attention', workflow_phase: 'waiting_approval' }, /等待审批/],
      ]) {
        for (const job of jobs)
          Object.assign(
            job,
            { worker_state: 'matched', steer_capability: 'cancel_continue' },
            patch
          );
        ctrl.refresh();
        await flushMicrotasks();
        assert.equal(action('preview')?.disabled, true);
        assert.equal(input().value, 'safe');
        assert.match(collectText(env.container.querySelector('.braid-followup-wrap')), copy);
        input().emit('keydown', { key: 'Enter', metaKey: true });
      }
      assert.deepEqual(
        calls.filter((c) => c.opts.write || c.action.startsWith('steer')),
        []
      );
    } finally {
      ctrl.destroy();
    }
    const old = await steerBoard(env, { steerJob: undefined });
    try {
      old.type('manual');
      assert.equal(old.action('preview').disabled, true);
      assert.match(
        collectText(env.container.querySelector('.braid-followup-wrap')),
        /宿主暂不支持/
      );
    } finally {
      old.ctrl.destroy();
    }
  }));
