import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { patchGlobalConfig } from '../../src/config.mjs';
import { readJobWorkspaceDiff } from '../../src/job-manage.mjs';
import { buildFlowChildCountIndex, buildThreadSizeIndex } from '../../src/session-tree.mjs';
import { startSidecarServer } from '../../src/sidecar/server.mjs';
import {
  evaluateSidecarRequest,
  isAllowedHostHeader,
  isAllowedOriginMutation,
} from '../../src/sidecar/security.mjs';
import { createSidecarSseHub } from '../../src/sidecar/sse.mjs';
import {
  cleanupManagedWorktree,
  createManagedWorktree,
  listManagedWorktrees,
} from '../../src/worktree.mjs';
import { FAKE_FILES } from '../helpers/paths.mjs';
import { readBoardJobDetail } from '../../src/sidebar-state.mjs';
import { recoveryTarget, runBraidInHome, withTempWorkspace } from '../helpers/sidebar.mjs';

function initGitCommit(repo, filename = 'README.md', content = 'init\n') {
  spawnSync('git', ['config', 'user.email', 'test@braid.local'], { cwd: repo });
  spawnSync('git', ['config', 'user.name', 'Braid Test'], { cwd: repo });
  fs.writeFileSync(path.join(repo, filename), content, 'utf8');
  spawnSync('git', ['add', filename], { cwd: repo });
  const c = spawnSync('git', ['commit', '-m', `add ${filename}`], { cwd: repo, encoding: 'utf8' });
  assert.equal(c.status, 0, c.stderr || 'git commit failed');
}

function rawHttpRequest({ port, method = 'GET', reqPath = '/', headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: reqPath, headers }, (res) => {
      let data = '';
      res.on('data', (c) => {
        data += c.toString('utf8');
      });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: data }));
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

test('P0.2: sidecar security guards DNS rebinding, CSRF origin, and strict read auth', async () => {
  assert.equal(isAllowedHostHeader('127.0.0.1:4321'), true);
  assert.equal(isAllowedHostHeader('localhost:4321'), true);
  assert.equal(isAllowedHostHeader('sub.localhost:4321'), true);
  assert.equal(isAllowedHostHeader('[::1]:4321'), true);
  assert.equal(isAllowedHostHeader('evil.example.com:4321'), false);
  assert.equal(isAllowedHostHeader('evil.example.com:4321', 'evil.example.com'), true);

  assert.equal(
    isAllowedOriginMutation({
      method: 'POST',
      headers: { host: '127.0.0.1:9999', origin: 'https://evil.example' },
    }),
    false
  );
  assert.equal(
    isAllowedOriginMutation({
      method: 'POST',
      headers: { host: '127.0.0.1:9999', 'sec-fetch-site': 'cross-site' },
    }),
    false
  );
  assert.equal(
    isAllowedOriginMutation({
      method: 'POST',
      headers: { host: '127.0.0.1:9999', origin: 'http://127.0.0.1:9999' },
    }),
    true
  );

  const denied = evaluateSidecarRequest(
    { method: 'GET', headers: { host: '127.0.0.1:9999' } },
    new URL('http://127.0.0.1:9999/api/board'),
    { expectedToken: 'secret-1', strictReadAuth: true }
  );
  assert.equal(denied.ok, false);
  assert.equal(denied.status, 401);

  await withTempWorkspace(async ({ repo }) => {
    const sidecar = await startSidecarServer({
      port: 0,
      token: 'v3-tok',
      workspaceFallback: repo,
      quiet: true,
      strictReadAuth: true,
    });
    try {
      const rebind = await rawHttpRequest({
        port: sidecar.port,
        reqPath: '/',
        headers: { Host: 'rebind.attacker.test:1234' },
      });
      assert.equal(rebind.status, 403);

      const csrf = await rawHttpRequest({
        port: sidecar.port,
        method: 'POST',
        reqPath: '/api/config',
        headers: {
          Host: `127.0.0.1:${sidecar.port}`,
          Origin: 'https://attacker.test',
          'X-Sidecar-Token': 'v3-tok',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ target: 'claude', key: 'model', value: 'opus' }),
      });
      assert.equal(csrf.status, 403);

      const noTokRead = await fetch(`${sidecar.url}/api/board`);
      assert.equal(noTokRead.status, 401);

      const okRead = await fetch(`${sidecar.url}/api/board`, {
        headers: { 'X-Sidecar-Token': 'v3-tok' },
      });
      assert.equal(okRead.status, 200);
    } finally {
      await sidecar.close();
    }
  });
});

test('P0.1 & P0.3: timeouts.send, base_head diff, and O(N) index', async () => {
  const synthetic = [
    { id: 'j1', conversation_id: 'c1', target: 'codex' },
    { id: 'j2', conversation_id: 'c1', continued_from: 'j1', target: 'codex' },
    { id: 'j3', continued_from: 'j2', target: 'codex' },
    { id: 'f1', target: 'flow' },
    { id: 'f1-a', flow_id: 'f1', parent_job_id: 'f1', target: 'agy' },
    { id: 'f1-b', parent_job_id: 'f1-a', target: 'codex' },
  ];
  const tIdx = buildThreadSizeIndex(synthetic);
  assert.equal(tIdx.get('j1'), 3);
  assert.equal(tIdx.get('j2'), 3);
  assert.equal(tIdx.get('j3'), 3);
  const fIdx = buildFlowChildCountIndex(synthetic);
  assert.equal(fIdx.get('f1'), 2);

  await withTempWorkspace(async ({ repo, home }) => {
    const prevHome = process.env.BRAID_HOME;
    const prevCfg = process.env.BRAID_CONFIG_DIR;
    process.env.BRAID_HOME = home;
    process.env.BRAID_CONFIG_DIR = home;
    try {
      patchGlobalConfig({ timeouts: { send: '15m', ask: '45s' } });
      const sent = runBraidInHome(['send', '--to', 'agy', '--json', '--prompt', 'Timeout check'], {
        cwd: repo,
        home,
      });
      assert.equal(sent.code, 0, sent.stderr);
      const parsed = JSON.parse(sent.stdout);
      assert.equal(parsed.timeout, '15m');
      assert.equal(
        runBraidInHome(['wait', parsed.job_id, '--timeout', '30s'], { cwd: repo, home }).code,
        0
      );

      // Anchor diff on recorded base_head even after a follow-up commit
      initGitCommit(repo, 'tracked.txt', 'v1\n');
      const tracked = path.join(repo, 'tracked.txt');

      const editJob = runBraidInHome(
        ['send', '--to', 'agy', '--json', '--prompt', 'Touch tracked'],
        { cwd: repo, home }
      );
      const editId = JSON.parse(editJob.stdout).job_id;
      assert.equal(
        runBraidInHome(['wait', editId, '--timeout', '30s'], { cwd: repo, home }).code,
        0
      );
      fs.writeFileSync(tracked, 'v2\n', 'utf8');
      spawnSync('git', ['add', 'tracked.txt'], { cwd: repo });
      spawnSync('git', ['commit', '-m', 'commit after job'], { cwd: repo });

      const diffRes = readJobWorkspaceDiff(repo, editId);
      assert.equal(diffRes.ok, true);
      assert.ok(diffRes.base_head, 'should retain base_head');
    } finally {
      if (prevHome === undefined) delete process.env.BRAID_HOME;
      else process.env.BRAID_HOME = prevHome;
      if (prevCfg === undefined) delete process.env.BRAID_CONFIG_DIR;
      else process.env.BRAID_CONFIG_DIR = prevCfg;
    }
  });
});

test('P1.1 & P1.3: SSE stream emits ready/board_changed and direct continue/restart', async () => {
  const smallHub = createSidecarSseHub({ maxClients: 1, heartbeatMs: 60_000 });
  const ended = [];
  const fakeRes = () => ({
    writableEnded: false,
    destroyed: false,
    statusCode: 0,
    writeHead(s) {
      this.statusCode = s;
    },
    write() {},
    end(b) {
      this.writableEnded = true;
      ended.push({ status: this.statusCode, body: b });
    },
    on() {},
  });
  const fakeReq = () => ({ on() {} });
  smallHub.handleRequest(fakeReq(), fakeRes(), { workspace: process.cwd() });
  const overflow = fakeRes();
  smallHub.handleRequest(fakeReq(), overflow, { workspace: process.cwd() });
  assert.equal(overflow.statusCode, 503);
  smallHub.close();

  await withTempWorkspace(async ({ repo, home }) => {
    const prevHome = process.env.BRAID_HOME;
    const prevCfg = process.env.BRAID_CONFIG_DIR;
    const prevAgy = process.env.AGY_BIN;
    process.env.BRAID_HOME = home;
    process.env.BRAID_CONFIG_DIR = home;
    process.env.AGY_BIN = FAKE_FILES.agy;
    const sidecar = await startSidecarServer({
      port: 0,
      token: 'act-tok',
      workspaceFallback: repo,
      quiet: true,
    });
    try {
      const first = runBraidInHome(['send', '--to', 'agy', '--json', '--prompt', 'Initial turn'], {
        cwd: repo,
        home,
      });
      assert.equal(first.code, 0, first.stderr);
      const jobId = JSON.parse(first.stdout).job_id;
      assert.equal(
        runBraidInHome(['wait', jobId, '--timeout', '10s'], { cwd: repo, home }).code,
        0
      );

      // Direct POST /api/continue
      const contRes = await fetch(`${sidecar.url}/api/continue`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': 'act-tok' },
        body: JSON.stringify({
          workspace: repo,
          id: jobId,
          ...recoveryTarget(readBoardJobDetail(repo, jobId).job),
          prompt: 'Please address inline review on line 10.',
        }),
      });
      assert.equal(contRes.status, 200, await contRes.clone().text());
      const contJson = await contRes.json();
      assert.equal(contJson.ok, true);
      assert.equal(contJson.continued_from, jobId);
      assert.equal(
        runBraidInHome(['wait', contJson.job_id, '--timeout', '10s'], { cwd: repo, home }).code,
        0
      );

      // Direct POST /api/restart
      const restart = (id) =>
        fetch(`${sidecar.url}/api/restart`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': 'act-tok' },
          body: JSON.stringify({
            workspace: repo,
            id,
            ...recoveryTarget(readBoardJobDetail(repo, id).job),
          }),
        });
      const prior = await restart(jobId);
      assert.equal(prior.status, 409);
      assert.equal((await prior.json()).reason, 'successor_exists');
      const restRes = await restart(contJson.job_id);
      assert.equal(restRes.status, 200, await restRes.clone().text());
      const restJson = await restRes.json();
      assert.equal(restJson.ok, true);
      assert.equal(restJson.restarted_from, contJson.job_id);
      assert.equal(
        runBraidInHome(['wait', restJson.job_id, '--timeout', '10s'], { cwd: repo, home }).code,
        0
      );
    } finally {
      if (prevHome === undefined) delete process.env.BRAID_HOME;
      else process.env.BRAID_HOME = prevHome;
      if (prevCfg === undefined) delete process.env.BRAID_CONFIG_DIR;
      else process.env.BRAID_CONFIG_DIR = prevCfg;
      if (prevAgy === undefined) delete process.env.AGY_BIN;
      else process.env.AGY_BIN = prevAgy;
      await sidecar.close();
    }
  });
});

test('BUG-19 worktrees created inside a linked worktree share the main repo bucket', async () => {
  await withTempWorkspace(async ({ repo, home }) => {
    const prevHome = process.env.BRAID_HOME;
    process.env.BRAID_HOME = home;
    try {
      initGitCommit(repo);
      const first = createManagedWorktree(repo, { name: 'base-wt' });
      const nested = createManagedWorktree(first.path, { name: 'nested-wt' });
      assert.equal(path.dirname(nested.path), path.dirname(first.path));

      const cleaned = cleanupManagedWorktree(first.path, 'nested-wt', { force: true });
      assert.equal(cleaned.ok, true, cleaned.error);
      assert.equal(fs.existsSync(nested.path), false);
    } finally {
      if (prevHome === undefined) delete process.env.BRAID_HOME;
      else process.env.BRAID_HOME = prevHome;
    }
  });
});

test('P1.4: managed git worktree out-of-tree, .env mirror, safe dirty cleanup', async () => {
  await withTempWorkspace(async ({ repo, home }) => {
    const prevHome = process.env.BRAID_HOME;
    process.env.BRAID_HOME = home;
    try {
      initGitCommit(repo);
      fs.writeFileSync(path.join(repo, '.env'), 'TEST_KEY=123\n', 'utf8');
      const wt = createManagedWorktree(repo, { name: 'feat-v3', mirrorEnv: true });
      assert.equal(fs.existsSync(wt.path), true);
      assert.equal(wt.branch, 'braid/feat-v3');
      assert.equal(fs.readFileSync(path.join(wt.path, '.env'), 'utf8'), 'TEST_KEY=123\n');

      const listed = listManagedWorktrees(repo);
      assert.equal(listed.ok, true);
      assert.equal(listed.worktrees.length, 1);
      assert.equal(listed.worktrees[0].name, 'feat-v3');

      // Dirty file blocks non-forced cleanup
      fs.writeFileSync(path.join(wt.path, 'dirty.txt'), 'unsaved\n', 'utf8');
      const refused = cleanupManagedWorktree(repo, 'feat-v3');
      assert.equal(refused.ok, false);
      assert.equal(refused.dirty, true);

      // Escape path outside managed bucket is always refused
      const escaped = cleanupManagedWorktree(repo, repo, { force: true });
      assert.equal(escaped.ok, false);

      // Forced cleanup removes worktree and branch cleanly
      const cleaned = cleanupManagedWorktree(repo, 'feat-v3', { force: true });
      assert.equal(cleaned.ok, true);
      assert.equal(fs.existsSync(wt.path), false);
    } finally {
      if (prevHome === undefined) delete process.env.BRAID_HOME;
      else process.env.BRAID_HOME = prevHome;
    }
  });
});
