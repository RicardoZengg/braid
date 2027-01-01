import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { boardAction, readBoardJobDetail } from '../helpers/native.mjs';
import { startSidecarServer } from '../helpers/sidecar.mjs';
import { FAKE_FILES } from '../helpers/paths.mjs';
import { recoveryTarget, runBraidInHome, withTempWorkspace } from '../helpers/sidebar.mjs';
import { workspaceTrajectoryDir } from '../helpers/state.mjs';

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

function homeEnv(home, extra = {}) {
  return {
    ...process.env,
    BRAID_HOME: home,
    BRAID_CONFIG_DIR: home,
    AGY_BIN: FAKE_FILES.agy,
    CODEX_BIN: FAKE_FILES.codex,
    CLAUDE_BIN: FAKE_FILES.claude,
    DSH_BIN: FAKE_FILES.dsh,
    GROK_BIN: FAKE_FILES.grok,
    ...extra,
  };
}

test('P0.2: sidecar security guards DNS rebinding, CSRF origin, and strict read auth', async () => {
  await withTempWorkspace(async ({ repo, home }) => {
    const sidecar = await startSidecarServer({
      port: 0,
      token: 'v3-tok',
      workspaceFallback: repo,
      strictReadAuth: true,
      env: homeEnv(home),
    });
    try {
      const denied = await rawHttpRequest({
        port: sidecar.port,
        reqPath: '/',
        headers: { Host: 'rebind.attacker.test:1234' },
      });
      assert.equal(denied.status, 403);

      for (const host of [
        `127.0.0.1:${sidecar.port}`,
        `localhost:${sidecar.port}`,
        `sub.localhost:${sidecar.port}`,
        `[::1]:${sidecar.port}`,
      ]) {
        const allowed = await rawHttpRequest({
          port: sidecar.port,
          reqPath: '/',
          headers: { Host: host },
        });
        assert.equal(allowed.status, 200, `Host ${host} must be allowed`);
      }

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

      const crossOriginRead = await fetch(`${sidecar.url}/api/board`, {
        headers: { 'X-Sidecar-Token': 'v3-tok', Origin: 'https://attacker.test' },
      });
      assert.equal(crossOriginRead.status, 403);

      const crossSiteRead = await fetch(`${sidecar.url}/api/board`, {
        headers: { 'X-Sidecar-Token': 'v3-tok', 'sec-fetch-site': 'cross-site' },
      });
      assert.equal(crossSiteRead.status, 403);

      const sameOriginRead = await fetch(`${sidecar.url}/api/board`, {
        headers: {
          'X-Sidecar-Token': 'v3-tok',
          Origin: `http://127.0.0.1:${sidecar.port}`,
        },
      });
      assert.equal(sameOriginRead.status, 200);

      const sameOriginPost = await fetch(`${sidecar.url}/api/ctl`, {
        method: 'POST',
        headers: {
          'X-Sidecar-Token': 'v3-tok',
          Origin: `http://127.0.0.1:${sidecar.port}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ action: 'list', workspace: repo }),
      });
      assert.equal(sameOriginPost.status, 200, await sameOriginPost.clone().text());
    } finally {
      await sidecar.close();
    }

    const extraHost = await startSidecarServer({
      port: 0,
      token: 'v3-tok',
      workspaceFallback: repo,
      allowedHosts: 'rebind.attacker.test',
      env: homeEnv(home),
    });
    try {
      const allowed = await rawHttpRequest({
        port: extraHost.port,
        reqPath: '/',
        headers: { Host: 'rebind.attacker.test:1234' },
      });
      assert.equal(allowed.status, 200);
    } finally {
      await extraHost.close();
    }
  });
});

test('P0.1 & P0.3: timeouts.send and base_head diff survive a follow-up commit', async () => {
  await withTempWorkspace(async ({ repo, home }) => {
    const env = homeEnv(home);
    fs.writeFileSync(
      path.join(home, 'config.json'),
      JSON.stringify({ timeouts: { send: '15m', ask: '45s' } })
    );
    const sent = runBraidInHome(['send', '--to', 'agy', '--json', '--prompt', 'Timeout check'], {
      cwd: repo,
      home,
      env: { AGY_BIN: FAKE_FILES.agy },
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

    const editJob = runBraidInHome(['send', '--to', 'agy', '--json', '--prompt', 'Touch tracked'], {
      cwd: repo,
      home,
    });
    assert.equal(editJob.code, 0, editJob.stderr);
    const editId = JSON.parse(editJob.stdout).job_id;
    assert.equal(runBraidInHome(['wait', editId, '--timeout', '30s'], { cwd: repo, home }).code, 0);
    fs.writeFileSync(tracked, 'v2\n', 'utf8');
    spawnSync('git', ['add', 'tracked.txt'], { cwd: repo });
    spawnSync('git', ['commit', '-m', 'commit after job'], { cwd: repo });

    const diffRes = await boardAction(
      {
        surface: 'global',
        action: 'diff',
        payload: {
          workspace: repo,
          trajectoryId: path.basename(workspaceTrajectoryDir(repo)),
          id: editId,
        },
      },
      null,
      { env }
    );
    assert.equal(diffRes.ok, true);
    assert.ok(diffRes.base_head, 'should retain base_head');
  });
});

test('P1.1 & P1.3: continue/restart actions work and reject a stale source', async () => {
  await withTempWorkspace(async ({ repo, home }) => {
    const env = homeEnv(home);
    const sidecar = await startSidecarServer({
      port: 0,
      token: 'act-tok',
      workspaceFallback: repo,
      env,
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

      const detailFor = (id) => {
        const detail = readBoardJobDetail(repo, id, { env });
        assert.equal(detail.ok, true, detail.error);
        return detail;
      };

      // Direct POST /api/continue
      const contRes = await fetch(`${sidecar.url}/api/continue`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': 'act-tok' },
        body: JSON.stringify({
          workspace: repo,
          id: jobId,
          ...recoveryTarget(detailFor(jobId).job),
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
            ...recoveryTarget(detailFor(id).job),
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
      await sidecar.close();
    }
  });
});

test('BUG-19 worktrees created inside a linked worktree share the main repo bucket', async () => {
  await withTempWorkspace(async ({ repo, home }) => {
    initGitCommit(repo);
    const firstRes = runBraidInHome(
      [
        'send',
        '--to',
        'codex',
        '--readonly',
        '--json',
        '--worktree',
        'base-wt',
        '--prompt',
        'Base',
      ],
      { cwd: repo, home }
    );
    assert.equal(firstRes.code, 0, firstRes.stderr);
    const first = JSON.parse(firstRes.stdout);
    assert.ok(first.worktree_path && fs.existsSync(first.worktree_path));
    assert.equal(
      runBraidInHome(['wait', first.job_id, '--timeout', '20s'], { cwd: repo, home }).code,
      0
    );

    const nestedRes = runBraidInHome(
      [
        'send',
        '--to',
        'codex',
        '--readonly',
        '--json',
        '--worktree',
        'nested-wt',
        '--prompt',
        'Nested',
      ],
      { cwd: first.worktree_path, home }
    );
    assert.equal(nestedRes.code, 0, nestedRes.stderr);
    const nested = JSON.parse(nestedRes.stdout);
    assert.ok(nested.worktree_path && fs.existsSync(nested.worktree_path));
    assert.equal(path.dirname(nested.worktree_path), path.dirname(first.worktree_path));
    assert.equal(
      runBraidInHome(['wait', nested.job_id, '--timeout', '20s'], { cwd: repo, home }).code,
      0
    );

    const cleanedRes = runBraidInHome(['worktree', 'cleanup', 'nested-wt', '--force', '--json'], {
      cwd: first.worktree_path,
      home,
    });
    const cleaned = JSON.parse(cleanedRes.stdout);
    assert.equal(cleaned.ok, true, JSON.stringify(cleaned));
    assert.equal(fs.existsSync(nested.worktree_path), false);
  });
});

test('P1.4: managed git worktree out-of-tree, .env mirror, safe dirty cleanup', async () => {
  await withTempWorkspace(async ({ repo, home }) => {
    initGitCommit(repo);
    fs.writeFileSync(path.join(repo, '.env'), 'TEST_KEY=123\n', 'utf8');
    const sent = runBraidInHome(
      [
        'send',
        '--to',
        'agy',
        '--readonly',
        '--json',
        '--worktree',
        'feat-v3',
        '--mirror-env',
        '--prompt',
        'Worktree check',
      ],
      { cwd: repo, home }
    );
    assert.equal(sent.code, 0, sent.stderr);
    const wt = JSON.parse(sent.stdout);
    assert.ok(wt.worktree_path, 'expected a worktree path');
    assert.equal(fs.existsSync(wt.worktree_path), true);
    assert.equal(wt.worktree_branch, 'braid/feat-v3');
    assert.equal(fs.readFileSync(path.join(wt.worktree_path, '.env'), 'utf8'), 'TEST_KEY=123\n');
    assert.equal(
      runBraidInHome(['wait', wt.job_id, '--timeout', '20s'], { cwd: repo, home }).code,
      0
    );

    const listedRes = runBraidInHome(['worktree', 'list', '--json'], { cwd: repo, home });
    assert.equal(listedRes.code, 0, listedRes.stderr);
    const listed = JSON.parse(listedRes.stdout);
    assert.equal(listed.ok, true);
    assert.equal(listed.worktrees.length, 1);
    assert.equal(listed.worktrees[0].name, 'feat-v3');

    // Dirty file blocks non-forced cleanup
    fs.writeFileSync(path.join(wt.worktree_path, 'dirty.txt'), 'unsaved\n', 'utf8');
    const refusedRes = runBraidInHome(['worktree', 'cleanup', 'feat-v3', '--json'], {
      cwd: repo,
      home,
    });
    const refused = JSON.parse(refusedRes.stdout);
    assert.equal(refused.ok, false);
    assert.equal(refused.dirty, true);

    // Escape path outside managed bucket is always refused
    const escapedRes = runBraidInHome(['worktree', 'cleanup', repo, '--force', '--json'], {
      cwd: repo,
      home,
    });
    assert.equal(JSON.parse(escapedRes.stdout).ok, false);

    // Forced cleanup removes worktree and branch cleanly
    const cleanedRes = runBraidInHome(['worktree', 'cleanup', 'feat-v3', '--force', '--json'], {
      cwd: repo,
      home,
    });
    const cleaned = JSON.parse(cleanedRes.stdout);
    assert.equal(cleaned.ok, true, JSON.stringify(cleaned));
    assert.equal(fs.existsSync(wt.worktree_path), false);
  });
});
