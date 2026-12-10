import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { apply as applyDshPlugin } from '../../dsh/index.mjs';
import { workspaceTrajectoryDir } from '../../src/config.mjs';
import { updateState } from '../../src/job-store.mjs';
import { cancelBoardJob } from '../../src/sidebar-state.mjs';
import { ROOT_DIR } from '../helpers/paths.mjs';
import { loadDshClientModule, runBraidInHome, withTempWorkspaces } from '../helpers/sidebar.mjs';

function mountConnectionFetch(services = {}) {
  const routes = new Map();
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
              return () => {};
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
    route: routes.get('/api/braid/ctl'),
    dispose: () => effectDispose?.(),
  };
}

function postJson(route, body) {
  return route.fetch(
    new Request('http://127.0.0.1/api/braid/ctl', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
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

test('DSH ctl pins sessionless workbench writes to the listed trajectory', async () => {
  await withTempWorkspaces(2, async ({ repos: [repoA, repoB], home }) => {
    const jobA = launchHangingJob(repoA, home, 'sess-a');
    const jobB = launchHangingJob(repoB, home, 'sess-b');
    const sessions = new Map([
      ['sess-a', { id: 'sess-a', header: { cwd: repoA }, updatedAt: 1 }],
      ['sess-b', { id: 'sess-b', header: { cwd: repoB }, updatedAt: 2 }],
    ]);
    const mounted = mountConnectionFetch({
      sessions,
      workingDirectory: { defaultDirectory: repoA, get: (s) => s.header?.cwd },
      sandboxPolicy: { workspaceRoot: repoA },
    });

    try {
      const listRes = await postJson(mounted.route, {
        action: 'list',
        scope: 'workspace',
        fallbackLatest: true,
      });
      assert.equal(listRes.status, 200);
      const board = await listRes.json();
      assert.equal(board.jobs[0].id, jobB);
      assert.ok(board.trajectory_id, 'sessionless list must pin a trajectory id');

      // "Whatever workspace is newest right now" must never drive a write.
      const driftRes = await postJson(mounted.route, {
        action: 'archive',
        ids: [jobB],
        fallbackLatest: true,
      });
      assert.equal(driftRes.status, 400);

      // A becomes the newest session after the list rendered; the pinned write stays on B.
      sessions.get('sess-a').updatedAt = Date.now() + 60_000;
      const archiveRes = await postJson(mounted.route, {
        action: 'archive',
        ids: [jobB],
        trajectoryId: board.trajectory_id,
      });
      assert.equal(archiveRes.status, 200);
      const archived = await archiveRes.json();
      assert.equal(archived.ok, true);
      assert.deepEqual(archived.updated, [jobB]);
    } finally {
      await cancelBoardJob(repoA, jobA);
      await cancelBoardJob(repoB, jobB);
      mounted.dispose();
    }
  });
});

test('B10 worktree-only workspace lists and mutates without a primary trajectory', async () => {
  await withTempWorkspaces(1, async ({ repos: [repo], home }) => {
    const gitRun = (args) => {
      const res = spawnSync('git', args, { cwd: repo, encoding: 'utf8', windowsHide: true });
      assert.equal(res.status, 0, res.stderr || `git ${args.join(' ')} failed`);
      return res.stdout.trim();
    };
    gitRun(['config', 'user.email', 'test@braid.local']);
    gitRun(['config', 'user.name', 'Braid Test']);
    fs.writeFileSync(path.join(repo, 'README.md'), 'init\n', 'utf8');
    gitRun(['add', 'README.md']);
    gitRun(['commit', '-m', 'init']);
    const wtPath = path.join(home, 'wt-only');
    gitRun(['worktree', 'add', '-b', 'braid/wt-only', wtPath]);
    const wt = fs.realpathSync.native(wtPath);
    const jobId = 'codex-wt-only-1';
    updateState((state) => {
      state.jobs.push({
        id: jobId,
        target: 'codex',
        status: 'running',
        pid: process.pid,
        cwd: wt,
        started_at: new Date().toISOString(),
      });
    }, wt);
    assert.equal(
      fs.existsSync(path.join(workspaceTrajectoryDir(repo), 'state.json')),
      false,
      'the primary trajectory must not exist yet'
    );

    const mounted = mountConnectionFetch({
      sessions: new Map(),
      sandboxPolicy: { workspaceRoot: repo },
    });
    try {
      const listRes = await postJson(mounted.route, {
        action: 'list',
        scope: 'workspace',
        fallbackLatest: true,
      });
      assert.equal(listRes.status, 200);
      const board = await listRes.json();
      assert.ok(
        board.jobs.some((job) => job.id === jobId),
        'worktree jobs must be listed'
      );
      assert.ok(board.trajectory_id, 'a trajectory that owns state.json must be pinned');

      const archiveRes = await postJson(mounted.route, {
        action: 'archive',
        ids: [jobId],
        trajectoryId: board.trajectory_id,
      });
      assert.equal(archiveRes.status, 200);
      assert.deepEqual((await archiveRes.json()).updated, [jobId]);
    } finally {
      mounted.dispose();
    }
  });
});

test('B10 sessionless workbench pins reads and writes to the listed session', async () => {
  const clientCode = fs.readFileSync(path.join(ROOT_DIR, 'dsh', 'client.js'), 'utf8');
  let capturedAdapter = null;
  const bodies = [];
  const queue = [];
  const saved = {
    document: globalThis.document,
    fetch: globalThis.fetch,
    BraidBoard: globalThis.BraidBoard,
  };
  globalThis.document = undefined;
  globalThis.__braidCap = (adapter) => {
    capturedAdapter = adapter;
  };
  globalThis.fetch = async (_url, init) => {
    bodies.push(JSON.parse(init.body));
    return new Response(JSON.stringify(queue.shift() || { ok: true }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };
  try {
    const stubMount = '(globalThis.__braidCap(adapter), { destroy() {} })';
    const loaded = loadDshClientModule(
      clientCode.replace(/BraidBoard\.mountWorkbench\(node,\s*adapter\)/u, stubMount),
      { runEffects: true, firstRefCurrent: { textContent: '' } }
    );
    const components = new Map();
    loaded.apply({
      effect: (fn) => fn(),
      sidebarRightTabs: { register: () => {} },
      sidebarRight: {},
      slots: {
        inject: (_slot, cb) => cb(),
        register: (meta, comp) => components.set(meta.name, comp),
      },
    });
    const Main = components.get('main');
    assert.ok(Main, 'the workbench main slot must register');
    Main({}).children[0].type({});
    assert.ok(capturedAdapter, 'the sessionless workbench adapter must be built');

    queue.push({
      ok: true,
      trajectory_id: 'traj-b',
      resolved_session_id: 'sess-b',
      jobs: [{ id: 'job-b' }],
    });
    const board = await capturedAdapter.fetchBoard({ scope: 'workspace' });
    assert.equal(bodies[0].fallbackLatest, true, 'the first list resolves the latest session');
    assert.equal(board.trajectory_id, 'traj-b');

    queue.push({ ok: true, job_id: 'job-b' });
    await capturedAdapter.fetchDetail('job-b', {});
    queue.push({ ok: true });
    await capturedAdapter.fetchDiff('job-b');
    queue.push({ ok: true, markdown: '# debrief' });
    await capturedAdapter.exportMarkdown('job-b');
    queue.push({ ok: true, updated: ['job-b'] });
    await capturedAdapter.archiveJobs({ ids: ['job-b'] });

    const pinned = bodies.slice(1);
    assert.deepEqual(
      pinned.map((body) => body.action),
      ['detail', 'diff', 'export-markdown', 'archive']
    );
    for (const body of pinned) {
      assert.equal(body.sessionId, 'sess-b', `${body.action} must stay pinned to session B`);
      assert.equal(body.trajectoryId, 'traj-b');
      assert.equal(body.fallbackLatest, undefined, `${body.action} must not re-resolve latest`);
    }
  } finally {
    delete globalThis.__braidCap;
    Object.assign(globalThis, saved);
  }
});

test('B9 DSH /api/braid/ctl handles legacy trajectories without root or cwd', async () => {
  await withTempWorkspaces(1, async ({ home }) => {
    const trajDir = path.join(home, 'trajectories', 'dsh-legacy-null');
    fs.mkdirSync(path.join(trajDir, 'jobs'), { recursive: true });
    fs.writeFileSync(
      path.join(trajDir, 'state.json'),
      JSON.stringify({
        workspace_root: null,
        jobs: [
          {
            id: 'codex-old-1',
            target: 'codex',
            status: 'done',
            started_at: '2026-01-01T00:00:00.000Z',
            finished_at: '2026-01-01T00:02:00.000Z',
          },
        ],
        sessions: {},
      })
    );
    const mounted = mountConnectionFetch({ sessions: new Map() });
    try {
      const trajId = 'dsh-legacy-null';
      const detail = await postJson(mounted.route, {
        action: 'detail',
        id: 'codex-old-1',
        trajectoryId: trajId,
      });
      assert.equal(detail.status, 200);
      assert.equal((await detail.json()).job_id, 'codex-old-1');

      const md = await postJson(mounted.route, {
        action: 'export-markdown',
        id: 'codex-old-1',
        trajectoryId: trajId,
      });
      assert.equal(md.status, 200);
      assert.match((await md.json()).markdown, /Delegation debrief: codex-old-1/u);

      const arch = await postJson(mounted.route, {
        action: 'archive',
        ids: ['codex-old-1'],
        trajectoryId: trajId,
      });
      assert.equal(arch.status, 200);

      const del = await postJson(mounted.route, {
        action: 'delete',
        ids: ['codex-old-1'],
        trajectoryId: trajId,
      });
      assert.equal(del.status, 200);
      assert.deepEqual(
        JSON.parse(fs.readFileSync(path.join(trajDir, 'state.json'), 'utf8')).jobs,
        []
      );
    } finally {
      mounted.dispose();
    }
  });
});
