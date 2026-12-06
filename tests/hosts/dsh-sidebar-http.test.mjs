import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { apply as applyDshPlugin } from '../../dsh/index.mjs';
import { cancelBoardJob, listWorkspaceBoard } from '../../src/sidebar-state.mjs';
import { ROOT_DIR } from '../helpers/paths.mjs';
import { loadDshClientModule, runBraidInHome, withTempWorkspaces } from '../helpers/sidebar.mjs';

function mountConnectionFetch(services = {}) {
  let registered = null;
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
              registered = route;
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
    route: registered,
    dispose: () => effectDispose?.(),
    isDisposed: () => disposed,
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
      const crossRes = await postJson(mounted.route, {
        sessionId: 'sess-a',
        action: 'cancel',
        id: jobB,
      });
      assert.equal(crossRes.status, 404);
      assert.equal(listWorkspaceBoard(repoB).jobs[0].status, 'running');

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
      });
      assert.equal(okCancel.status, 200);
      assert.equal((await okCancel.json()).status, 'canceled');

      assert.equal(mounted.isDisposed(), false);
      mounted.dispose();
      assert.equal(mounted.isDisposed(), true);
    } finally {
      await cancelBoardJob(repoA, jobA);
      await cancelBoardJob(repoB, jobB);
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
      clientCode.replace('BraidBoard.mount(node, adapter)', stubMount),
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
      const policyOnly = mountConnectionFetch({
        sessions: new Map(),
        sandboxPolicy: { workspaceRoot: repoB },
      });
      const policyRes = await postJson(policyOnly.route, { action: 'list', fallbackLatest: true });
      assert.equal(policyRes.status, 200);

      // With no live sessions and no sandbox policy, the newest trajectory workspace is used.
      const bare = mountConnectionFetch({});
      const bareRes = await postJson(bare.route, { action: 'list', fallbackLatest: true });
      assert.equal(bareRes.status, 200);
      const bareJson = await bareRes.json();
      assert.ok(bareJson.jobs.some((j) => j.id === jobA));
    } finally {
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
