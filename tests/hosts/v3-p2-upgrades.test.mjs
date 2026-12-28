import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { inspectLocalHygiene, pruneExpiredJobs } from '../../src/doctor-hygiene.mjs';
import { detectSensitiveMatches, redactSensitiveText } from '../../src/guardrails.mjs';
import { buildHandoffPrompt, launchHandoffJob } from '../../src/handoff.mjs';
import { loadState, updateState } from '../../src/job-store.mjs';
import { callTool, TOOLS } from '../../src/mcp/tools.mjs';
import { readBoardJobDetail } from '../../src/sidebar-state.mjs';
import { startSidecarServer } from '../../src/sidecar/server.mjs';
import { collectUsageLedger, normalizeJobUsage } from '../../src/usage-ledger.mjs';
import {
  computeVerificationFreshness,
  runWorkspaceVerification,
} from '../../src/verify-runner.mjs';
import { BRAID_BIN, FAKE_FILES } from '../helpers/paths.mjs';
import { recoveryTarget, runBraidInHome, withTempWorkspace } from '../helpers/sidebar.mjs';

function initCommit(repo) {
  spawnSync('git', ['config', 'user.email', 'test@braid.local'], { cwd: repo });
  spawnSync('git', ['config', 'user.name', 'Braid Test'], { cwd: repo });
  fs.writeFileSync(path.join(repo, 'app.txt'), 'v1\n', 'utf8');
  spawnSync('git', ['add', 'app.txt'], { cwd: repo });
  assert.equal(spawnSync('git', ['commit', '-m', 'init'], { cwd: repo }).status, 0);
}

test('P2.1: cross-harness handoff keeps thread_id, parent caller, API & MCP', async () => {
  assert.ok(TOOLS.some((t) => t.name === 'braid_handoff'));

  await withTempWorkspace(async ({ repo, home }) => {
    const prevHome = process.env.BRAID_HOME;
    const prevCfg = process.env.BRAID_CONFIG_DIR;
    const prevAgy = process.env.AGY_BIN;
    const prevCodex = process.env.CODEX_BIN;
    process.env.BRAID_HOME = home;
    process.env.BRAID_CONFIG_DIR = home;
    process.env.AGY_BIN = FAKE_FILES.agy;
    process.env.CODEX_BIN = FAKE_FILES.codex;
    initCommit(repo);

    const sidecar = await startSidecarServer({
      port: 0,
      token: 'ho-tok',
      workspaceFallback: repo,
      quiet: true,
    });
    try {
      const first = runBraidInHome(
        ['send', '--to', 'agy', '--json', '--prompt', 'Plan feature X'],
        {
          cwd: repo,
          home,
          env: { ANTIGRAVITY_CONVERSATION_ID: 'agy-parent-42' },
        }
      );
      assert.equal(first.code, 0, first.stderr);
      const id1 = JSON.parse(first.stdout).job_id;
      assert.equal(runBraidInHome(['wait', id1, '--timeout', '10s'], { cwd: repo, home }).code, 0);

      const job1 = loadState(repo).jobs.find((j) => j.id === id1);
      const assembled = buildHandoffPrompt({ prevJob: job1, root: repo, note: 'Implement step 2' });
      assert.match(assembled, /\[braid handoff — unreviewed prior context\]/);
      assert.match(assembled, /Plan feature X/);
      assert.match(assembled, /Implement step 2/);

      const hoRes = await fetch(`${sidecar.url}/api/handoff`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': 'ho-tok' },
        body: JSON.stringify({
          workspace: repo,
          id: id1,
          ...recoveryTarget(readBoardJobDetail(repo, id1).job),
          to: 'codex',
          prompt: 'Continue implementation on codex',
        }),
      });
      assert.equal(hoRes.status, 200, await hoRes.clone().text());
      const hoJson = await hoRes.json();
      assert.equal(hoJson.ok, true);
      assert.equal(hoJson.handed_off_from, id1);
      assert.equal(hoJson.target, 'codex');
      assert.equal(hoJson.thread_id, job1.thread_id || id1);

      assert.equal(
        runBraidInHome(['wait', hoJson.job_id, '--timeout', '10s'], { cwd: repo, home }).code,
        0
      );
      const detail2 = readBoardJobDetail(repo, hoJson.job_id);
      assert.equal(detail2.ok, true);
      assert.ok(detail2.thread_job_ids.includes(id1));
      assert.equal(detail2.job.handed_off_from, id1);
    } finally {
      if (prevHome === undefined) delete process.env.BRAID_HOME;
      else process.env.BRAID_HOME = prevHome;
      if (prevCfg === undefined) delete process.env.BRAID_CONFIG_DIR;
      else process.env.BRAID_CONFIG_DIR = prevCfg;
      if (prevAgy === undefined) delete process.env.AGY_BIN;
      else process.env.AGY_BIN = prevAgy;
      if (prevCodex === undefined) delete process.env.CODEX_BIN;
      else process.env.CODEX_BIN = prevCodex;
      await sidecar.close();
    }
  });
});

test('P2.2: --verify records pass/fail evidence and detects stale edits', async () => {
  await withTempWorkspace(async ({ repo, home }) => {
    const prevHome = process.env.BRAID_HOME;
    process.env.BRAID_HOME = home;
    try {
      initCommit(repo);

      const vPass = runWorkspaceVerification({ command: 'node -e "console.log(42)"', cwd: repo });
      assert.equal(vPass.ok, true);
      assert.equal(vPass.exit_code, 0);
      assert.match(vPass.stdout_tail, /42/);
      assert.equal(computeVerificationFreshness(vPass, repo), 'current');

      // Modifying a tracked file flips freshness to stale
      fs.writeFileSync(path.join(repo, 'app.txt'), 'v2-changed\n', 'utf8');
      assert.equal(computeVerificationFreshness(vPass, repo), 'stale');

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
      const detail = readBoardJobDetail(repo, jobId);
      assert.equal(detail.ok, true);
      assert.equal(detail.verification?.ok, true);
      assert.equal(detail.verification_freshness, 'current');
      fs.writeFileSync(path.join(repo, 'app.txt'), 'v3-stale\n', 'utf8');
      const staleDetail = readBoardJobDetail(repo, jobId);
      assert.equal(staleDetail.verification_freshness, 'stale');
    } finally {
      if (prevHome === undefined) delete process.env.BRAID_HOME;
      else process.env.BRAID_HOME = prevHome;
    }
  });
});

test('P2.3: guardrails redact secrets, usage ledger normalizes, prune safe', async () => {
  const sample =
    'key=sk-proj-1234567890abcdefghij123456 ' +
    'gh=ghp_1234567890abcdefghij1234567890 ' +
    'aws=AKIA1234567890ABCDEF ' +
    'Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.abc.def ' +
    'safe_var=hello_world';
  const matches = detectSensitiveMatches(sample);
  assert.equal(matches.count, 4);
  const redacted = redactSensitiveText(sample);
  assert.doesNotMatch(redacted, /sk-proj-/);
  assert.doesNotMatch(redacted, /ghp_/);
  assert.doesNotMatch(redacted, /AKIA1234/);
  assert.doesNotMatch(redacted, /eyJhbGci/);
  assert.match(redacted, /safe_var=hello_world/);

  const n1 = normalizeJobUsage({
    usage: { input_tokens: 100, output_tokens: 50, cached_input_tokens: 20 },
    native: { total_cost_usd: 0.0125 },
  });
  assert.equal(n1.total_tokens, 150);
  assert.equal(n1.cached_tokens, 20);
  assert.equal(n1.cost_usd, 0.0125);

  await withTempWorkspace(async ({ repo, home }) => {
    const prevHome = process.env.BRAID_HOME;
    process.env.BRAID_HOME = home;
    try {
      initCommit(repo);
      // Keep the age sweep out of this test: it asserts on explicit `prune` behaviour only.
      fs.mkdirSync(path.join(repo, '.braid'), { recursive: true });
      fs.writeFileSync(
        path.join(repo, '.braid', 'config.json'),
        JSON.stringify({ maxRetainedDays: 0 })
      );
      const oldIso = new Date(Date.now() - 45 * 24 * 60 * 60 * 1000).toISOString();
      const freshIso = new Date().toISOString();
      updateState((s) => {
        s.jobs.push(
          {
            id: 'old-drop',
            target: 'agy',
            status: 'done',
            started_at: oldIso,
            finished_at: oldIso,
            usage: { input_tokens: 50, output_tokens: 10 },
          },
          {
            id: 'old-archived',
            target: 'codex',
            status: 'done',
            started_at: oldIso,
            finished_at: oldIso,
            archived_at: oldIso,
          },
          {
            id: 'fresh-keep',
            target: 'claude',
            status: 'done',
            started_at: freshIso,
            finished_at: freshIso,
            usage: { input_tokens: 200, output_tokens: 80 },
            native: { total_cost_usd: 0.05 },
          }
        );
      }, repo);

      const ledger = collectUsageLedger({ workspace: repo, days: 30 });
      assert.equal(ledger.totals.jobs, 1);
      assert.equal(ledger.totals.input_tokens, 200);
      assert.equal(ledger.totals.cost_usd, 0.05);

      const hygiene = inspectLocalHygiene(repo);
      assert.equal(hygiene.jobs.total, 3);
      assert.equal(hygiene.jobs.archived, 1);
      assert.equal(hygiene.state_lock.stale, false);

      const dry = pruneExpiredJobs(repo, { olderThan: '30d', dryRun: true });
      assert.deepEqual(dry.matched_ids, ['old-drop']);
      assert.equal(dry.deleted_ids.length, 0);
      assert.equal(dry.protected_count, 1);

      const applied = pruneExpiredJobs(repo, { olderThan: '30d', dryRun: false });
      assert.deepEqual(applied.deleted_ids, ['old-drop']);
      const remainingIds = loadState(repo).jobs.map((j) => j.id);
      assert.deepEqual(remainingIds.sort(), ['fresh-keep', 'old-archived']);
    } finally {
      if (prevHome === undefined) delete process.env.BRAID_HOME;
      else process.env.BRAID_HOME = prevHome;
    }
  });
});

test('W1-7 braid_handoff readonly:false overrides a readonly parent job', async () => {
  await withTempWorkspace(async ({ repo, home }) => {
    const prevHome = process.env.BRAID_HOME;
    const prevCfg = process.env.BRAID_CONFIG_DIR;
    const prevCodex = process.env.CODEX_BIN;
    process.env.BRAID_HOME = home;
    process.env.BRAID_CONFIG_DIR = home;
    process.env.CODEX_BIN = FAKE_FILES.codex;
    try {
      initCommit(repo);
      const sent = runBraidInHome(
        ['send', '--to', 'agy', '--readonly', '--json', '--prompt', 'Inspect only'],
        { cwd: repo, home }
      );
      assert.equal(sent.code, 0, sent.stderr);
      const id = JSON.parse(sent.stdout).job_id;
      assert.equal(runBraidInHome(['wait', id, '--timeout', '10s'], { cwd: repo, home }).code, 0);
      assert.equal(loadState(repo).jobs.find((j) => j.id === id).readonly, true);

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
        { env: { ...process.env, BRAID_HOME: home, BRAID_CONFIG_DIR: home } }
      );
      assert.ok(res.content?.length, JSON.stringify(res));
      const handed = loadState(repo).jobs.find((j) => j.handed_off_from === id);
      assert.ok(handed, `handoff job must be recorded: ${JSON.stringify(res)}`);
      assert.equal(handed.readonly, false, 'explicit readonly:false must override the parent');
      assert.equal(
        runBraidInHome(['wait', handed.id, '--timeout', '10s'], { cwd: repo, home }).code,
        0
      );
    } finally {
      if (prevHome === undefined) delete process.env.BRAID_HOME;
      else process.env.BRAID_HOME = prevHome;
      if (prevCfg === undefined) delete process.env.BRAID_CONFIG_DIR;
      else process.env.BRAID_CONFIG_DIR = prevCfg;
      if (prevCodex === undefined) delete process.env.CODEX_BIN;
      else process.env.CODEX_BIN = prevCodex;
    }
  });
});

test('W1-7 launchHandoffJob reads prev jobs from a trajectory dir', async () => {
  await withTempWorkspace(async ({ repo, home }) => {
    const prevHome = process.env.BRAID_HOME;
    const prevCfg = process.env.BRAID_CONFIG_DIR;
    const prevCodex = process.env.CODEX_BIN;
    process.env.BRAID_HOME = home;
    process.env.BRAID_CONFIG_DIR = home;
    process.env.CODEX_BIN = FAKE_FILES.codex;
    const trajDir = path.join(home, 'trajectories', 'legacy-handoff');
    const writeTrajectory = (workspaceRoot, job) =>
      fs.writeFileSync(
        path.join(trajDir, 'state.json'),
        JSON.stringify({ workspace_root: workspaceRoot, jobs: [job] })
      );
    const prevJob = {
      id: 'legacy-ho',
      target: 'agy',
      status: 'done',
      started_at: '2026-12-06T00:00:00.000Z',
      finished_at: '2026-12-06T00:01:00.000Z',
    };
    try {
      initCommit(repo);
      fs.mkdirSync(trajDir, { recursive: true });

      // No workspace and no recorded cwd: never fall back to the daemon cwd.
      writeTrajectory(null, prevJob);
      const missing = launchHandoffJob({ trajectoryDir: trajDir, jobId: 'legacy-ho', to: 'codex' });
      assert.equal(missing.ok, false);
      assert.equal(missing.status, 400);
      assert.match(missing.body.error, /no recorded working directory/u);

      writeTrajectory(null, { ...prevJob, cwd: repo });
      const res = launchHandoffJob({ trajectoryDir: trajDir, jobId: 'legacy-ho', to: 'codex' });
      assert.equal(res.ok, true, JSON.stringify(res.body));
      assert.equal(res.body.handed_off_from, 'legacy-ho');
      assert.equal(
        runBraidInHome(['wait', res.body.job_id, '--timeout', '10s'], { cwd: repo, home }).code,
        0
      );
    } finally {
      if (prevHome === undefined) delete process.env.BRAID_HOME;
      else process.env.BRAID_HOME = prevHome;
      if (prevCfg === undefined) delete process.env.BRAID_CONFIG_DIR;
      else process.env.BRAID_CONFIG_DIR = prevCfg;
      if (prevCodex === undefined) delete process.env.CODEX_BIN;
      else process.env.CODEX_BIN = prevCodex;
    }
  });
});
