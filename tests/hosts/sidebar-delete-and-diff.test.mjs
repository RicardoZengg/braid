import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { parseCliArgs } from '../../src/cli-args.mjs';
import { installForAgyHost } from '../../src/installer.mjs';
import { deleteWorkspaceJobs, listAllTrajectories } from '../../src/job-manage.mjs';
import { updateState } from '../../src/job-store.mjs';
import { listWorkspaceBoard, readBoardJobDetail } from '../../src/sidebar-state.mjs';
import { isWhatwgBadPort, startSidecarServer } from '../../src/sidecar/server.mjs';
import { runBraidInHome, withTempWorkspace } from '../helpers/sidebar.mjs';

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
  execFileSync('git', ['init'], { cwd: repo, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@braid.local'], { cwd: repo, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Braid Test'], { cwd: repo, stdio: 'ignore' });
  fs.writeFileSync(path.join(repo, 'tracked.txt'), 'line1\n', 'utf8');
  execFileSync('git', ['add', 'tracked.txt'], { cwd: repo, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repo, stdio: 'ignore' });
}

function sidecarFetch(url, opts = {}) {
  return fetch(url, { ...opts, headers: { Connection: 'close', ...(opts.headers || {}) } });
}

test('deleteWorkspaceJobs handles running guard, thread cascade, and auth routes', async () => {
  await withSidecarWorkspace(async ({ repo, home, sidecar }) => {
    const t1 = runBraidInHome(['send', '--to', 'agy', '--json', '--prompt', 'Turn one prompt'], {
      cwd: repo,
      home,
    });
    assert.equal(t1.code, 0, t1.stderr);
    const id1 = JSON.parse(t1.stdout).job_id;
    assert.equal(runBraidInHome(['wait', id1, '--timeout', '10s'], { cwd: repo, home }).code, 0);

    const t2 = runBraidInHome(
      ['continue', '--id', id1, '--json', '--prompt', 'Turn two follow-up'],
      { cwd: repo, home }
    );
    assert.equal(t2.code, 0, t2.stderr);
    const id2 = JSON.parse(t2.stdout).job_id;
    assert.equal(runBraidInHome(['wait', id2, '--timeout', '10s'], { cwd: repo, home }).code, 0);

    const d1 = readBoardJobDetail(repo, id1);
    assert.equal(d1.ok, true);
    assert.match(d1.envelope, /^\[braid delegation context\]/u);
    assert.ok(d1.thread_job_ids.includes(id2));
    assert.match(readBoardJobDetail(repo, id2).envelope, /^\[braid follow-up \|/u);
    fs.writeFileSync(d1.diagnostics.log_file.replace(/\.log$/u, '.result.md'), 'A'.repeat(24000));
    assert.equal(readBoardJobDetail(repo, id1).result_truncated, true);

    const fullJson = await (
      await sidecarFetch(`${sidecar.url}/api/job?id=${encodeURIComponent(id1)}&full=1`)
    ).json();
    assert.equal(fullJson.full, true);
    assert.equal(fullJson.result_truncated, false);
    assert.equal(fullJson.result_text.length, 24000);

    const hang = runBraidInHome(['send', '--to', 'codex', '--json', '--prompt', 'Hang task'], {
      cwd: repo,
      home,
      env: { FAKE_CODEX_HANG: '1' },
    });
    const hangId = JSON.parse(hang.stdout).job_id;
    const skipRes = await deleteWorkspaceJobs(repo, { ids: [hangId] });
    assert.equal(skipRes.deleted.length, 0);
    assert.equal(skipRes.skipped_running.length, 1);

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
    assert.equal(fs.existsSync(d1.diagnostics.log_file), false);

    const stopDel = await deleteWorkspaceJobs(repo, { ids: [hangId], cancelRunning: true });
    assert.deepEqual(stopDel.deleted, [hangId]);
    assert.equal(listWorkspaceBoard(repo).jobs.length, 0);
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

    const agyInstall = installForAgyHost({
      discovered: { agy: { installed: true }, grok: { installed: true } },
      pluginsRoot: path.join(home, 'agy-disabled-check'),
    });
    assert.ok(agyInstall.skills.includes('braid-agy'));
    assert.ok(!agyInstall.skills.includes('braid-grok'));

    const diffJob = runBraidInHome(
      ['send', '--to', 'codex', '--json', '--prompt', 'Inspect diff job'],
      { cwd: repo, home }
    );
    const diffJobId = JSON.parse(diffJob.stdout).job_id;
    runBraidInHome(['wait', '--id', diffJobId, '--timeout', '15s'], { cwd: repo, home });

    const trajs = listAllTrajectories({ activeWorkspace: repo });
    assert.ok(trajs.length >= 1);
    assert.equal((await sidecarFetch(`${sidecar.url}/api/trajectories`)).status, 200);
    assert.equal(
      (
        await sidecarFetch(
          `${sidecar.url}/api/board?trajectoryId=${encodeURIComponent(trajs[0].id)}`
        )
      ).status,
      200
    );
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

    const nonGitJson = await (
      await sidecarFetch(`${sidecar.url}/api/diff?id=${encodeURIComponent(diffJobId)}`)
    ).json();
    assert.equal(nonGitJson.ok, true);
    assert.equal(nonGitJson.is_git, false);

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

test('sidecar Phase 3/3.5 guards bad ports, flow_trace, and worktree isolation', async () => {
  await withSidecarWorkspace(async ({ repo, home, sidecar }) => {
    initGitRepoWithCommit(repo);
    assert.equal(isWhatwgBadPort(5060), true);
    assert.equal(isWhatwgBadPort(6679), true);
    assert.equal(isWhatwgBadPort(10080), true);
    assert.equal(isWhatwgBadPort(80), true);
    assert.equal(isWhatwgBadPort(49152), false);

    const uiParsed = parseCliArgs(['ui', '--port', '4321', '--no-open']);
    assert.equal(uiParsed.subcmd, 'ui');
    assert.equal(uiParsed.opts.port, '4321');
    assert.equal(uiParsed.opts.noOpen, true);

    const roPatch = await sidecarFetch(`${sidecar.url}/api/settings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': 'del-tok' },
      body: JSON.stringify({ patch: { defaultReadonly: true } }),
    });
    assert.equal(roPatch.status, 200);
    assert.equal((await roPatch.json()).config.defaultReadonly, true);

    const titledJob = runBraidInHome(
      ['send', '--to', 'codex', '--json', '--prompt', 'Named session task'],
      {
        cwd: repo,
        home,
        env: {
          BRAID_CALLER_HOST: 'agy',
          BRAID_CALLER_SESSION_ID: 'conv-named-1',
          BRAID_CALLER_SESSION_TITLE: 'Braid Phase 3 Session',
        },
      }
    );
    const titledId = JSON.parse(titledJob.stdout).job_id;
    runBraidInHome(['wait', '--id', titledId, '--timeout', '15s'], { cwd: repo, home });
    const titledEntry = listWorkspaceBoard(repo, { callerSessionId: 'conv-named-1' }).jobs.find(
      (j) => j.id === titledId
    );
    assert.equal(titledEntry?.caller_session_title, 'Braid Phase 3 Session');

    const flowTraceDir = path.join(home, 'flow-trace-test');
    fs.mkdirSync(flowTraceDir, { recursive: true });
    const flowResFile = path.join(flowTraceDir, 'flow-demo.result.md');
    fs.writeFileSync(flowResFile, 'Flow complete.\n', 'utf8');
    fs.writeFileSync(
      path.join(flowTraceDir, 'flow-demo.trace.json'),
      JSON.stringify({
        flowName: 'review',
        startedAt: '2026-12-04T10:00:00.000Z',
        finishedAt: '2026-12-04T10:00:12.000Z',
        steps: [
          {
            stage: 'plan',
            target: 'agy',
            model: 'gemini-4-carbon',
            status: 'done',
            startedAt: '2026-12-04T10:00:00.000Z',
            finishedAt: '2026-12-04T10:00:05.000Z',
            jobId: titledId,
          },
        ],
      }),
      'utf8'
    );
    updateState((st) => {
      st.jobs.push({
        id: 'flow-demo',
        target: 'flow',
        status: 'done',
        model: 'review',
        started_at: '2026-12-04T10:00:00.000Z',
        finished_at: '2026-12-04T10:00:12.000Z',
        result_file: flowResFile,
        cwd: repo,
      });
    }, repo);
    const flowDetail = readBoardJobDetail(repo, 'flow-demo');
    assert.equal(flowDetail.flow_trace?.flow_name, 'review');
    assert.equal(flowDetail.flow_trace?.steps?.[0]?.stage, 'plan');

    const wtDir = path.join(home, 'repo-wt-iso');
    execFileSync('git', ['worktree', 'add', '-b', 'wt-iso', wtDir], { cwd: repo, stdio: 'ignore' });
    updateState((st) => {
      st.jobs.push({
        id: 'wt-iso-job-1',
        target: 'codex',
        status: 'done',
        started_at: '2026-12-04T11:00:00.000Z',
        finished_at: '2026-12-04T11:00:02.000Z',
        cwd: wtDir,
      });
    }, wtDir);
    const trajsWithWt = listAllTrajectories(repo);
    const wtTraj = trajsWithWt.find(
      (x) =>
        path.resolve(x.workspace_root || '').toLowerCase() === path.resolve(wtDir).toLowerCase()
    );
    const mainTraj = trajsWithWt.find(
      (x) => path.resolve(x.workspace_root || '').toLowerCase() === path.resolve(repo).toLowerCase()
    );
    assert.ok(wtTraj && mainTraj && wtTraj.id !== mainTraj.id);
    const wtJson = await (
      await sidecarFetch(`${sidecar.url}/api/board?trajectoryId=${encodeURIComponent(wtTraj.id)}`)
    ).json();
    assert.deepEqual(
      wtJson.jobs.map((j) => j.id),
      ['wt-iso-job-1']
    );
    const mainJson = await (
      await sidecarFetch(`${sidecar.url}/api/board?trajectoryId=${encodeURIComponent(mainTraj.id)}`)
    ).json();
    assert.equal(
      mainJson.jobs.some((j) => j.id === 'wt-iso-job-1'),
      false
    );
  });
});
