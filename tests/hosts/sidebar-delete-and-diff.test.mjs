import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { runBraidInHome, withTempWorkspace } from '../helpers/sidebar.mjs';
import { startSidecarServer } from '../helpers/sidecar.mjs';
import { executeControlAction, readBoardJobDetail } from '../helpers/native.mjs';
import { loadState, updateState, workspaceStateDir } from '../helpers/state.mjs';

async function withSidecarWorkspace(fn) {
  await withTempWorkspace(async ({ repo, home }) => {
    const savedCfg = process.env.BRAID_CONFIG_DIR;
    const savedHome = process.env.BRAID_HOME;
    process.env.BRAID_CONFIG_DIR = home;
    process.env.BRAID_HOME = home;
    const sidecar = await startSidecarServer({
      port: 0,
      token: 'del-tok',
      workspaceFallback: repo,
      quiet: true,
    });
    try {
      await fn({ repo, home, sidecar });
    } finally {
      if (savedCfg === undefined) delete process.env.BRAID_CONFIG_DIR;
      else process.env.BRAID_CONFIG_DIR = savedCfg;
      if (savedHome === undefined) delete process.env.BRAID_HOME;
      else process.env.BRAID_HOME = savedHome;
      await sidecar.close();
    }
  });
}

function initGitRepoWithCommit(repo) {
  spawnSync('git', ['init'], { cwd: repo, stdio: 'ignore' });
  spawnSync('git', ['config', 'user.email', 'test@braid.local'], { cwd: repo, stdio: 'ignore' });
  spawnSync('git', ['config', 'user.name', 'Braid Test'], { cwd: repo, stdio: 'ignore' });
  fs.writeFileSync(path.join(repo, 'tracked.txt'), 'line1\n', 'utf8');
  spawnSync('git', ['add', 'tracked.txt'], { cwd: repo, stdio: 'ignore' });
  spawnSync('git', ['commit', '-m', 'init'], { cwd: repo, stdio: 'ignore' });
}

function sidecarFetch(url, opts = {}) {
  return fetch(url, { ...opts, headers: { Connection: 'close', ...(opts.headers || {}) } });
}

test('delete cascades a thread, guards running jobs, and enforces sidecar auth', async () => {
  await withSidecarWorkspace(async ({ repo, home, sidecar }) => {
    const t1 = runBraidInHome(['send', '--to', 'agy', '--json', '--prompt', 'Turn one prompt'], {
      cwd: repo,
      home,
    });
    assert.equal(t1.code, 0, t1.stderr);
    const id1 = JSON.parse(t1.stdout).job_id;
    assert.equal(runBraidInHome(['wait', id1, '--timeout', '30s'], { cwd: repo, home }).code, 0);

    const t2 = runBraidInHome(
      ['continue', '--id', id1, '--json', '--prompt', 'Turn two follow-up'],
      { cwd: repo, home }
    );
    assert.equal(t2.code, 0, t2.stderr);
    const id2 = JSON.parse(t2.stdout).job_id;
    assert.equal(runBraidInHome(['wait', id2, '--timeout', '30s'], { cwd: repo, home }).code, 0);

    const d1 = readBoardJobDetail(repo, id1);
    assert.equal(d1.ok, true);
    assert.ok(d1.thread_job_ids.includes(id2), 'the thread enumerates both turns');

    // Oversized results stay truncated in the board detail but intact on the full route.
    const rec1 = loadState(repo).jobs.find((j) => j.id === id1);
    fs.writeFileSync(rec1.result_file, 'A'.repeat(24000));
    assert.equal(readBoardJobDetail(repo, id1).result_truncated, true);
    const fullJson = await (
      await sidecarFetch(`${sidecar.url}/api/job?id=${encodeURIComponent(id1)}&full=1`)
    ).json();
    assert.equal(fullJson.full, true);
    assert.equal(fullJson.result_truncated, false);
    assert.equal(fullJson.result_text.length, 24000);

    // A live worker blocks deletion until it is cancelled.
    const hang = runBraidInHome(['send', '--to', 'codex', '--json', '--prompt', 'Hang task'], {
      cwd: repo,
      home,
      env: { FAKE_CODEX_HANG: '1' },
    });
    const hangId = JSON.parse(hang.stdout).job_id;
    const skipRes = await executeControlAction({
      action: 'delete',
      workspace: repo,
      payload: { ids: [hangId] },
    });
    assert.equal(skipRes.body.deleted.length, 0);
    assert.equal(skipRes.body.skipped_running.length, 1);

    const unauthDel = await sidecarFetch(`${sidecar.url}/api/delete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ids: [id1], includeThread: true }),
    });
    assert.equal(unauthDel.status, 401);

    const delThread = await sidecarFetch(`${sidecar.url}/api/delete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': 'del-tok' },
      body: JSON.stringify({ ids: [id1], includeThread: true }),
    });
    assert.equal(delThread.status, 200);
    assert.deepEqual(new Set((await delThread.json()).deleted), new Set([id1, id2]));
    assert.equal(fs.existsSync(rec1.result_file), false);
  });
});

test('sidecar settings, trajectories, doctor, open-config, and /api/diff work', async () => {
  await withSidecarWorkspace(async ({ repo, home, sidecar }) => {
    const patchRes = await sidecarFetch(`${sidecar.url}/api/settings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': 'del-tok' },
      body: JSON.stringify({ patch: { agents: { grok: { enabled: false } } } }),
    });
    assert.equal(patchRes.status, 200);
    assert.equal((await patchRes.json()).enabled_agents.grok, false);
    assert.equal(
      (await (await sidecarFetch(`${sidecar.url}/api/settings`)).json()).enabled_agents.grok,
      false
    );

    const diffJob = runBraidInHome(
      ['send', '--to', 'codex', '--json', '--prompt', 'Inspect diff job'],
      { cwd: repo, home }
    );
    const diffJobId = JSON.parse(diffJob.stdout).job_id;
    runBraidInHome(['wait', '--id', diffJobId, '--timeout', '15s'], { cwd: repo, home });

    const trajs = await (await sidecarFetch(`${sidecar.url}/api/trajectories`)).json();
    assert.ok(trajs.trajectories.length >= 1);
    assert.equal((await sidecarFetch(`${sidecar.url}/api/doctor`)).status, 200);
    assert.equal((await (await sidecarFetch(`${sidecar.url}/api/doctor`)).json()).ok, true);

    const unauthOpen = await sidecarFetch(`${sidecar.url}/api/open-config`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ dryRun: true }),
    });
    assert.equal(unauthOpen.status, 401);
    const openJson = await (
      await sidecarFetch(`${sidecar.url}/api/open-config`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': 'del-tok' },
        body: JSON.stringify({ dryRun: true }),
      })
    ).json();
    assert.equal(openJson.ok, true);
    assert.equal(openJson.dry_run, true);

    initGitRepoWithCommit(repo);
    fs.writeFileSync(path.join(repo, 'tracked.txt'), 'line1\nline2\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'new-note.txt'), 'brand new\n', 'utf8');
    updateState((st) => {
      const target = st.jobs.find((j) => j.id === diffJobId);
      if (target) target.workspace_delta = [' M tracked.txt', '?? new-note.txt'];
    }, repo);
    const gitDiffJson = await (
      await sidecarFetch(`${sidecar.url}/api/diff?id=${encodeURIComponent(diffJobId)}`)
    ).json();
    assert.equal(gitDiffJson.ok, true);
    assert.equal(gitDiffJson.is_git, true);
    assert.ok(gitDiffJson.totals.added >= 2);
    assert.match(gitDiffJson.diff, /diff --git a\/tracked\.txt b\/tracked\.txt/);
    assert.match(gitDiffJson.diff, /diff --git a\/new-note\.txt b\/new-note\.txt/);
  });
});

test('CLI prune handles empty workspaces, config guard, and flow protection', async () => {
  await withSidecarWorkspace(async ({ repo, home }) => {
    const trajRoot = path.join(home, 'trajectories');
    const legacyId = 'legacy-empty-cli-1234';
    fs.mkdirSync(path.join(trajRoot, legacyId), { recursive: true });
    fs.writeFileSync(path.join(trajRoot, legacyId, 'state.json'), '{"jobs":[]}\n');

    const cfgId = 'with-config-cli-9012';
    fs.mkdirSync(path.join(trajRoot, cfgId), { recursive: true });
    fs.writeFileSync(path.join(trajRoot, cfgId, 'state.json'), '{"jobs":[]}\n');
    fs.writeFileSync(path.join(trajRoot, cfgId, 'config.json'), '{"timeouts":{}}\n');

    updateState((st) => {
      st.jobs = [];
    }, repo);

    // A trajectory holding a config file is protected without an explicit --force.
    const guarded = runBraidInHome(['prune', '--trajectory', cfgId, '--json'], { cwd: repo, home });
    assert.notEqual(guarded.code, 0);
    assert.match(`${guarded.stdout}${guarded.stderr}`, /has_config|config/iu);
    assert.equal(fs.existsSync(path.join(trajRoot, cfgId)), true);

    const pruneDry = runBraidInHome(
      ['prune', '--all', '--empty-workspaces', '--dry-run', '--json'],
      { cwd: repo, home }
    );
    assert.equal(pruneDry.code, 0, pruneDry.stderr);
    assert.deepEqual(
      JSON.parse(pruneDry.stdout).matched.map((m) => m.id),
      [legacyId]
    );

    const pruneRun = runBraidInHome(['prune', '--all', '--empty-workspaces', '--json'], {
      cwd: repo,
      home,
    });
    assert.equal(pruneRun.code, 0, pruneRun.stderr);
    assert.deepEqual(JSON.parse(pruneRun.stdout).deleted, [legacyId]);
    assert.equal(fs.existsSync(path.join(trajRoot, legacyId)), false);
    assert.equal(fs.existsSync(path.join(trajRoot, cfgId)), true);

    const forceRes = runBraidInHome(['prune', '--trajectory', cfgId, '--force', '--json'], {
      cwd: repo,
      home,
    });
    assert.equal(forceRes.code, 0, forceRes.stderr);
    assert.equal(fs.existsSync(path.join(trajRoot, cfgId)), false);

    // Older than `--older-than 1d` but Flow wait/child jobs are protected from auto-purge.
    const oldIso = new Date(Date.now() - 2 * 86_400_000).toISOString();
    updateState((st) => {
      st.jobs.push(
        {
          id: 'flow-wait-1',
          target: 'flow',
          status: 'attention',
          started_at: oldIso,
          finished_at: oldIso,
          workflow: { phase: 'waiting_approval' },
        },
        {
          id: 'flow-child-1',
          target: 'codex',
          status: 'done',
          started_at: oldIso,
          finished_at: oldIso,
          workflow_task: { flow_id: 'flow-wait-1' },
        },
        {
          id: 'plain-old-1',
          target: 'codex',
          status: 'done',
          started_at: oldIso,
          finished_at: oldIso,
        }
      );
    }, repo);
    const expRes = runBraidInHome(['prune', '--older-than', '1d', '--dry-run', '--json'], {
      cwd: repo,
      home,
    });
    assert.equal(expRes.code, 0, expRes.stderr);
    const expBody = JSON.parse(expRes.stdout);
    assert.deepEqual(expBody.matched_ids, ['plain-old-1']);
    assert.equal(expBody.protected_count, 2);
  });
});

test('readBoardJobDetail strips machine footers while keeping readonly warn', async () => {
  await withTempWorkspace(async ({ repo }) => {
    const jobsDir = path.join(workspaceStateDir(repo), 'jobs');
    const cleanFile = path.join(jobsDir, 'dsh-clean.result.md');
    const warnFile = path.join(jobsDir, 'dsh-warn.result.md');
    const rawClean =
      'Clean assistant reply.\n\n---\n[braid workspace delta]\n- M src/a.mjs\n- ?? tmp.log\n' +
      '\n---\n[braid verification: PASS in 1.0s] `npm test`\n';
    const rawWarn =
      'Readonly reply.\n\n---\n[braid warning] Job ran with --readonly, ' +
      'but working-tree changes were detected:\n- M src/a.mjs\n' +
      '\n---\n[braid verification: PASS in 0.5s] `npm test`\n';
    fs.writeFileSync(cleanFile, rawClean);
    fs.writeFileSync(warnFile, rawWarn);
    updateState((st) => {
      st.jobs.push(
        { id: 'dsh-clean', target: 'dsh', status: 'done', cwd: repo, result_file: cleanFile },
        { id: 'dsh-warn', target: 'dsh', status: 'done', cwd: repo, result_file: warnFile }
      );
    }, repo);

    const dClean = readBoardJobDetail(repo, 'dsh-clean');
    assert.equal(dClean.result_text, 'Clean assistant reply.');
    assert.match(fs.readFileSync(cleanFile, 'utf8'), /\[braid workspace delta\]/u);

    const dWarn = readBoardJobDetail(repo, 'dsh-warn');
    assert.match(dWarn.result_text, /Readonly reply\./u);
    assert.match(dWarn.result_text, /\[braid warning\]/u);
    assert.doesNotMatch(dWarn.result_text, /\[braid verification:/u);
  });
});
