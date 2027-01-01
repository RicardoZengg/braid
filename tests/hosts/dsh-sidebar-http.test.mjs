import test from 'node:test';

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { apply as applyDshPlugin } from '../../dsh/index.mjs';
import { workspaceTrajectoryDir } from '../../src/workspace-paths.mjs';
import { cancelBoardJob } from '../helpers/native.mjs';
import { ROOT_DIR } from '../helpers/paths.mjs';
import {
  cancelTarget,
  loadDshClientModule,
  runBraidInHome,
  withTempWorkspaces,
} from '../helpers/sidebar.mjs';

function mountConnectionFetch(services = {}) {
  const routes = new Map();
  let disposed = false;
  let effectDispose = null;
  applyDshPlugin({
    inject(deps, fn) {
      if (deps[0] !== 'connection') return;
      fn({
        get: (name) => services[name],
        connection: {
          fetch: {
            register(route) {
              routes.set(route.path, route);
              return () => {
                disposed = true;
              };
            },
          },
        },
        effect(factory) {
          effectDispose = factory();
        },
      });
    },
  });
  return {
    // Keep `route` on `/api/braid/ctl` so every pre-existing ctl test stays untouched.
    route: routes.get('/api/braid/ctl'),
    routes,
    dispose: () => effectDispose?.(),
    isDisposed: () => disposed,
  };
}

function parseSseFrame(raw) {
  const event = /^event: (.+)$/mu.exec(raw);
  const data = /^data: (.+)$/mu.exec(raw);
  if (!event) return null;
  return { event: event[1], data: JSON.parse(data ? data[1] : 'null') };
}

function createSseReader(response) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  const readChunk = (timeoutMs) => {
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('SSE read timeout')), timeoutMs);
    });
    return Promise.race([reader.read(), timeout]).finally(() => clearTimeout(timer));
  };
  return {
    async next(timeoutMs = 5000, predicate = () => true) {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        let idx = buffer.indexOf('\n\n');
        while (idx >= 0) {
          const frame = parseSseFrame(buffer.slice(0, idx));
          buffer = buffer.slice(idx + 2);
          if (frame && predicate(frame)) return frame;
          idx = buffer.indexOf('\n\n');
        }
        const remaining = deadline - Date.now();
        if (remaining <= 0) throw new Error('SSE frame timeout');
        const chunk = await readChunk(remaining);
        if (chunk.done) throw new Error('SSE stream closed');
        buffer += decoder.decode(chunk.value, { stream: true });
      }
    },
  };
}

function postJson(route, body) {
  const raw = typeof body === 'string' ? body : JSON.stringify(body);
  return route.fetch(
    new Request('http://127.0.0.1/api/braid/ctl', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: raw,
    })
  );
}

// macOS FSEvents drops a single write made <1ms after `fs.watch()` on a new directory.
function repeatWrite(files, intervalMs = 100) {
  const write = () => {
    for (const file of files) {
      try {
        fs.writeFileSync(file, '{}\n');
      } catch {}
    }
  };
  write();
  const timer = setInterval(write, intervalMs);
  return () => clearInterval(timer);
}

function launchHangingJob(cwd, home, sessionId) {
  const res = runBraidInHome(
    ['send', '--to', 'codex', '--json', '--prompt', `Job for ${sessionId}`],
    {
      cwd,
      home,
      env: {
        FAKE_CODEX_HANG: '1',
        BRAID_CALLER_HOST: 'dsh',
        BRAID_CALLER_SESSION_ID: sessionId,
      },
    }
  );
  assert.equal(res.code, 0, res.stderr);
  return JSON.parse(res.stdout).job_id;
}

test('DSH starts the native bridge on demand and recovers after a failed start', async () => {
  await withTempWorkspaces(1, async ({ repos: [repo], home }) => {
    const previous = process.env.BRAID_BIN_NATIVE;
    process.env.BRAID_BIN_NATIVE = path.join(home, 'missing-braid');
    const mounted = mountConnectionFetch({
      sessions: new Map([['chat', { header: { cwd: repo } }]]),
    });
    const list = () => postJson(mounted.route, { action: 'list', sessionId: 'chat' });
    try {
      const unavailable = await list();
      assert.equal(unavailable.status, 503);
      assert.equal((await unavailable.json()).ok, false);
      if (previous === undefined) delete process.env.BRAID_BIN_NATIVE;
      else process.env.BRAID_BIN_NATIVE = previous;
      const [first, second] = await Promise.all([list(), list()]);
      assert.equal(first.status, 200);
      assert.equal(second.status, 200);
      mounted.dispose();
      assert.equal((await list()).status, 503);
    } finally {
      if (previous === undefined) delete process.env.BRAID_BIN_NATIVE;
      else process.env.BRAID_BIN_NATIVE = previous;
      mounted.dispose();
    }
  });
});

test('DSH /api/braid/ctl registers via connection.fetch and isolates sessions', async () => {
  await withTempWorkspaces(2, async ({ repos: [repoA, repoB], home }) => {
    const jobA = launchHangingJob(repoA, home, 'sess-a');
    const jobB = launchHangingJob(repoB, home, 'sess-b');
    const sessions = new Map([
      ['sess-a', { id: 'sess-a', header: { cwd: repoA } }],
      ['sess-dirless', { id: 'sess-dirless', header: {} }],
    ]);
    const mounted = mountConnectionFetch({
      sessions,
      // Even if workingDirectory.get falls back to repoB, dirless sessions must NOT read repoB
      workingDirectory: { defaultDirectory: repoB, get: (s) => s.header?.cwd || repoB },
      sandboxPolicy: { workspaceRoot: repoB },
      sessionPersistence: {
        stat: async (id) => (id === 'sess-b' ? { header: { cwd: repoB } } : undefined),
      },
    });

    try {
      assert.equal(mounted.route.path, '/api/braid/ctl');
      assert.deepEqual(mounted.route.methods, ['POST']);
      assert.equal(mounted.route.requestBody, 'buffered');

      const listRes = await postJson(mounted.route, { sessionId: 'sess-a', action: 'list' });
      assert.equal(listRes.status, 200);
      assert.equal(listRes.headers.get('cache-control'), 'no-store');
      const listJson = await listRes.json();
      assert.equal(listJson.jobs[0].id, jobA);
      assert.equal(listJson.jobs[0].caller_match, true);
      const forged = await postJson(mounted.route, {
        sessionId: 'sess-a',
        action: 'list',
        workspace: repoB,
        conversationId: 'sess-b',
        host: 'agy',
        liveTitles: { 'dsh:sess-a': 'forged' },
      });
      const trusted = await forged.json();
      assert.equal(trusted.jobs[0].id, jobA);
      assert.equal(trusted.jobs[0].caller_match, true);
      assert.notEqual(trusted.session_titles['sess-a'], 'forged');
      const steer = {
        action: 'steer:receipt',
        id: jobA,
        trajectoryId: listJson.trajectory_id,
        executionId: listJson.jobs[0].execution_id,
        operationId: 'missing',
      };
      const read = await postJson(mounted.route, { ...steer, sessionId: 'sess-a' });
      assert.equal((await read.json()).reason, 'receipt_not_found');
      assert.equal((await postJson(mounted.route, { ...steer, sessionId: 'sess-b' })).status, 400);
      assert.equal(
        (await postJson(mounted.route, { action: 'steer', fallbackLatest: true })).status,
        400
      );

      const persistedRes = await postJson(mounted.route, { sessionId: 'sess-b', action: 'list' });
      assert.equal(persistedRes.status, 200);
      assert.equal((await persistedRes.json()).jobs[0].id, jobB);

      const detailRes = await postJson(mounted.route, {
        sessionId: 'sess-a',
        action: 'detail',
        id: jobA,
      });
      assert.equal(detailRes.status, 200);
      assert.equal((await detailRes.json()).job_id, jobA);

      // Directory-less and unknown sessions must return 404 (never fall back to repoB)
      const dirlessRes = await postJson(mounted.route, {
        sessionId: 'sess-dirless',
        action: 'list',
      });
      assert.equal(dirlessRes.status, 404);
      const unknownRes = await postJson(mounted.route, {
        sessionId: 'unknown-session',
        action: 'cancel',
        id: jobB,
      });
      assert.equal(unknownRes.status, 404);

      // Cross-workspace cancel must fail and leave jobB running
      const readJobB = async () => {
        const response = await postJson(mounted.route, { sessionId: 'sess-b', action: 'list' });
        return (await response.json()).jobs.find((j) => j.id === jobB);
      };
      const crossRes = await postJson(mounted.route, {
        sessionId: 'sess-a',
        action: 'cancel',
        id: jobB,
        ...(await cancelTarget(readJobB)),
      });
      assert.equal(crossRes.status, 400);
      assert.match((await crossRes.json()).error, /repo family/u);
      assert.equal((await readJobB()).status, 'running');

      // Malformed bodies return 400
      assert.equal((await postJson(mounted.route, 'not-json')).status, 400);
      assert.equal((await postJson(mounted.route, [])).status, 400);
      // Strict: no sessionId AND no fallbackLatest must stay a 400.
      assert.equal((await postJson(mounted.route, { action: 'list' })).status, 400);

      // Same-workspace cancel succeeds
      const okCancel = await postJson(mounted.route, {
        sessionId: 'sess-a',
        action: 'cancel',
        id: jobA,
        ...(await cancelTarget(async () => {
          const response = await postJson(mounted.route, { sessionId: 'sess-a', action: 'list' });
          return (await response.json()).jobs.find((j) => j.id === jobA);
        })),
      });
      assert.equal(okCancel.status, 200, await okCancel.clone().text());
      assert.equal((await okCancel.json()).status, 'canceled');

      assert.equal(mounted.isDisposed(), false);
      mounted.dispose();
      assert.equal(mounted.isDisposed(), true);
    } finally {
      mounted.dispose();
      await cancelBoardJob(repoA, jobA);
      await cancelBoardJob(repoB, jobB);
    }
  });
});

test('DSH /api/braid/events streams SSE, isolates sessions, and pushes mutations', async () => {
  await withTempWorkspaces(1, async ({ repos: [repoA], home }) => {
    const jobA = launchHangingJob(repoA, home, 'sess-a');
    const mounted = mountConnectionFetch({
      sessions: new Map([['sess-a', { id: 'sess-a', header: { cwd: repoA } }]]),
    });
    try {
      assert.equal(mounted.route.path, '/api/braid/ctl');
      const events = mounted.routes.get('/api/braid/events');
      assert.equal(events.path, '/api/braid/events');
      assert.deepEqual(events.methods, ['GET']);

      const eventsUrl = 'http://127.0.0.1/api/braid/events';
      // Strict session isolation: no valid selector never leaks another workspace.
      const missing = await events.fetch(new Request(eventsUrl));
      assert.equal(missing.status, 400);
      const unknownSession = await events.fetch(new Request(`${eventsUrl}?sessionId=nope`));
      assert.equal(unknownSession.status, 404);
      assert.equal((await unknownSession.json()).ok, false);
      const unknownTrajectory = await events.fetch(new Request(`${eventsUrl}?trajectoryId=nope`));
      assert.equal(unknownTrajectory.status, 404);

      const abort = new AbortController();
      const streamRes = await events.fetch(
        new Request(`${eventsUrl}?sessionId=sess-a`, {
          signal: abort.signal,
        })
      );
      assert.equal(streamRes.status, 200);
      assert.match(streamRes.headers.get('content-type'), /^text\/event-stream/u);
      assert.equal(streamRes.headers.get('cache-control'), 'no-cache, no-store, no-transform');
      assert.equal(streamRes.headers.get('x-accel-buffering'), 'no');

      const reader = createSseReader(streamRes);
      const ready = await reader.next();
      assert.equal(ready.event, 'ready');
      assert.equal(ready.data.ok, true);

      // A mutating ctl action pushes board_changed without waiting for polling.
      const cancelRes = await postJson(mounted.route, {
        sessionId: 'sess-a',
        action: 'cancel',
        id: jobA,
        ...(await cancelTarget(async () => {
          const response = await postJson(mounted.route, { sessionId: 'sess-a', action: 'list' });
          return (await response.json()).jobs.find((j) => j.id === jobA);
        })),
      });
      assert.equal(cancelRes.status, 200, await cancelRes.clone().text());
      const mutated = await reader.next(5000, (frame) => frame.data?.reason === 'cancel');
      assert.equal(mutated.event, 'board_changed');

      // Live `jobs/` writes carry the extracted jobId hint.
      const jobsDir = path.join(workspaceTrajectoryDir(repoA), 'jobs');
      fs.mkdirSync(jobsDir, { recursive: true });
      const stopWrite = repeatWrite([path.join(jobsDir, 'codex-abc123.events.jsonl')]);
      let jobFrame;
      try {
        jobFrame = await reader.next(
          5000,
          (frame) =>
            frame.data?.jobId === 'codex-abc123' ||
            (frame.data?.jobIds || []).includes('codex-abc123')
        );
      } finally {
        stopWrite();
      }
      assert.equal(jobFrame.event, 'board_changed');
      assert.equal(jobFrame.data.file, 'codex-abc123.events.jsonl');

      // Abort removes the client and closes the stream immediately.
      abort.abort();
      await assert.rejects(() => reader.next(2000, () => false), /closed|timeout/u);

      // fallbackLatest streams too, and plugin unload disposes the hub cleanly.
      const fallbackAbort = new AbortController();
      const fallbackRes = await events.fetch(
        new Request(`${eventsUrl}?fallbackLatest=1`, {
          signal: fallbackAbort.signal,
        })
      );
      assert.equal(fallbackRes.status, 200);
      const fallbackReader = createSseReader(fallbackRes);
      assert.equal((await fallbackReader.next()).event, 'ready');
      fallbackAbort.abort();
      await assert.rejects(() => fallbackReader.next(2000, () => false), /closed|timeout/u);

      assert.equal(mounted.isDisposed(), false);
      mounted.dispose();
      assert.equal(mounted.isDisposed(), true);
    } finally {
      mounted.dispose();
      await cancelBoardJob(repoA, jobA);
    }
  });
});

test('DSH client bundle posts to api/braid/ctl and rejects HTML 200 fallbacks', async () => {
  const clientCode = fs.readFileSync(path.join(ROOT_DIR, 'dsh', 'client.js'), 'utf8');
  assert.doesNotMatch(clientCode, /remote\.commands\.execute/);
  assert.doesNotMatch(clientCode, /\/braid-ctl/);
  assert.match(clientCode, /['"]api\/braid\/ctl['"]/);

  let capturedAdapter = null;
  let capturedReq = null;
  const saved = { document: globalThis.document, fetch: globalThis.fetch };
  globalThis.document = undefined;
  globalThis.fetch = async (url, init) => {
    capturedReq = { url, init };
    return new Response('<html>fallback</html>', {
      status: 200,
      headers: { 'content-type': 'text/html' },
    });
  };
  globalThis.__braidCap = (adapter) => {
    capturedAdapter = adapter;
  };
  try {
    const stubMount = '(globalThis.__braidCap(adapter), { destroy() {} })';
    const loaded = loadDshClientModule(
      clientCode.replace(/BraidBoard\.mount\(node,\s*adapter\)/u, stubMount),
      { runEffects: true, firstRefCurrent: { textContent: '' } }
    );
    let SidebarBody = null;
    loaded.apply({
      effect: (fn) => fn(),
      sidebarRightTabs: { register: () => {} },
      sidebarRight: {},
      slots: {
        inject: (_s, cb) => cb(),
        register: (meta, comp) => {
          if (meta.name === 'sidebar.right.pane.tab') SidebarBody = comp;
        },
      },
    });
    SidebarBody({ sessionId: 'sess-1' }).children[0].type({ sessionId: 'sess-1' });
    assert.ok(capturedAdapter);
    await assert.rejects(() => capturedAdapter.fetchBoard({ scope: 'workspace' }), /non-JSON/i);
    assert.equal(capturedReq.url, 'api/braid/ctl');
    assert.equal(capturedReq.init.method, 'POST');
    assert.deepEqual(JSON.parse(capturedReq.init.body), {
      sessionId: 'sess-1',
      action: 'list',
      scope: 'workspace',
    });
  } finally {
    delete globalThis.__braidCap;
    Object.assign(globalThis, saved);
  }
});

test('DSH /api/braid/ctl handles settings, skill filter, and workspace delete', async () => {
  await withTempWorkspaces(2, async ({ repos: [repoA, repoB], home }) => {
    const savedCfg = process.env.BRAID_CONFIG_DIR;
    const savedHome = process.env.BRAID_HOME;
    process.env.BRAID_CONFIG_DIR = home;
    process.env.BRAID_HOME = home;
    const jobA = launchHangingJob(repoA, home, 'sess-a');
    const jobB = launchHangingJob(repoB, home, 'sess-b');
    const sessions = new Map([
      ['sess-a', { id: 'sess-a', header: { cwd: repoA, title: 'DSH 委派优化会话' } }],
    ]);
    const mounted = mountConnectionFetch({ sessions });

    let skillProviderFactory = null;
    applyDshPlugin({
      inject(deps, fn) {
        if (deps[0] !== 'skills') return;
        fn({
          effect: (cb) => cb(),
          skills: { registerProvider: (factory) => (skillProviderFactory = factory) },
        });
      },
    });

    try {
      const patchRes = await postJson(mounted.route, {
        action: 'settings:patch',
        patch: { agents: { grok: { enabled: false } } },
      });
      assert.equal(patchRes.status, 200);
      assert.equal((await patchRes.json()).enabled_agents.grok, false);

      const getRes = await postJson(mounted.route, { action: 'settings:get' });
      assert.equal(getRes.status, 200);
      assert.equal((await getRes.json()).enabled_agents.grok, false);

      const skills = await skillProviderFactory().list();
      assert.ok(skills.some((s) => s.name === 'braid-agy'));
      assert.ok(!skills.some((s) => s.name === 'braid-grok'));

      const crossDel = await postJson(mounted.route, {
        sessionId: 'sess-a',
        action: 'delete',
        ids: [jobB],
        cancelRunning: true,
      });
      assert.equal(crossDel.status, 404);

      const listARes = await postJson(mounted.route, { sessionId: 'sess-a', action: 'list' });
      assert.equal(listARes.status, 200);
      const listAJson = await listARes.json();
      assert.equal(listAJson.session_titles['sess-a'], 'DSH 委派优化会话');

      const okDel = await postJson(mounted.route, {
        sessionId: 'sess-a',
        action: 'delete',
        ids: [jobA],
        cancelRunning: true,
      });
      assert.equal(okDel.status, 200);
      assert.deepEqual((await okDel.json()).deleted, [jobA]);

      // Phase 2 global & trajectory-scoped ctl actions
      const doctorRes = await postJson(mounted.route, { action: 'doctor' });
      assert.equal(doctorRes.status, 200);
      assert.equal((await doctorRes.json()).ok, true);

      const openRes = await postJson(mounted.route, { action: 'open-config', dryRun: true });
      assert.equal(openRes.status, 200);
      assert.equal((await openRes.json()).dry_run, true);

      const trajListRes = await postJson(mounted.route, { action: 'trajectories:list' });
      assert.equal(trajListRes.status, 200);
      const trajs = (await trajListRes.json()).trajectories;
      const trajB = trajs.find((tr) => tr.workspace_root === repoB);
      assert.ok(trajB, 'expected repoB trajectory in global list');

      // Cross-workspace trajectoryId override works even while sess-a is active
      const jobsBRes = await postJson(mounted.route, {
        sessionId: 'sess-a',
        action: 'trajectory:jobs',
        trajectoryId: trajB.id,
      });
      assert.equal(jobsBRes.status, 200);
      const jobsBJson = await jobsBRes.json();
      assert.ok(jobsBJson.jobs.some((j) => j.id === jobB));

      const diffBRes = await postJson(mounted.route, {
        action: 'diff',
        trajectoryId: trajB.id,
        id: jobB,
      });
      assert.equal(diffBRes.status, 200);
      assert.equal((await diffBRes.json()).ok, true);

      // DSH trajectory:delete rejects non-empty or active trajectory, deletes empty inactive ghost
      const blockDel = await postJson(mounted.route, {
        sessionId: 'sess-a',
        action: 'trajectory:delete',
        trajectoryId: trajB.id,
      });
      assert.equal(blockDel.status, 409);

      const ghostId = 'dsh-empty-ghost-1234';
      const ghostDir = path.join(home, 'trajectories', ghostId);
      fs.mkdirSync(ghostDir, { recursive: true });
      fs.writeFileSync(path.join(ghostDir, 'state.json'), '{"jobs":[]}\n');
      const okTrajDel = await postJson(mounted.route, {
        sessionId: 'sess-a',
        action: 'trajectory:delete',
        trajectoryId: ghostId,
      });
      assert.equal(okTrajDel.status, 200);
      const okTrajDelJson = await okTrajDel.json();
      assert.equal(okTrajDelJson.deleted, true);
      assert.equal(fs.existsSync(ghostDir), false);
    } finally {
      mounted.dispose();
      await cancelBoardJob(repoA, jobA);
      await cancelBoardJob(repoB, jobB);
      if (savedCfg === undefined) delete process.env.BRAID_CONFIG_DIR;
      else process.env.BRAID_CONFIG_DIR = savedCfg;
      if (savedHome === undefined) delete process.env.BRAID_HOME;
      else process.env.BRAID_HOME = savedHome;
    }
  });
});

test('DSH /api/braid/ctl resolves fallbackLatest without a sessionId', async () => {
  await withTempWorkspaces(2, async ({ repos: [repoA, repoB], home }) => {
    const jobA = launchHangingJob(repoA, home, 'sess-a');
    const mounted = mountConnectionFetch({
      sessions: new Map([
        ['sess-older', { id: 'sess-older', header: { cwd: repoB }, updatedAt: 1000 }],
        ['sess-newer', { id: 'sess-newer', header: { cwd: repoA }, updatedAt: 2000 }],
        ['sess-dirless', { id: 'sess-dirless', header: {}, updatedAt: 3000 }],
      ]),
      sandboxPolicy: { workspaceRoot: repoB },
    });
    let policyOnly = null;
    let bare = null;

    try {
      // Omitted fallbackLatest stays a strict 400.
      assert.equal((await postJson(mounted.route, { action: 'list' })).status, 400);
      assert.equal(
        (await postJson(mounted.route, { action: 'list', fallbackLatest: false })).status,
        400
      );

      // fallbackLatest resolves the most recently updated live session with a valid cwd.
      const latest = await postJson(mounted.route, { action: 'list', fallbackLatest: true });
      assert.equal(latest.status, 200);
      const latestJson = await latest.json();
      assert.ok(latestJson.jobs.some((j) => j.id === jobA));

      // With no live sessions, the sandbox workspace root is used.
      policyOnly = mountConnectionFetch({
        sessions: new Map(),
        sandboxPolicy: { workspaceRoot: repoB },
      });
      const policyRes = await postJson(policyOnly.route, { action: 'list', fallbackLatest: true });
      assert.equal(policyRes.status, 200);

      // With no live sessions and no sandbox policy, the newest trajectory workspace is used.
      bare = mountConnectionFetch({});
      const bareRes = await postJson(bare.route, { action: 'list', fallbackLatest: true });
      assert.equal(bareRes.status, 200);
      const bareJson = await bareRes.json();
      assert.ok(bareJson.jobs.some((j) => j.id === jobA));
    } finally {
      mounted.dispose();
      policyOnly?.dispose();
      bare?.dispose();
      await cancelBoardJob(repoA, jobA);
    }
  });
});

test('dsh/client.js registers DSH 0.2.2 slots and the unified BraidEmblem', () => {
  const clientCode = fs.readFileSync(path.join(ROOT_DIR, 'dsh', 'client.js'), 'utf8');

  // Scope the palette assertions to the BraidEmblem component only (target icons reuse
  // some legacy colors, e.g. the flow glyph).
  const emblemStart = clientCode.indexOf('function BraidEmblem');
  const emblemEnd = clientCode.indexOf('function BraidTabTitle');
  assert.ok(emblemStart > 0 && emblemEnd > emblemStart, 'expected a BraidEmblem definition');
  const emblemCode = clientCode.slice(emblemStart, emblemEnd);

  // Unified emblem: dark rounded square + 4 woven strands with knockout gaps.
  assert.match(emblemCode, /#15192A/);
  assert.match(emblemCode, /rotate\(45\)/);
  for (const strand of ['#F07167', '#2EC4B6', '#4EA8DE', '#F4B942']) {
    assert.ok(emblemCode.includes(strand), `expected strand color ${strand}`);
  }
  // The old blue/green/yellow pixel emblem must be gone from the emblem itself.
  for (const legacy of ['#3B35B5', '#4C46CC', '#00C48C', '#00B4FF', '#FFE03D']) {
    assert.equal(emblemCode.includes(legacy), false, `legacy emblem color ${legacy} still present`);
  }
  assert.equal(emblemCode.includes('shapeRendering'), false, 'pixel crispEdges emblem removed');

  const loadedModule = loadDshClientModule(clientCode);
  const slotMeta = [];
  const slotComponents = new Map();
  loadedModule.apply({
    effect: (fn) => fn(),
    sidebarRightTabs: { register: () => {} },
    sidebarRight: {},
    slots: {
      inject: (_slot, cb) => cb(),
      register: (meta, comp) => {
        slotMeta.push(meta);
        slotComponents.set(meta.name, comp);
      },
    },
  });

  const byName = (name) => slotMeta.find((m) => m.name === name);
  assert.equal(byName('main').key, 'braid');
  assert.equal(byName('sidebar.panellist').id, 'braid');
  assert.equal(byName('sidebar.panellist').order, 18);
  assert.equal(byName('sidebar.panellist').label(), 'Braid');
  assert.equal(byName('settings.section.icon').id, 'braid');

  // The panellist + settings icon renderers both produce the emblem honoring owner.size.
  const panelRender = slotComponents.get('sidebar.panellist');
  const emblem = panelRender({ size: 22 });
  assert.equal(emblem.props.size, 22);
  assert.equal(panelRender({}).props.size, 16);
  assert.equal(slotComponents.get('settings.section.icon')({ size: 12 }).props.size, 12);
});
