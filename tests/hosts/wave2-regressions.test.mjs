import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { executeControlAction } from '../helpers/native.mjs';
import { apply as applyDshPlugin } from '../../dsh/index.mjs';
import { ROOT_DIR } from '../helpers/paths.mjs';
import { workspaceTrajectoryDir } from '../helpers/state.mjs';
import { runBraidInHome, withTempWorkspaces } from '../helpers/sidebar.mjs';

function writeTrajectory(trajDir, state) {
  fs.mkdirSync(path.join(trajDir, 'jobs'), { recursive: true });
  fs.writeFileSync(path.join(trajDir, 'state.json'), JSON.stringify(state, null, 2));
  return trajDir;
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
  await withTempWorkspaces(1, async ({ repos: [repo], home }) => {
    writeTrajectory(workspaceTrajectoryDir(process.cwd()), {
      workspace_root: process.cwd(),
      jobs: [
        {
          id: 'codex-daemon-1',
          target: 'codex',
          status: 'done',
          caller_host: 'cli',
          started_at: new Date().toISOString(),
          finished_at: new Date().toISOString(),
          usage: { input_tokens: 10, output_tokens: 5 },
        },
      ],
      sessions: {},
    });
    const local = runBraidInHome(['usage', '--json'], { cwd: repo, home });
    assert.equal(local.code, 0, local.stderr);
    assert.equal(JSON.parse(local.stdout).totals.jobs, 0);
    const all = runBraidInHome(['usage', '--all', '--json'], { cwd: repo, home });
    assert.equal(all.code, 0, all.stderr);
    assert.ok(JSON.parse(all.stdout).totals.jobs >= 1);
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
