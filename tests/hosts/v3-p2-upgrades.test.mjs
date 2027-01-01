import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { callTool, rpcSync } from '../helpers/mcp.mjs';
import { startSidecarServer } from '../helpers/sidecar.mjs';
import { loadState, updateState } from '../helpers/state.mjs';
import { BRAID_BIN, FAKE_FILES } from '../helpers/paths.mjs';
import { runBraidInHome, withTempWorkspace } from '../helpers/sidebar.mjs';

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
    DSH_HOME: path.join(home, 'dsh'),
    CODEX_HOME: path.join(home, 'codex'),
    CLAUDE_CONFIG_DIR: path.join(home, 'claude'),
    GROK_HOME: path.join(home, 'grok'),
    ...extra,
  };
}

function initCommit(repo) {
  spawnSync('git', ['config', 'user.email', 'test@braid.local'], { cwd: repo });
  spawnSync('git', ['config', 'user.name', 'Braid Test'], { cwd: repo });
  fs.writeFileSync(path.join(repo, 'app.txt'), 'v1\n', 'utf8');
  spawnSync('git', ['add', 'app.txt'], { cwd: repo });
  assert.equal(spawnSync('git', ['commit', '-m', 'init'], { cwd: repo }).status, 0);
}

async function sidecarDetail(server, repo, id, token) {
  const res = await fetch(
    `${server.url}/api/job?workspace=${encodeURIComponent(repo)}&id=${encodeURIComponent(id)}`,
    { headers: token ? { 'X-Sidecar-Token': token } : {} }
  );
  assert.equal(res.status, 200, await res.clone().text());
  const body = await res.json();
  assert.equal(body.ok, true, JSON.stringify(body));
  return body;
}

test('P2.1: cross-harness handoff keeps thread_id, parent caller, API & MCP', async () => {
  await withTempWorkspace(async ({ repo, home }) => {
    const env = homeEnv(home);
    const tools = rpcSync('tools/list', {}, { env }).tools;
    assert.ok(tools.some((tool) => tool.name === 'braid_handoff'));
    initCommit(repo);

    const sidecar = await startSidecarServer({
      port: 0,
      token: 'ho-tok',
      workspaceFallback: repo,
      env,
    });
    try {
      const first = runBraidInHome(
        ['send', '--to', 'agy', '--json', '--prompt', 'Plan feature X'],
        { cwd: repo, home, env: { ANTIGRAVITY_CONVERSATION_ID: 'agy-parent-42' } }
      );
      assert.equal(first.code, 0, first.stderr);
      const id1 = JSON.parse(first.stdout).job_id;
      assert.equal(runBraidInHome(['wait', id1, '--timeout', '10s'], { cwd: repo, home }).code, 0);
      const job1 = loadState(repo).jobs.find((job) => job.id === id1);

      const detail1 = await sidecarDetail(sidecar, repo, id1, 'ho-tok');
      const hoRes = await fetch(`${sidecar.url}/api/handoff`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': 'ho-tok' },
        body: JSON.stringify({
          workspace: repo,
          id: id1,
          trajectoryId: detail1.job.trajectory_id,
          executionId: detail1.job.execution_id,
          recoveryRevision: detail1.job.recovery.revision,
          to: 'codex',
          prompt: 'Implement step 2',
        }),
      });
      assert.equal(hoRes.status, 200, await hoRes.clone().text());
      const hoJson = await hoRes.json();
      assert.equal(hoJson.ok, true);
      assert.equal(hoJson.handed_off_from, id1);
      assert.equal(hoJson.target, 'codex');
      assert.equal(hoJson.thread_id, job1.thread_id || id1);

      const handed = loadState(repo).jobs.find((job) => job.id === hoJson.job_id);
      assert.ok(handed, 'handoff job must be recorded');
      const spec = JSON.parse(fs.readFileSync(handed.spec_file, 'utf8'));
      assert.match(spec.prompt, /\[braid handoff — unreviewed prior context\]/);
      assert.match(spec.prompt, /Plan feature X/);
      assert.match(spec.prompt, /Implement step 2/);

      assert.equal(
        runBraidInHome(['wait', hoJson.job_id, '--timeout', '10s'], { cwd: repo, home }).code,
        0
      );
      const detail2 = await sidecarDetail(sidecar, repo, hoJson.job_id, 'ho-tok');
      assert.ok(detail2.thread_job_ids.includes(id1));
      assert.equal(detail2.job.handed_off_from, id1);
    } finally {
      await sidecar.close();
    }
  });
});

test('P2.2: --verify records evidence and detects stale edits', async () => {
  await withTempWorkspace(async ({ repo, home }) => {
    const env = homeEnv(home);
    initCommit(repo);
    const sidecar = await startSidecarServer({
      port: 0,
      token: 'verify-tok',
      workspaceFallback: repo,
      env,
    });
    try {
      // End-to-end `braid send --verify`
      const sent = runBraidInHome(
        [
          'send',
          '--to',
          'agy',
          '--verify',
          'node -e "console.log(123)"',
          '--json',
          '--prompt',
          'Verify run',
        ],
        { cwd: repo, home }
      );
      assert.equal(sent.code, 0, sent.stderr);
      const jobId = JSON.parse(sent.stdout).job_id;
      assert.equal(
        runBraidInHome(['wait', jobId, '--timeout', '10s'], { cwd: repo, home }).code,
        0
      );

      const detail = await sidecarDetail(sidecar, repo, jobId, 'verify-tok');
      assert.equal(detail.verification?.ok, true, JSON.stringify(detail));
      assert.equal(detail.verification_freshness, 'current');
      fs.writeFileSync(path.join(repo, 'app.txt'), 'v3-stale\n', 'utf8');
      const staleDetail = await sidecarDetail(sidecar, repo, jobId, 'verify-tok');
      assert.equal(staleDetail.verification_freshness, 'stale');
    } finally {
      await sidecar.close();
    }
  });
});

test('P2.3: usage ledger, doctor hygiene, and prune safety stay black-box', async () => {
  await withTempWorkspace(async ({ repo, home }) => {
    const env = homeEnv(home);
    initCommit(repo);
    const oldIso = new Date(Date.now() - 45 * 24 * 60 * 60 * 1000).toISOString();
    const freshIso = new Date().toISOString();
    updateState((state) => {
      state.jobs.push(
        {
          id: 'old-drop',
          target: 'agy',
          status: 'done',
          caller_host: 'cli',
          started_at: oldIso,
          finished_at: oldIso,
          usage: { input_tokens: 50, output_tokens: 10 },
        },
        {
          id: 'old-archived',
          target: 'codex',
          status: 'done',
          caller_host: 'cli',
          started_at: oldIso,
          finished_at: oldIso,
          archived_at: oldIso,
        },
        {
          id: 'fresh-keep',
          target: 'claude',
          status: 'done',
          caller_host: 'cli',
          started_at: freshIso,
          finished_at: freshIso,
          usage: { input_tokens: 200, output_tokens: 80 },
          native: { total_cost_usd: 0.05 },
        }
      );
    }, repo);

    const usage = runBraidInHome(['usage', '--days', '30', '--json'], { cwd: repo, home });
    assert.equal(usage.code, 0, usage.stderr);
    const ledger = JSON.parse(usage.stdout);
    assert.equal(ledger.totals.jobs, 1);
    assert.equal(ledger.totals.input_tokens, 200);
    assert.equal(ledger.totals.cost_usd, 0.05);

    const doctor = runBraidInHome(['doctor', '--json'], {
      cwd: repo,
      home,
      env: { ...env, BRAID_NO_UPDATE_CHECK: '1' },
    });
    assert.equal(doctor.code, 0, doctor.stderr);
    const hygiene = JSON.parse(doctor.stdout).hygiene;
    assert.equal(hygiene.jobs.total, 3);
    assert.equal(hygiene.jobs.archived, 1);
    assert.equal(hygiene.state_lock.stale, false);

    const dry = runBraidInHome(['prune', '--older-than', '30d', '--dry-run', '--json'], {
      cwd: repo,
      home,
    });
    assert.equal(dry.code, 0, dry.stderr);
    const dryBody = JSON.parse(dry.stdout);
    assert.deepEqual(dryBody.matched_ids, ['old-drop']);
    assert.equal(dryBody.deleted_ids.length, 0);
    assert.equal(dryBody.protected_count, 1);

    const applied = runBraidInHome(['prune', '--older-than', '30d', '--json'], {
      cwd: repo,
      home,
    });
    assert.equal(applied.code, 0, applied.stderr);
    assert.deepEqual(JSON.parse(applied.stdout).deleted_ids, ['old-drop']);
    const remainingIds = loadState(repo)
      .jobs.map((job) => job.id)
      .sort();
    assert.deepEqual(remainingIds, ['fresh-keep', 'old-archived']);
  });
});

test('W1-7 braid_handoff readonly:false overrides a readonly parent job', async () => {
  await withTempWorkspace(async ({ repo, home }) => {
    const env = homeEnv(home);
    initCommit(repo);
    const sent = runBraidInHome(
      ['send', '--to', 'agy', '--readonly', '--json', '--prompt', 'Inspect only'],
      { cwd: repo, home }
    );
    assert.equal(sent.code, 0, sent.stderr);
    const id = JSON.parse(sent.stdout).job_id;
    assert.equal(runBraidInHome(['wait', id, '--timeout', '10s'], { cwd: repo, home }).code, 0);
    assert.equal(loadState(repo).jobs.find((job) => job.id === id).readonly, true);

    const both = runBraidInHome(
      ['handoff', id, '--to', 'codex', '--readonly', '--writable', '--json'],
      { cwd: repo, home }
    );
    assert.equal(both.code, 1);
    assert.match(both.stderr, /cannot combine `--readonly` and `--writable`/u);

    const res = await callTool(
      BRAID_BIN,
      'braid_handoff',
      { cwd: repo, id, to: 'codex', readonly: false },
      { env }
    );
    assert.ok(res.content?.length, JSON.stringify(res));
    const handed = loadState(repo).jobs.find((job) => job.handed_off_from === id);
    assert.ok(handed, `handoff job must be recorded: ${JSON.stringify(res)}`);
    assert.equal(handed.readonly, false, 'explicit readonly:false must override the parent');
    assert.equal(
      runBraidInHome(['wait', handed.id, '--timeout', '10s'], { cwd: repo, home }).code,
      0
    );
  });
});
