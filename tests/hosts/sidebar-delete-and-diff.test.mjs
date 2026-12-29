import test from 'node:test';
import assert from 'node:assert/strict';
import childProcess, { execFileSync } from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { parseCliArgs } from '../../src/cli-args.mjs';
import { installForAgyHost } from '../../src/installer.mjs';
import { pruneExpiredJobs } from '../../src/doctor-hygiene.mjs';
import {
  deleteTrajectoryById,
  deleteWorkspaceJobs,
  listAllTrajectories,
} from '../../src/job-manage.mjs';
import { updateState, workspaceStateDir } from '../../src/job-store.mjs';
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

    let stopDel = await deleteWorkspaceJobs(repo, { ids: [hangId], cancelRunning: true });
    if (stopDel.skipped_running.length) {
      // 取消宽限期内未确认退出时，原记录必须保留。只等一次终态，不重发取消。
      assert.deepEqual(stopDel.deleted, []);
      assert.equal(stopDel.skipped_running[0].id, hangId);
      assert.match(stopDel.skipped_running[0].error, /Cancellation requested/);
      assert.ok(readBoardJobDetail(repo, hangId).ok);
      const wait = runBraidInHome(['wait', hangId, '--timeout', '30s'], { cwd: repo, home });
      assert.equal(wait.code, 4, wait.stderr || wait.stdout);
      stopDel = await deleteWorkspaceJobs(repo, { ids: [hangId] });
    }
    assert.deepEqual(stopDel.deleted, [hangId], JSON.stringify(stopDel.skipped_running));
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
        started_at: new Date(Date.now() - 12_000).toISOString(),
        finished_at: new Date().toISOString(),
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
        started_at: new Date(Date.now() - 2_000).toISOString(),
        finished_at: new Date().toISOString(),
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

test('trajectory deletion guards unsafe paths and works via Sidecar', async () => {
  await withSidecarWorkspace(async ({ repo, home, sidecar }) => {
    const ghostDir = path.join(home, 'ghost-braid');
    fs.mkdirSync(ghostDir, { recursive: true });
    updateState((st) => {
      st.jobs.push({
        id: 'ghost-job-1',
        target: 'codex',
        status: 'done',
        started_at: new Date(Date.now() - 5_000).toISOString(),
        finished_at: new Date().toISOString(),
        cwd: ghostDir,
      });
      st.sessions['ghost-job-1'] = 'sess-ghost';
    }, ghostDir);

    const delJobRes = await deleteWorkspaceJobs(ghostDir, { ids: ['ghost-job-1'] });
    assert.deepEqual(delJobRes.deleted, ['ghost-job-1']);
    const ghostTrajDir = workspaceStateDir(ghostDir);
    const ghostState = JSON.parse(fs.readFileSync(path.join(ghostTrajDir, 'state.json'), 'utf8'));
    assert.equal(ghostState.jobs.length, 0);
    assert.equal(ghostState.sessions['ghost-job-1'], undefined);
    assert.ok(ghostState.workspace_root);

    fs.rmSync(ghostDir, { recursive: true, force: true });

    const trajRoot = path.join(home, 'trajectories');
    const legacyId = 'legacy-empty-1234';
    fs.mkdirSync(path.join(trajRoot, legacyId), { recursive: true });
    fs.writeFileSync(path.join(trajRoot, legacyId, 'state.json'), '{"jobs":[]}\n');

    const corruptId = 'corrupt-traj-5678';
    fs.mkdirSync(path.join(trajRoot, corruptId), { recursive: true });
    fs.writeFileSync(path.join(trajRoot, corruptId, 'state.json'), '{not-json');

    const activeTrajDir = workspaceStateDir(repo);
    updateState((st) => {
      st.jobs = [];
    }, repo);
    const activeId = path.basename(activeTrajDir);
    const ghostId = path.basename(ghostTrajDir);

    const listed = listAllTrajectories({ activeWorkspace: repo });
    const ghostItem = listed.find((t) => t.id === ghostId);
    assert.equal(ghostItem.workspace_exists, false);
    assert.equal(ghostItem.can_delete, true);
    const legacyItem = listed.find((t) => t.id === legacyId);
    assert.equal(legacyItem.workspace_root, null);
    assert.equal(legacyItem.workspace_exists, null);
    assert.equal(listed.find((t) => t.id === activeId).delete_block_reason, 'active_workspace');
    assert.equal(listed.find((t) => t.id === corruptId).delete_block_reason, 'corrupt_state');

    assert.equal(deleteTrajectoryById('../outside').code, 'invalid_id');
    const externalDir = path.join(home, 'outside-target');
    fs.mkdirSync(externalDir, { recursive: true });
    const linkId = 'symlink-traj-9999';
    const linkPath = path.join(trajRoot, linkId);
    fs.symlinkSync(externalDir, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
    assert.equal(deleteTrajectoryById(linkId).code, 'unsafe_path');
    assert.equal(fs.existsSync(externalDir), true);
    fs.unlinkSync(linkPath);
    assert.equal(
      deleteTrajectoryById(activeId, { activeWorkspace: repo }).reason_code,
      'active_workspace'
    );
    assert.equal(deleteTrajectoryById(corruptId).reason_code, 'corrupt_state');

    const scDel = await sidecarFetch(`${sidecar.url}/api/trajectory/delete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-sidecar-token': 'del-tok' },
      body: JSON.stringify({ trajectoryId: ghostId, workspace: repo }),
    });
    assert.equal(scDel.status, 200);
    assert.equal((await scDel.json()).deleted, true);
    assert.equal(fs.existsSync(ghostTrajDir), false);
  });
});

test('deleteTrajectoryById rollback drops the quarantined live-PID lock', async () => {
  await withTempWorkspace(async ({ home }) => {
    const trajDir = path.join(home, 'trajectories', 'rollback-lock-4242');
    fs.mkdirSync(trajDir, { recursive: true });
    fs.writeFileSync(path.join(trajDir, 'state.json'), '{"jobs":[]}\n');

    const originalRm = fs.rmSync;
    fs.rmSync = (target, opts) => {
      const raw = String(target);
      if (raw.includes(`${path.sep}.trash-`) && !raw.endsWith('state.lock')) {
        throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' });
      }
      return originalRm(target, opts);
    };
    let res;
    try {
      res = deleteTrajectoryById('rollback-lock-4242');
    } finally {
      fs.rmSync = originalRm;
    }

    assert.equal(res.deleted, false);
    assert.equal(res.status, 500);
    assert.equal(
      fs.existsSync(path.join(trajDir, 'state.json')),
      true,
      'rollback restores the dir'
    );
    assert.equal(
      fs.existsSync(path.join(trajDir, 'state.lock')),
      false,
      'a live-PID lock must not be resurrected by the rollback'
    );
    // The restored trajectory must be deletable again (a resurrected live lock would deadlock it).
    const retry = deleteTrajectoryById('rollback-lock-4242');
    assert.equal(retry.deleted, true, JSON.stringify(retry));
    assert.equal(fs.existsSync(trajDir), false);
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
    assert.equal(deleteTrajectoryById(cfgId).reason_code, 'has_config');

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

    // Older than `--older-than 1d` but well inside the 5-day auto-purge window.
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
    const expRes = pruneExpiredJobs(repo, { olderThan: '1d', dryRun: true });
    assert.deepEqual(expRes.matched_ids, ['plain-old-1']);
    assert.equal(expRes.protected_count, 2);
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

test('delete never sends an old cancellation to a replacement execution', async (t) => {
  await withTempWorkspace(async ({ repo }) => {
    const dir = workspaceStateDir(repo);
    const spec = path.join(dir, 'jobs', 'replacement.spec.json');
    const pid = 123456789;
    const job = { id: 'rerun', target: 'agy', status: 'running', pid };
    updateState((state) => state.jobs.push(job), repo);
    const nativeKill = process.kill;
    let replaced = false;
    t.mock.method(process, 'kill', (id, signal) => {
      if (id !== pid) return nativeKill(id, signal);
      assert.equal(signal, 0);
      if (!replaced) {
        replaced = true;
        updateState((state) => {
          state.jobs[0] = { ...job, pid: null, spec_file: spec };
        }, repo);
      }
      return true;
    });
    const receipt = await deleteWorkspaceJobs(repo, {
      ids: [job.id],
      cancelRunning: true,
      trajectoryDir: dir,
    });
    assert.ok(replaced);
    assert.deepEqual(receipt.deleted, []);
    assert.equal(fs.existsSync(spec + '.cancel'), false);
    assert.match(receipt.skipped_running[0].error, /execution changed/i);
  });
});

test('delete rechecks reused workers, unconfirmed cancel and Flow children', async (t) => {
  await withTempWorkspace(async ({ repo }) => {
    const dir = workspaceStateDir(repo);
    const pid = 123456789;
    const signals = [];
    const nativeKill = process.kill;
    t.mock.method(process, 'kill', (id, signal) => {
      if (Math.abs(id) !== pid) return nativeKill(id, signal);
      signals.push(signal);
      return true;
    });
    const spawn = childProcess.spawnSync;
    const table = t.mock.method(childProcess, 'spawnSync', (cmd, ...args) => {
      if (cmd === 'ps') return { status: 0, stdout: pid + ' 1 1 Thu Jan  1 00:01:00 2026' };
      if (cmd === 'powershell') return { status: 0, stdout: pid + ' 1 2026-01-01T00:01:00Z' };
      return spawn(cmd, ...args);
    });
    const spawnAsync = childProcess.spawn;
    const asyncTable = t.mock.method(childProcess, 'spawn', (cmd, args, opts) => {
      if (cmd !== 'powershell') return spawnAsync(cmd, args, opts);
      const row = pid + ' 1 2026-01-01T00:01:00Z';
      return spawnAsync(process.execPath, ['-e', `console.log('${row}')`], opts);
    });
    syncBuiltinESMExports();
    try {
      const job = {
        target: 'agy',
        status: 'running',
        pid,
        worker_identity: { pid, born: '2026-01-01T00:00:00Z' },
      };
      const result = path.join(dir, 'jobs', 'child.result.md');
      fs.writeFileSync(result, 'original');
      updateState((state) => {
        state.jobs = [
          { ...job, id: 'reused' },
          { ...job, id: 'unknown', worker_identity: null },
          {
            ...job,
            id: 'still-exiting',
            status: 'canceled',
            worker_identity: null,
            cancel_requested_at: '2026-01-01T00:01:30Z',
          },
          { target: 'agy', id: 'live-target', status: 'crashed', target_pid: pid },
          { ...job, id: 'unverified-target', target_pid: pid },
          {
            ...job,
            id: 'reused-target',
            status: 'crashed',
            target_pid: pid,
            target_identity: job.worker_identity,
          },
          {
            target: 'flow',
            id: 'flow',
            status: 'attention',
            workflow: { phase: 'waiting_approval' },
          },
          {
            target: 'agy',
            id: 'child',
            parent_job_id: 'flow',
            status: 'done',
            result_file: result,
          },
        ];
      }, repo);
      const pending = ['still-exiting', 'live-target', 'unverified-target'];
      const receipt = await deleteWorkspaceJobs(repo, {
        ids: ['reused', 'reused-target', 'unknown', 'flow', 'child', ...pending],
        cancelRunning: true,
        trajectoryDir: dir,
      });
      assert.ok(signals.length > 0 && signals.every((signal) => signal === 0));
      assert.deepEqual(receipt.deleted, ['reused', 'reused-target']);
      assert.deepEqual(
        new Set(receipt.skipped_running.map((item) => item.id)),
        new Set(['unknown', 'flow', 'child', ...pending])
      );
      for (const id of pending) {
        const skip = receipt.skipped_running.find((item) => item.id === id);
        assert.ok(skip.error.includes(`braid cancel ${id}`));
      }
      assert.match(receipt.skipped_running.find((item) => item.id === 'unknown').error, /cancel/i);
      assert.equal(fs.readFileSync(result, 'utf8'), 'original');
    } finally {
      table.mock.restore();
      asyncTable.mock.restore();
      syncBuiltinESMExports();
    }
  });
});
