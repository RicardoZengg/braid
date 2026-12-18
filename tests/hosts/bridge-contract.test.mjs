import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { readAppResource } from '../../src/mcp/codex-app.mjs';
import { startSidecarServer } from '../../src/sidecar/server.mjs';
import { createFakeDom, flushMicrotasks, withFakeBoardEnv } from '../helpers/fake-dom.mjs';
import { ROOT_DIR } from '../helpers/paths.mjs';
import { loadDshClientModule, withTempWorkspace } from '../helpers/sidebar.mjs';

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

function assertCanonicalAdapter(adapter, expectedHost, label) {
  assert.ok(adapter, `${label}: adapter must be created`);
  assert.equal(adapter.host, expectedHost, `${label}: unexpected host`);
  for (const name of CANONICAL_ADAPTER_METHODS) {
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

      // Unchanged URL keeps current EventSource alive; new URL reconnects.
      for (const fn of urlWatchers) fn();
      assert.equal(sources.length, 1);
      currentPath = '/api/events?ws=b';
      for (const fn of urlWatchers) fn();
      assert.equal(sources.length, 2);
      assert.equal(sources[0].closed, true);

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

      // Two consecutive errors disable SSE; ready timeout timer is cleared on close.
      sources[3].emit('error');
      assert.equal(sources[3].closed, false);
      sources[3].emit('error');
      assert.equal(sources[3].closed, true);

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
    const fakeFetch = async (url, opts) => {
      requests.push({
        url,
        method: (opts && opts.method) || 'GET',
        opts: opts || {},
        body: opts && opts.body ? JSON.parse(opts.body) : null,
      });
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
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
    assert.equal(requests[0].url, '/api/board?workspace=%2Frepo%2Fagy');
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
  });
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

  assertCanonicalAdapter(captured, 'codex', 'codex-view');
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
