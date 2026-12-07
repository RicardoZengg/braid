import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { isSameDirPath, workspaceTrajectoryDir } from '../../src/config.mjs';
import { executeControlAction, resolveControlWorkspace } from '../../src/control-actions.mjs';
import { resolveTrajectoryDirById } from '../../src/job-manage.mjs';
import { createSidecarSseHub } from '../../src/sidecar/sse.mjs';
import { collectUsageLedger } from '../../src/usage-ledger.mjs';
import { apply as applyDshPlugin } from '../../dsh/index.mjs';
import { ROOT_DIR } from '../helpers/paths.mjs';
import { withTempWorkspaces } from '../helpers/sidebar.mjs';

function makeDirLink(target, link) {
  try {
    fs.symlinkSync(target, link, process.platform === 'win32' ? 'junction' : 'dir');
    return true;
  } catch {
    return false;
  }
}

function writeTrajectory(trajDir, state) {
  fs.mkdirSync(path.join(trajDir, 'jobs'), { recursive: true });
  fs.writeFileSync(path.join(trajDir, 'state.json'), JSON.stringify(state, null, 2));
  return trajDir;
}

function createFakeSseClient() {
  const req = new EventEmitter();
  const res = {
    writableEnded: false,
    destroyed: false,
    chunks: [],
    writeHead() {},
    write(chunk) {
      this.chunks.push(chunk);
    },
    end() {
      this.writableEnded = true;
    },
    on() {},
  };
  return { req, res };
}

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
  return { route: routes.get('/api/braid/ctl'), dispose: () => effectDispose?.() };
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

test('W2-2 isSameDirPath canonicalizes symlinks, separators and case', async () => {
  await withTempWorkspaces(1, async ({ home }) => {
    const real = path.join(home, 'real-dir');
    fs.mkdirSync(real, { recursive: true });
    assert.equal(isSameDirPath(real, `${real}${path.sep}.`), true);
    const alias = path.join(home, 'alias-dir');
    if (!makeDirLink(real, alias)) return;
    assert.equal(isSameDirPath(alias, real), true, 'symlinked dirs must compare equal');
  });
});

test('W2-2 a live repo trajectory stays family-resolved when ~/.braid is a symlink', async () => {
  await withTempWorkspaces(1, async ({ repos: [repo], home }) => {
    const alias = path.join(home, 'home-alias');
    if (!makeDirLink(home, alias)) return;
    const trajDir = writeTrajectory(workspaceTrajectoryDir(repo), {
      workspace_root: repo,
      jobs: [],
      sessions: {},
    });
    const id = path.basename(trajDir);
    process.env.BRAID_HOME = alias;
    try {
      const resolved = resolveControlWorkspace({ workspace: repo, trajectoryId: id });
      assert.equal(resolved.ok, true);
      assert.equal(
        resolved.trajectoryDir,
        null,
        'a live repo trajectory must keep repo-family resolution (sibling worktree jobs)'
      );
    } finally {
      process.env.BRAID_HOME = home;
    }
  });
});

test('W2-2 releaseDirWatcher matches a realpath-ed dir under a symlinked home', async () => {
  await withTempWorkspaces(1, async ({ repos: [repo], home }) => {
    const alias = path.join(home, 'home-alias');
    if (!makeDirLink(home, alias)) return;
    const trajDir = writeTrajectory(workspaceTrajectoryDir(repo), {
      workspace_root: repo,
      jobs: [],
      sessions: {},
    });
    process.env.BRAID_HOME = alias;
    const hub = createSidecarSseHub({ heartbeatMs: 60_000, debounceMs: 20 });
    const client = createFakeSseClient();
    try {
      hub.handleRequest(client.req, client.res, { workspace: repo });
      const before = hub.watcherCount();
      assert.ok(before >= 2, `expected dir + jobs watchers, got ${before}`);
      hub.releaseDirWatcher(resolveTrajectoryDirById(path.basename(trajDir)));
      assert.equal(hub.watcherCount(), 0, 'releaseDirWatcher must match the canonical dir');
      assert.doesNotThrow(() =>
        fs.rmSync(trajDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
      );
    } finally {
      hub.close();
      process.env.BRAID_HOME = home;
    }
  });
});

test('W2-3 workspace-scoped control actions reject a missing workspace', async () => {
  const list = await executeControlAction({ action: 'worktree:list', workspace: null });
  assert.equal(list.status, 400);
  const cleanup = await executeControlAction({
    action: 'worktree:cleanup',
    workspace: null,
    payload: { name: 'wt' },
  });
  assert.equal(cleanup.status, 400);
  const approve = await executeControlAction({
    action: 'workflow:approve',
    workspace: null,
    payload: { flowId: 'flow-1' },
  });
  assert.equal(approve.status, 400);
});

test('W2-3 config:set rejects undefined and empty values', async () => {
  await withTempWorkspaces(1, async ({ home }) => {
    for (const value of [undefined, '']) {
      const res = await executeControlAction({
        action: 'config',
        payload: { target: 'codex', key: 'model', value },
      });
      assert.equal(res.status, 400, `value ${String(value)} must be rejected`);
    }
    const cfgFile = path.join(home, 'config.json');
    const raw = fs.existsSync(cfgFile) ? fs.readFileSync(cfgFile, 'utf8') : '';
    assert.equal(raw.includes('undefined'), false, 'literal "undefined" must never be persisted');
  });
});

test('W2-3 continue/restart inside an isolated trajectory never adopt the daemon cwd', async () => {
  await withTempWorkspaces(1, async ({ home }) => {
    const trajDir = writeTrajectory(path.join(home, 'trajectories', 'legacy-nocwd'), {
      workspace_root: null,
      jobs: [
        {
          id: 'codex-nocwd',
          target: 'codex',
          status: 'done',
          conversation_id: 'conv-1',
          started_at: '2026-01-01T00:00:00.000Z',
          finished_at: '2026-01-01T00:01:00.000Z',
        },
      ],
      sessions: {},
    });
    const cont = await executeControlAction({
      action: 'continue',
      workspace: null,
      trajectoryDir: trajDir,
      payload: { id: 'codex-nocwd', prompt: 'go on' },
    });
    assert.equal(cont.status, 400);
    assert.match(cont.body.error, /no recorded workspace/u);
    const restart = await executeControlAction({
      action: 'restart',
      workspace: null,
      trajectoryDir: trajDir,
      payload: { id: 'codex-nocwd' },
    });
    assert.equal(restart.status, 400);
    assert.match(restart.body.error, /no recorded workspace/u);
  });
});

test('W2-4 sessionless DSH settings:get resolves the active workspace config', async () => {
  await withTempWorkspaces(1, async ({ repos: [repo] }) => {
    fs.mkdirSync(path.join(repo, '.braid'), { recursive: true });
    fs.writeFileSync(
      path.join(repo, '.braid', 'config.json'),
      JSON.stringify({ agents: { grok: { enabled: false } } })
    );
    const mounted = mountConnectionFetch({ sandboxPolicy: { workspaceRoot: repo } });
    try {
      const res = await postJson(mounted.route, { action: 'settings:get' });
      assert.equal(res.status, 200);
      assert.equal((await res.json()).enabled_agents.grok, false);
    } finally {
      mounted.dispose();
    }
  });
});

test('W2-4 usage never falls back to the daemon cwd', async () => {
  await withTempWorkspaces(1, async () => {
    writeTrajectory(workspaceTrajectoryDir(process.cwd()), {
      workspace_root: process.cwd(),
      jobs: [
        {
          id: 'codex-daemon-1',
          target: 'codex',
          status: 'done',
          started_at: new Date().toISOString(),
          finished_at: new Date().toISOString(),
          usage: { input_tokens: 10, output_tokens: 5 },
        },
      ],
      sessions: {},
    });
    assert.equal(collectUsageLedger({ workspace: null, allWorkspaces: false }).totals.jobs, 0);
    assert.ok(collectUsageLedger({ workspace: null, allWorkspaces: true }).totals.jobs >= 1);
  });
});

test('W2-4 fallbackLatest always echoes resolved_session_id', async () => {
  await withTempWorkspaces(1, async ({ repos: [repo] }) => {
    const mounted = mountConnectionFetch({
      sessions: new Map([['sess-live', { id: 'sess-live', header: { cwd: repo } }]]),
    });
    try {
      const res = await postJson(mounted.route, { action: 'list', fallbackLatest: true });
      assert.equal(res.status, 200);
      assert.equal((await res.json()).resolved_session_id, 'sess-live');
    } finally {
      mounted.dispose();
    }
    const bare = mountConnectionFetch({});
    try {
      const res = await postJson(bare.route, { action: 'list', fallbackLatest: true });
      const body = await res.json();
      assert.equal(Object.hasOwn(body, 'resolved_session_id'), true);
      assert.equal(body.resolved_session_id, null);
    } finally {
      bare.dispose();
    }
  });
});

test('W2-5 both host bridges disable SSE when the sidecar evicts them', () => {
  const files = [
    path.join(ROOT_DIR, 'src/sidecar/sidecar-bridge.js'),
    path.join(ROOT_DIR, 'dsh/client-bridge.js'),
  ];
  for (const file of files) {
    const code = fs.readFileSync(file, 'utf8');
    assert.match(code, /addEventListener\('evicted'/u, `${file} must listen for 'evicted'`);
    const idx = code.indexOf("addEventListener('evicted'");
    const body = code.slice(idx, idx + 320);
    assert.match(body, /disabled = true/u, `${file} must disable SSE on eviction`);
  }
});
