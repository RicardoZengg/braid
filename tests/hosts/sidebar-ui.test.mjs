import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { apply as applyDshPlugin } from '../../dsh/index.mjs';
import { cancelBoardJob, sidecarJson } from '../helpers/native.mjs';
import { startSidecarServer } from '../helpers/sidecar.mjs';
import { buildDshClientBundle, syncDshClient } from '../../src/ui/sync-dsh-client.mjs';
import { collectText, flushMicrotasks, withFakeBoardEnv } from '../helpers/fake-dom.mjs';
import { ROOT_DIR, nativeBraidBin } from '../helpers/paths.mjs';
import { updateState, workspaceStateDir } from '../helpers/state.mjs';
import {
  cancelTarget,
  loadDshClientModule,
  runBraidInHome,
  withTempWorkspace,
} from '../helpers/sidebar.mjs';

async function withTempHome(fn) {
  return withTempWorkspace(async ({ repo, home }) => {
    const savedCfg = process.env.BRAID_CONFIG_DIR;
    const savedHome = process.env.BRAID_HOME;
    process.env.BRAID_HOME = home;
    process.env.BRAID_CONFIG_DIR = home;
    try {
      return await fn({ repo, home });
    } finally {
      if (savedHome === undefined) delete process.env.BRAID_HOME;
      else process.env.BRAID_HOME = savedHome;
      if (savedCfg === undefined) delete process.env.BRAID_CONFIG_DIR;
      else process.env.BRAID_CONFIG_DIR = savedCfg;
    }
  });
}

test('sidebar-state queries board, caller attribution, legacy jobs, and safe cancel', async () => {
  await withTempHome(async ({ repo, home }) => {
    // 1. Insert a legacy job without caller_host / caller_session_id (recent, so it is not
    // swept by the 5-day unarchived auto-purge).
    const twoDaysAgo = new Date(Date.now() - 2 * 86_400_000).toISOString();
    const jobsDir = path.join(workspaceStateDir(repo), 'jobs');
    const legacyResult = path.join(jobsDir, 'codex-legacy-001.result.md');
    fs.writeFileSync(legacyResult, 'Legacy output\n');
    updateState((state) => {
      state.jobs.push({
        id: 'codex-legacy-001',
        target: 'codex',
        status: 'done',
        readonly: true,
        model: 'gpt-6.2-sol',
        started_at: twoDaysAgo,
        finished_at: twoDaysAgo,
        result_file: legacyResult,
        log_file: path.join(jobsDir, 'codex-legacy-001.log'),
      });
    }, repo);

    // 2. Launch a finished job with Antigravity caller session attribution
    const sendDone = runBraidInHome(
      ['send', '--to', 'agy', '--readonly', '--json', '--prompt', 'Audit sidebar module'],
      {
        cwd: repo,
        home,
        env: { BRAID_CALLER_HOST: 'agy', ANTIGRAVITY_CONVERSATION_ID: 'conv-alpha' },
      }
    );
    assert.equal(sendDone.code, 0, sendDone.stderr);
    const doneId = JSON.parse(sendDone.stdout).job_id;
    const waitDone = runBraidInHome(['wait', doneId, '--timeout', '10s'], { cwd: repo, home });
    assert.equal(waitDone.code, 0, waitDone.stderr);

    // 3. Launch a running hanging job for another session to verify sort order & safe cancel
    const sendHang = runBraidInHome(
      ['send', '--to', 'codex', '--json', '--prompt', 'Long running task'],
      {
        cwd: repo,
        home,
        env: {
          FAKE_CODEX_HANG: '1',
          BRAID_CALLER_HOST: 'agy',
          BRAID_CALLER_SESSION_ID: 'other-sess-2',
        },
      }
    );
    assert.equal(sendHang.code, 0, sendHang.stderr);
    const hangId = JSON.parse(sendHang.stdout).job_id;

    const sidecar = await startSidecarServer({ port: 0, workspaceFallback: repo });
    try {
      const wsParam = encodeURIComponent(pathToFileURL(repo).href);
      // Query via file:// URI
      const boardRes = await sidecarJson(
        sidecar,
        `/api/board?workspace=${wsParam}&conversationId=conv-alpha`
      );
      assert.equal(boardRes.status, 200, boardRes.text);
      const board = boardRes.json;
      assert.equal(fs.realpathSync.native(board.workspace), fs.realpathSync.native(repo));
      assert.equal(board.caller_session_id, 'conv-alpha');
      assert.equal(board.jobs.length, 3);
      // Running job sorts first, then newest finished (doneId), then older legacy job
      assert.equal(board.jobs[0].id, hangId);
      assert.equal(board.jobs[0].status, 'running');
      assert.equal(board.jobs[0].caller_host, 'agy');
      assert.equal(board.jobs[0].caller_session_id, 'other-sess-2');
      assert.equal(board.jobs[0].caller_match, false);

      const matchedJob = board.jobs.find((j) => j.id === doneId);
      assert.equal(matchedJob.caller_host, 'agy');
      assert.equal(matchedJob.caller_session_id, 'conv-alpha');
      assert.equal(matchedJob.caller_match, true);
      assert.match(matchedJob.prompt_preview, /Audit sidebar module/);
      assert.equal(matchedJob.has_result, true);

      const legacyJob = board.jobs.find((j) => j.id === 'codex-legacy-001');
      assert.equal(legacyJob.caller_host, null);
      assert.equal(legacyJob.caller_session_id, null);
      assert.equal(legacyJob.caller_match, false);

      // Detail view + missing job safety
      const detailRes = await sidecarJson(
        sidecar,
        `/api/job?workspace=${wsParam}&id=${encodeURIComponent(doneId)}`
      );
      assert.equal(detailRes.status, 200, detailRes.text);
      const detail = detailRes.json;
      assert.equal(detail.ok, true);
      assert.match(detail.result_text, /Audit sidebar module/);
      assert.equal(detail.diagnostics.job_id, doneId);
      const missingRes = await sidecarJson(sidecar, `/api/job?workspace=${wsParam}&id=missing-job`);
      assert.equal(missingRes.json.ok, false);
    } finally {
      await sidecar.close();
    }

    // Safe cancel never exits process on missing or running jobs
    const missingCancel = await cancelBoardJob(repo, 'does-not-exist');
    assert.equal(missingCancel.ok, false);

    const cancelRes = await cancelBoardJob(repo, hangId);
    assert.equal(cancelRes.ok, true);
    assert.equal(cancelRes.status, 'canceled');
    const idempotentCancel = await cancelBoardJob(repo, hangId);
    assert.equal(idempotentCancel.ok, true);
    assert.equal(idempotentCancel.status, 'canceled');
  });
});

test('dsh client bundle has zero drift, exposes ./client, and runs /braid-ctl', async () => {
  await withTempHome(async ({ repo, home }) => {
    // 1. Verify zero drift between src/ui/* + dsh/client-bridge.js and dsh/client.js
    const syncCheck = syncDshClient({ write: false });
    const diskClient = fs.readFileSync(path.join(ROOT_DIR, 'dsh', 'client.js'), 'utf8');
    assert.equal(diskClient, buildDshClientBundle());
    assert.equal(syncCheck.changed, false);
    assert.doesNotMatch(diskClient, /^\s*(?:import|export)\s/m);
    assert.doesNotMatch(diskClient, /\/braid-flow/);
    assert.doesNotMatch(diskClient, /braid flow trace/);

    // 2. Verify dsh/package.json manifest
    const dshPkg = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'dsh', 'package.json'), 'utf8'));
    assert.equal(dshPkg.exports['./client'], './client.js');
    assert.equal(dshPkg.dsh.client.platform, 'web');
    assert.deepEqual(dshPkg.dsh.client.inject, [
      '@deepseek-ai/dsh-client-ui-sidebar-right',
      '@deepseek-ai/dsh-client-ui-session',
      '@deepseek-ai/dsh-client-ui-conversation',
      '@deepseek-ai/dsh-api-remotes',
    ]);

    // 3. Verify client.js UMD registration via simulated __ModuleLoader__
    const loadedModule = loadDshClientModule(diskClient);
    const tabRegs = [];
    const slotRegs = [];
    const slotMeta = [];
    loadedModule.apply({
      effect: (fn) => fn(),
      sidebarRightTabs: { register: (cfg) => tabRegs.push(cfg) },
      slots: {
        inject: (_slot, cb) => cb(),
        register: (meta) => {
          slotRegs.push(meta.name);
          slotMeta.push(meta);
        },
      },
      sidebarRight: {},
      remote: { commands: {} },
    });
    assert.equal(tabRegs[0].id, 'braid-dsh');
    assert.equal(tabRegs[0].kind, 'braid');
    assert.deepEqual(slotRegs, [
      'sidebar.right.pane.tab',
      'sidebar.right.pane.tab.title',
      'conversation.session.header.actions',
      'main',
      'sidebar.panellist',
      'settings.section.icon',
      'settings.section',
      'plugins.bundle.config',
    ]);
    const secMeta = slotMeta.find((m) => m.name === 'settings.section');
    const bundleMeta = slotMeta.find((m) => m.name === 'plugins.bundle.config');
    const mainMeta = slotMeta.find((m) => m.name === 'main');
    const panelMeta = slotMeta.find((m) => m.name === 'sidebar.panellist');
    const secIconMeta = slotMeta.find((m) => m.name === 'settings.section.icon');
    assert.equal(secMeta.id, 'braid');
    assert.equal(bundleMeta.key, 'braid');
    assert.equal(mainMeta.key, 'braid');
    assert.equal(panelMeta.id, 'braid');
    assert.equal(panelMeta.order, 18);
    assert.equal(panelMeta.label(), 'Braid');
    assert.equal(secIconMeta.id, 'braid');

    // 4. Verify dsh/index.mjs registers /braid-ctl and handles list / detail / cancel
    const registeredCommands = [];
    const registeredTools = [];
    applyDshPlugin({
      inject(deps, fn) {
        if (deps[0] === 'tools') {
          fn({ get: () => null, tools: { register: (t) => registeredTools.push(t) } });
        } else if (deps[0] === 'commands') {
          fn({ get: () => null, commands: { register: (c) => registeredCommands.push(c) } });
        }
      },
    });
    const ctl = registeredCommands.find((c) => c.name === 'braid-ctl');
    const sendTool = registeredTools.find((t) => t.name === 'braid_send');
    assert.ok(ctl && sendTool, 'expected /braid-ctl and braid_send registrations');

    const fakeAgent = { session: { id: 'dsh-s42', header: { id: 'dsh-s42', cwd: repo } } };
    // Create a real attributed hanging job through the native CLI (the DSH MCP surface
    // launches a worker whose fake-driver hang is not observable), then drive /braid-ctl.
    const hang = runBraidInHome(['send', '--to', 'codex', '--json', '--prompt', 'DSH task'], {
      cwd: repo,
      home,
      env: {
        FAKE_CODEX_HANG: '1',
        BRAID_CALLER_HOST: 'dsh',
        BRAID_CALLER_SESSION_ID: 'dsh-s42',
        BRAID_CALLER_SESSION_TITLE: 'DSH',
      },
    });
    assert.equal(hang.code, 0, hang.stderr);
    const hangId = JSON.parse(hang.stdout).job_id;

    const listRes = await ctl.handler({ agent: fakeAgent, rawInput: '{"action":"list"}' });
    assert.equal(listRes.kind, 'success');
    const listBody = JSON.parse(listRes.text);
    assert.equal(listBody.jobs[0].id, hangId);
    assert.equal(listBody.jobs[0].caller_host, 'dsh');
    assert.equal(listBody.jobs[0].caller_session_id, 'dsh-s42');
    assert.equal(listBody.jobs[0].caller_match, true);

    const detailRes = await ctl.handler({
      agent: fakeAgent,
      rawInput: JSON.stringify({ action: 'detail', id: hangId }),
    });
    assert.equal(detailRes.kind, 'success');
    assert.equal(JSON.parse(detailRes.text).job_id, hangId);

    // Cancel through /braid-ctl needs the worker identity that the DSH ctl list projection does
    // not expose (covered by the native sidecar cancel tests); just release the hung worker here.
    await cancelBoardJob(repo, hangId);
  });
});

test('Antigravity sidecar enforces token auth and emits sidecar.json', async () => {
  await withTempHome(async ({ repo, home }) => {
    const savedAgyConv = process.env.ANTIGRAVITY_CONVERSATION_ID;
    delete process.env.ANTIGRAVITY_CONVERSATION_ID;
    const sidecar = await startSidecarServer({
      port: 0,
      token: 'test-tok',
      workspaceFallback: repo,
      quiet: true,
    });

    try {
      // 1. Static assets & HTML shell
      const htmlRes = await fetch(`${sidecar.url}/`);
      assert.equal(htmlRes.status, 200);
      const html = await htmlRes.text();
      assert.match(html, /\/board\.css/);
      assert.match(html, /\/board\.js/);
      assert.match(html, /\/sidecar-bridge\.js/);

      const jsRes = await fetch(`${sidecar.url}/board.js`);
      assert.equal(jsRes.status, 200);
      assert.match(await jsRes.text(), /BraidBoard/);

      // 2. Launch a hanging job and query /api/board + /api/job + /api/cancel
      const hang = runBraidInHome(['send', '--to', 'codex', '--json', '--prompt', 'Sidecar job'], {
        cwd: repo,
        home,
        env: { FAKE_CODEX_HANG: '1', ANTIGRAVITY_CONVERSATION_ID: 'agy-conv-9' },
      });
      const hangId = JSON.parse(hang.stdout).job_id;

      const wsParam = encodeURIComponent(pathToFileURL(repo).href);
      const boardRes = await fetch(
        `${sidecar.url}/api/board?workspace=${wsParam}&conversationId=agy-conv-9`
      );
      assert.equal(boardRes.status, 200);
      const boardJson = await boardRes.json();
      assert.equal(boardJson.jobs[0].id, hangId);
      assert.equal(boardJson.jobs[0].caller_match, true);

      const jobRes = await fetch(`${sidecar.url}/api/job?id=${encodeURIComponent(hangId)}`);
      assert.equal(jobRes.status, 200);
      assert.equal((await jobRes.json()).job_id, hangId);

      // Unauthorized POST without token -> 401
      const unauthCancel = await fetch(`${sidecar.url}/api/cancel`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ workspace: repo, id: hangId }),
      });
      assert.equal(unauthCancel.status, 401);

      // Authorized POST with X-Sidecar-Token -> 200
      const authCancel = await fetch(`${sidecar.url}/api/cancel`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Sidecar-Token': 'test-tok',
        },
        body: JSON.stringify({
          workspace: repo,
          id: hangId,
          ...(await cancelTarget(async () => {
            const r = await fetch(
              `${sidecar.url}/api/board?workspace=${wsParam}&conversationId=agy-conv-9`
            );
            const board = await r.json();
            return board.jobs?.find((job) => job.id === hangId);
          })),
        }),
      });
      assert.equal(authCancel.status, 200, await authCancel.clone().text());
      const cancelBody = await authCancel.json();
      assert.equal(cancelBody.ok, true);
      assert.equal(cancelBody.status, 'canceled');

      // 3. Verify `braid install --host agy` emits sidecar.json & plugin.json schema compliance
      const agyPluginsRoot = path.join(home, 'agy-plugins');
      const installRes = runBraidInHome(['install', '--host', 'agy', '--json'], {
        cwd: repo,
        home,
        env: {
          BRAID_AGY_PLUGINS_DIR: agyPluginsRoot,
          BRAID_NO_UPDATE_CHECK: '1',
        },
      });
      assert.equal(installRes.code, 0, installRes.stderr);
      const installJson = JSON.parse(installRes.stdout);
      assert.ok(
        installJson.results?.some((result) => result.host === 'agy'),
        'install must report the agy receipt'
      );
      const agyPluginDir = path.join(agyPluginsRoot, 'braid');
      const sidecarJsonPath = path.join(agyPluginDir, 'sidecars', 'braid_board', 'sidecar.json');
      assert.equal(fs.existsSync(sidecarJsonPath), true);
      const sidecarManifest = JSON.parse(fs.readFileSync(sidecarJsonPath, 'utf8'));
      assert.equal(sidecarManifest.command, nativeBraidBin());
      assert.deepEqual(sidecarManifest.args, ['sidecar']);
      assert.equal(sidecarManifest.has_web_ui, true);
      assert.equal(sidecarManifest.restart_policy, 'always');
      assert.equal(sidecarManifest.agent_permissions.allows_user_interactions, false);

      const pluginJson = JSON.parse(
        fs.readFileSync(path.join(agyPluginDir, 'plugin.json'), 'utf8')
      );
      const allowedKeys = new Set([
        'name',
        'description',
        'logo',
        'suggestedPrompts',
        'displayName',
        'version',
        'author',
        'homepage',
        'repository',
        'disabled',
        'x-braid-managed',
      ]);
      for (const key of Object.keys(pluginJson)) {
        assert.ok(allowedKeys.has(key), `unexpected plugin.json key: ${key}`);
      }
    } finally {
      if (savedAgyConv === undefined) delete process.env.ANTIGRAVITY_CONVERSATION_ID;
      else process.env.ANTIGRAVITY_CONVERSATION_ID = savedAgyConv;
      await sidecar.close();
    }
  });
});

test('Antigravity sidecar exposes /api/models and authenticates /api/config', async () => {
  await withTempHome(async ({ repo, home }) => {
    const sidecar = await startSidecarServer({
      port: 0,
      token: 'test-tok',
      workspaceFallback: repo,
      quiet: true,
    });
    const savedCfgDir = process.env.BRAID_CONFIG_DIR;
    process.env.BRAID_CONFIG_DIR = home;
    try {
      const unauthCfg = await fetch(`${sidecar.url}/api/config`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ target: 'claude', key: 'model', value: 'opus' }),
      });
      assert.equal(unauthCfg.status, 401);

      const badCfg = await fetch(`${sidecar.url}/api/config`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': 'test-tok' },
        body: JSON.stringify({ target: 'claude' }),
      });
      assert.equal(badCfg.status, 400);

      const okCfg = await fetch(`${sidecar.url}/api/config`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': 'test-tok' },
        body: JSON.stringify({ target: 'claude', key: 'model', value: 'opus' }),
      });
      assert.equal(okCfg.status, 200);

      const wsParam = encodeURIComponent(pathToFileURL(repo).href);
      const modelsRes = await fetch(`${sidecar.url}/api/models?target=claude&workspace=${wsParam}`);
      assert.equal(modelsRes.status, 200);
      const modelsBody = await modelsRes.json();
      assert.equal(modelsBody.ok, true);
      assert.ok(Array.isArray(modelsBody.targets?.claude?.models));
      assert.equal(modelsBody.defaults?.claude?.model, 'opus');
    } finally {
      if (savedCfgDir === undefined) delete process.env.BRAID_CONFIG_DIR;
      else process.env.BRAID_CONFIG_DIR = savedCfgDir;
      await sidecar.close();
    }
  });
});

test('collapsed worktree/error cards keep card-followup and card-continue clickable', async () => {
  await withFakeBoardEnv(async ({ BraidBoard, container }) => {
    const wtDone = {
      id: 'codex-wt-done',
      target: 'codex',
      status: 'done',
      model: 'gpt-6.2-sol',
      conversation_id: 'conv-wt-1',
      caller_match: true,
      worktree_name: 'fix-auth',
      worktree_path: '/repo/.wt/fix-auth',
      trajectory_id: 'traj-1',
      execution_id: 'exec-wt-1',
      execution_seq: 1,
      started_at: '2026-12-06T01:00:00Z',
      finished_at: '2026-12-06T01:02:00Z',
      prompt_preview: 'Worktree task',
      recovery: {
        reasons: ['worktree'],
        revision: 'rev-1',
        verification: 'none',
        delivery: 'none',
      },
    };
    const errJob = {
      id: 'codex-err-rec',
      target: 'codex',
      status: 'error',
      model: 'gpt-6.2-sol',
      conversation_id: 'conv-err-1',
      caller_match: true,
      trajectory_id: 'traj-1',
      execution_id: 'exec-err-1',
      execution_seq: 1,
      started_at: '2026-12-06T01:03:00Z',
      finished_at: '2026-12-06T01:04:00Z',
      prompt_preview: 'Error task with recovery reason',
      recovery: {
        reasons: ['execution'],
        revision: 'rev-2',
        verification: 'none',
        delivery: 'none',
      },
    };
    let currentJobs = [wtDone, errJob];
    let failBoard = false;
    const detailCalls = [];
    const continueCalls = [];
    const adapter = {
      host: 'agy',
      getInitialState: () => ({ workspaceLabel: '/repo', sessionId: 's1' }),
      fetchBoard: async () => {
        if (failBoard) throw new Error('offline');
        return { workspace: '/repo', trajectory_id: 'traj-1', jobs: currentJobs };
      },
      fetchDetail: async (id) => {
        detailCalls.push(id);
        const job = currentJobs.find((j) => j.id === id);
        return {
          ok: true,
          job_id: id,
          job,
          prompt: job.prompt_preview,
          result_text: 'finished output',
          recovery: {
            checked_at: '2026-12-06T01:05:00Z',
            actions: id === wtDone.id ? { continue: 'session_busy' } : {},
          },
        };
      },
      continueJob: async (opts) => {
        continueCalls.push(opts);
        return { ok: true, job_id: 'next-1' };
      },
      restartJob: async () => ({ ok: true, job_id: 'restart-1' }),
    };

    const board = BraidBoard.mount(container, adapter);
    try {
      await flushMicrotasks();
      assert.deepEqual(detailCalls, []);
      const followupBtn = container.querySelector('[data-action="card-followup"]');
      const continueBtn = container.querySelector('[data-action="card-continue"]');
      const retryBtn = container.querySelector('[data-action="card-retry"]');
      assert.ok(followupBtn && continueBtn && retryBtn);
      assert.equal(followupBtn.disabled, false, 'collapsed --worktree card keeps followup enabled');
      assert.equal(followupBtn.title || '', '', 'followup button has no stale_snapshot tooltip');
      assert.equal(continueBtn.disabled, false, 'collapsed error card keeps continue enabled');
      assert.equal(continueBtn.title || '', '', 'continue button has no stale_snapshot tooltip');
      assert.equal(retryBtn.disabled, true, 'write action card-retry still requires loaded detail');

      // Clicking card-followup expands the card and fetches detail, then board-detail gates Send.
      followupBtn.click();
      await flushMicrotasks();
      assert.deepEqual(detailCalls, ['codex-wt-done']);
      const wtCard = container.querySelectorAll('.braid-task-card')[0];
      const input = wtCard.querySelector('.braid-board-followup-input');
      const sendBtn = wtCard.querySelector('[data-action="card-followup-send"]');
      assert.ok(input && sendBtn);
      input.value = 'follow up text';
      input.emit('input', { target: input });
      assert.equal(sendBtn.disabled, true, 'detail recovery action still gates actual Send');
      sendBtn.click();
      await flushMicrotasks();
      assert.equal(continueCalls.length, 0);

      // Clicking card-continue expands the error card and fetches detail too.
      continueBtn.click();
      await flushMicrotasks();
      assert.deepEqual(detailCalls, ['codex-wt-done', 'codex-err-rec']);

      // Explicit job.recovery.blocked disables card-followup/card-continue.
      currentJobs = [
        { ...wtDone, recovery: { ...wtDone.recovery, blocked: 'pid_reused' } },
        { ...errJob, recovery: { ...errJob.recovery, blocked: 'pid_reused' } },
      ];
      await board.refresh({ force: true });
      await flushMicrotasks();
      assert.equal(container.querySelector('[data-action="card-followup"]').disabled, true);
      assert.equal(container.querySelector('[data-action="card-continue"]').disabled, true);
      assert.match(container.querySelector('[data-action="card-followup"]').title, /PID/);

      // Unblocked again, then boardStale disables both with stale_snapshot.
      currentJobs = [wtDone, errJob];
      await board.refresh({ force: true });
      await flushMicrotasks();
      assert.equal(container.querySelector('[data-action="card-followup"]').disabled, false);
      assert.equal(container.querySelector('[data-action="card-continue"]').disabled, false);
      failBoard = true;
      await board.refresh({ force: true });
      await flushMicrotasks();
      assert.equal(container.querySelector('[data-action="card-followup"]').disabled, true);
      assert.equal(container.querySelector('[data-action="card-continue"]').disabled, true);
    } finally {
      board.destroy();
    }
  });
});

test('rowArchiveBtn disables on boardStale and refuses stale/ambiguous archive', async () => {
  await withFakeBoardEnv(async ({ BraidBoard, container }) => {
    const baseJob = {
      id: 'done-arch-1',
      target: 'codex',
      status: 'done',
      caller_match: true,
      trajectory_id: 'traj-1',
      execution_id: 'exec-1',
      started_at: '2026-12-06T01:00:00Z',
      finished_at: '2026-12-06T01:02:00Z',
      prompt_preview: 'Archive guard task',
    };
    let jobs = [baseJob];
    let failBoard = false;
    const archiveCalls = [];
    const adapter = {
      host: 'agy',
      getInitialState: () => ({ workspaceLabel: '/repo', sessionId: 's1' }),
      fetchBoard: async () => {
        if (failBoard) throw new Error('sidecar down');
        return { workspace: '/repo', trajectory_id: 'traj-1', jobs };
      },
      archiveJobs: async (opts) => {
        archiveCalls.push(opts);
        return { ok: true, updated: opts.ids };
      },
    };

    const board = BraidBoard.mount(container, adapter);
    try {
      await flushMicrotasks();
      const archiveBtn = () => container.querySelector('.braid-row-archive-btn');
      assert.ok(archiveBtn());
      assert.equal(archiveBtn().hidden, false);
      assert.equal(archiveBtn().disabled, false);

      // Toggling boardStale must disable immediately even though rowArchiveSig is unchanged.
      failBoard = true;
      await board.refresh({ force: true });
      await flushMicrotasks();
      assert.equal(archiveBtn().disabled, true);
      archiveBtn().click();
      await flushMicrotasks();
      assert.equal(archiveCalls.length, 0, 'toggleArchiveJob returns early while boardStale');

      // Duplicate IDs across trajectories mark jobs _ambiguous and refuse archive.
      failBoard = false;
      jobs = [baseJob, { ...baseJob, trajectory_id: 'traj-2', execution_id: 'exec-2' }];
      await board.refresh({ force: true });
      await flushMicrotasks();
      const btns = container.querySelectorAll('.braid-row-archive-btn');
      assert.equal(btns.length, 2);
      for (const btn of btns) {
        assert.equal(btn.disabled, true);
        btn.click();
      }
      await flushMicrotasks();
      assert.equal(archiveCalls.length, 0, 'toggleArchiveJob returns early for ambiguous jobs');

      // Healthy non-ambiguous snapshot re-enables archiving.
      jobs = [baseJob];
      await board.refresh({ force: true });
      await flushMicrotasks();
      assert.equal(archiveBtn().disabled, false);
      archiveBtn().click();
      await flushMicrotasks();
      assert.equal(archiveCalls.length, 1);
      assert.deepEqual(archiveCalls[0], {
        ids: ['done-arch-1'],
        trajectoryId: 'traj-1',
        includeThread: true,
        archived: true,
      });
    } finally {
      board.destroy();
    }
  });
});

test('pid_reused copy renders in Recovery Center and Inspector Steer', async () => {
  await withFakeBoardEnv(async ({ BraidBoard, doc }) => {
    const job = {
      id: 'codex-reused-1',
      target: 'codex',
      status: 'running',
      model: 'gpt-6.2-sol',
      conversation_id: 'conv-reused-1',
      trajectory_id: 'traj-1',
      execution_id: 'exec-reused-1',
      execution_seq: 1,
      workspace_root: '/repo/braid',
      started_at: '2026-12-06T01:00:00Z',
      prompt_preview: 'Running task whose PID was reused',
      worker_state: 'reused',
      worker_check: {
        state: 'reused',
        reason: 'process start time mismatch',
        checked_at: '2026-12-06T01:05:00Z',
      },
      recovery: {
        reasons: ['worker'],
        blocked: 'pid_reused',
        revision: 'rev-reused',
        verification: 'none',
        delivery: 'none',
        latest_at: '2026-12-06T01:05:00Z',
      },
    };
    const adapter = {
      host: 'agy',
      getInitialState: () => ({ workspaceLabel: '/repo/braid', sessionId: 's1' }),
      fetchDetail: async (id) => ({
        ok: true,
        job_id: id,
        job,
        prompt: job.prompt_preview,
        result_text: '',
        timeline: { items: [], byte_offset: 0 },
        progress: { activities: [], touched_files: [] },
        recovery: {
          checked_at: '2026-12-06T01:05:00Z',
          blocked: 'pid_reused',
          worker_pid: 4242,
          worker_born: '2026-12-06T01:00:00Z',
          spec_available: true,
          descendants: [],
          actions: { cancel: 'pid_reused', steer: 'pid_reused' },
        },
      }),
      previewSteer: async () => ({ ok: false, reason: 'pid_reused' }),
      steerJob: async () => ({ ok: false, reason: 'pid_reused' }),
      readSteerReceipt: async () => ({ ok: false, reason: 'receipt_not_found' }),
    };

    const zhModal = BraidBoard.openInspector({
      job,
      trajectoryId: 'traj-1',
      adapter,
      getLang: () => 'zh',
    });
    try {
      await flushMicrotasks();
      const overlay = doc.body.querySelector('.braid-modal-overlay');
      const center = overlay.querySelector('[data-recovery-center="worker"]');
      const steerMeta = overlay
        .querySelectorAll('.braid-followup-meta')
        .find((node) => node.getAttribute('role') === 'status');
      const steerPreview = overlay.querySelector('[data-action="steer-preview"]');
      assert.ok(center, 'Recovery Center mounts for worker reason');
      assert.ok(steerMeta && steerPreview, 'Inspector Steer mounts for running job');
      assert.equal(steerPreview.disabled, true, 'steer preview is disabled on pid_reused');
      assert.match(
        collectText(center),
        /PID 已复用表示原进程已退出.*原进程已退出（PID 已被复用）/su
      );
      assert.match(collectText(steerMeta), /原进程已退出（PID 已被复用），请刷新后再判定。/u);
    } finally {
      zhModal.close();
    }

    const enModal = BraidBoard.openInspector({
      job,
      trajectoryId: 'traj-1',
      adapter,
      getLang: () => 'en',
    });
    try {
      await flushMicrotasks();
      const overlay = doc.body.querySelector('.braid-modal-overlay');
      const center = overlay.querySelector('[data-recovery-center="worker"]');
      const steerMeta = overlay
        .querySelectorAll('.braid-followup-meta')
        .find((node) => node.getAttribute('role') === 'status');
      const steerPreview = overlay.querySelector('[data-action="steer-preview"]');
      assert.ok(center && steerMeta && steerPreview);
      assert.equal(steerPreview.disabled, true);
      assert.match(
        collectText(center),
        /A reused PID means the original process exited.*Original worker exited \(PID reused\)/su
      );
      assert.match(
        collectText(steerMeta),
        /Original worker exited \(PID reused\)\. Refresh to re-evaluate\./u
      );
    } finally {
      enModal.close();
    }
  });
});

test('collapsed failed and crashed cards delete without pre-loading detail', async () => {
  await withFakeBoardEnv(async ({ BraidBoard, container }) => {
    const failedJob = {
      id: 'dsh-failed-1',
      target: 'dsh',
      status: 'error',
      reason: 'target_error',
      caller_match: true,
      prompt: 'Failed task with recovery reason',
      started_at: '2026-12-31T08:00:00Z',
      finished_at: '2026-12-31T08:01:00Z',
      trajectory_id: 'traj-fail',
      execution_id: 'exec-fail-1',
      recovery: {
        reasons: ['execution'],
        verification: 'none',
        delivery: 'none',
        blocked: null,
        revision: 'rev-fail-1',
      },
    };
    const crashedJob = {
      ...failedJob,
      id: 'dsh-crashed-1',
      status: 'crashed',
      execution_id: 'exec-crash-1',
      recovery: {
        reasons: ['worker'],
        verification: 'none',
        delivery: 'none',
        blocked: 'worker_unverified',
        revision: 'rev-crash-1',
      },
    };
    const failedThread = {
      ...failedJob,
      id: 'dsh-failed-thread',
      thread_size: 2,
      execution_id: 'exec-thread-1',
      recovery: {
        reasons: ['execution'],
        verification: 'none',
        delivery: 'none',
        blocked: null,
        revision: 'rev-thread-1',
      },
    };
    let currentJobs = [failedJob, crashedJob, failedThread];
    const deletedPayloads = [];
    const detailCalls = [];
    const adapter = {
      fetchBoard: async () => ({
        workspace: '/repo',
        trajectory_id: 'traj-fail',
        jobs: currentJobs,
      }),
      fetchDetail: async (id) => {
        detailCalls.push(id);
        return { ok: true, job: currentJobs.find((j) => j.id === id) };
      },
      deleteJobs: async (payload) => {
        deletedPayloads.push(payload);
        currentJobs = currentJobs.filter((j) => !payload.ids.includes(j.id));
        return { ok: true, deleted: payload.ids };
      },
    };
    const board = BraidBoard.mount(container, adapter);
    try {
      await flushMicrotasks();
      assert.equal(container.querySelectorAll('.braid-task-card').length, 3);

      // 1. Collapsed failed card: click twice -> confirm & delete without fetching detail.
      const firstDel = () =>
        container
          .querySelectorAll('.braid-task-card')[0]
          .querySelector('[data-action="card-delete"]');
      firstDel().click();
      assert.equal(firstDel().dataset.confirm, 'true');
      firstDel().click();
      await flushMicrotasks();
      assert.deepEqual(deletedPayloads[0], { ids: ['dsh-failed-1'], trajectoryId: 'traj-fail' });

      // 2. Collapsed crashed card with worker_unverified: delegates reconciliation to deleteJobs.
      const crashDel = () =>
        container
          .querySelectorAll('.braid-task-card')[0]
          .querySelector('[data-action="card-delete"]');
      crashDel().click();
      crashDel().click();
      await flushMicrotasks();
      assert.deepEqual(deletedPayloads[1], { ids: ['dsh-crashed-1'], trajectoryId: 'traj-fail' });

      // 3. Collapsed multi-turn failed thread: cascade confirm buttons stay enabled and delete.
      const threadCard = () => container.querySelectorAll('.braid-task-card')[0];
      threadCard().querySelector('[data-action="card-delete"]').click();
      const onlyBtn = threadCard().querySelector('.braid-del-btn-secondary');
      const allBtn = threadCard().querySelector('.braid-del-btn-danger');
      assert.ok(onlyBtn && allBtn);
      assert.equal(onlyBtn.disabled, false);
      assert.equal(allBtn.disabled, false);
      allBtn.click();
      await flushMicrotasks();
      assert.deepEqual(deletedPayloads[2], {
        ids: ['dsh-failed-thread'],
        includeThread: true,
        trajectoryId: 'traj-fail',
      });
      assert.deepEqual(detailCalls, []);
    } finally {
      board.destroy();
    }
  });
});
