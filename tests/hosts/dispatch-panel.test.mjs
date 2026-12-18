import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { collectText, flushMicrotasks, withFakeBoardEnv } from '../helpers/fake-dom.mjs';
import { FAKE_FILES } from '../helpers/paths.mjs';
import { boardAction } from '../../src/codex-board.mjs';

const WS_A = '/repo/alpha';
const WS_B = '/repo/beta';

const ALL_ENABLED_AGENTS = { agy: true, codex: true, claude: true, dsh: true, grok: true };

function makeDispatchFixture({
  sendImpl,
  enabledAgents = { agy: true, codex: true, dsh: true, claude: false, grok: false },
  ui = {},
} = {}) {
  const calls = { send: [], listModels: 0, saveConfig: 0, trajectories: 0, board: 0 };
  const jobs = [];
  const adapter = {
    host: 'agy',
    getInitialState: () => ({ workspaceLabel: WS_A, sessionId: 'sess-alpha-1' }),
    fetchBoard: async () => {
      calls.board += 1;
      return {
        workspace: WS_A,
        trajectory_id: 'traj-a',
        caller_session_id: 'sess-alpha-1',
        project: { name: 'alpha' },
        enabled_agents: { ...enabledAgents },
        ui: { ...ui },
        jobs: jobs.map((j) => ({ ...j })),
      };
    },
    getSettings: async () => ({
      ok: true,
      config: { ui: { ...ui } },
      enabled_agents: { ...enabledAgents },
    }),
    listTrajectories: async () => {
      calls.trajectories += 1;
      return {
        ok: true,
        trajectories: [
          { id: 'traj-a', workspace_root: WS_A, is_active: true, total: jobs.length },
          { id: 'traj-b', workspace_root: WS_B, is_active: false, total: 0 },
        ],
      };
    },
    fetchTrajectoryJobs: async (trajectoryId) => ({
      ok: true,
      workspace: trajectoryId === 'traj-b' ? WS_B : WS_A,
      project: { name: trajectoryId === 'traj-b' ? 'beta' : 'alpha' },
      jobs: trajectoryId === 'traj-b' ? [] : jobs.map((j) => ({ ...j })),
    }),
    fetchDetail: async (id) => ({
      ok: true,
      job_id: id,
      job: jobs.find((j) => j.id === id) || null,
      prompt: 'prompt',
      result_text: '',
    }),
    listModels: async () => {
      calls.listModels += 1;
      return {
        ok: true,
        targets: {
          agy: {
            installed: true,
            models: [{ id: 'gemini-4-neon', label: 'Gemini 4 Neon' }],
            efforts: ['low', 'medium', 'high'],
          },
          codex: {
            installed: true,
            models: [{ id: 'gpt-6.1-sol', label: 'GPT 6.1 Sol' }],
            efforts: ['low', 'medium', 'high', 'xhigh'],
          },
          dsh: {
            installed: true,
            models: [{ id: 'deepseek-flash', label: 'DeepSeek Flash' }],
            efforts: ['off', 'low', 'high', 'max'],
          },
        },
        defaults: {
          agy: { model: 'gemini-4-neon', effort: 'high' },
          codex: { model: 'gpt-6.1-sol', effort: 'high' },
          dsh: { model: 'deepseek-flash', effort: 'max' },
        },
        effective: {
          agy: {
            efforts: ['low', 'medium', 'high'],
            send: { model: 'gemini-4-neon', effort: 'high', modelSource: 'global' },
          },
          codex: {
            efforts: ['low', 'medium', 'high', 'xhigh'],
            send: { model: 'gpt-6.1-sol', effort: 'high', modelSource: 'global' },
          },
          dsh: {
            efforts: ['off', 'low', 'high', 'max'],
            send: { model: 'deepseek-flash', effort: 'max', modelSource: 'global' },
          },
        },
      };
    },
    saveConfig: async () => {
      calls.saveConfig += 1;
      return { ok: true };
    },
    sendJob: async (payload) => {
      calls.send.push(payload);
      if (typeof sendImpl === 'function') return sendImpl(payload, jobs);
      const id = `job-${calls.send.length}`;
      jobs.unshift({
        id,
        target: payload.to || 'agy',
        status: 'running',
        caller_match: true,
        caller_host: 'agy',
        caller_session_id: payload.sessionId || 'sess-alpha-1',
        prompt_preview: payload.prompt,
        started_at: '2026-12-16T12:00:00Z',
      });
      return { ok: true, job_id: id, status: 'running' };
    },
  };
  return { adapter, calls, jobs };
}

test('P1-08 dispatch panel: lazy mount, default send, dedupe submit and error retry', async () => {
  await withFakeBoardEnv(async ({ BraidBoard, container }) => {
    let releaseFirst;
    let attempt = 0;
    const { adapter, calls } = makeDispatchFixture({
      sendImpl: async (payload, jobs) => {
        attempt += 1;
        if (attempt === 1) {
          await new Promise((resolve) => {
            releaseFirst = resolve;
          });
          return { ok: false, error: 'Target binary busy' };
        }
        const id = 'job-retried-1';
        jobs.unshift({
          id,
          target: payload.to,
          status: 'running',
          caller_match: true,
          prompt_preview: payload.prompt,
          started_at: '2026-12-16T12:00:00Z',
        });
        return { ok: true, job_id: id, status: 'running' };
      },
    });

    const wb = BraidBoard.mountWorkbench(container, adapter);
    await flushMicrotasks();

    // Lazy init: no panel DOM and no listModels call on first paint
    assert.equal(globalThis.document.body.querySelector('[data-dispatch-root]'), null);
    assert.equal(calls.listModels, 0);

    // Open dispatch panel from workbench
    container.querySelector('[data-action="new-delegation"]').click();
    await flushMicrotasks();
    const overlay = globalThis.document.body.querySelector('[data-dispatch-root="true"]');
    assert.ok(overlay, 'dispatch overlay mounts on click');
    assert.equal(calls.listModels > 0, true);

    // Select Codex target and enter prompt + advanced options
    overlay.querySelector('[data-dispatch-target="codex"]').click();
    await flushMicrotasks();
    const promptEl = overlay.querySelector('[data-dispatch-prompt]');
    promptEl.value = 'Audit P1-08 dispatch panel';
    promptEl.emit('input', { target: promptEl });

    overlay.querySelector('[data-action="dispatch-toggle-advanced"]').click();
    const wtEl = overlay.querySelector('[data-dispatch-worktree]');
    wtEl.checked = true;
    wtEl.emit('change', { target: wtEl });
    const verifyEl = overlay.querySelector('[data-dispatch-verify]');
    verifyEl.value = 'npm test -- hosts/dispatch-panel.test.mjs';
    verifyEl.emit('input', { target: verifyEl });
    const rawEl = overlay.querySelector('[data-dispatch-raw]');
    rawEl.checked = true;
    rawEl.emit('change', { target: rawEl });

    // Double-click submit while in-flight -> only ONE sendJob call
    const submitBtn = overlay.querySelector('[data-action="dispatch-submit"]');
    submitBtn.click();
    submitBtn.click();
    assert.equal(calls.send.length, 1, 'duplicate submit blocked while request is in flight');
    assert.equal(submitBtn.disabled, true);

    // Settle first attempt as failure -> error shown, input preserved, retry works
    releaseFirst();
    await flushMicrotasks();
    await flushMicrotasks();
    const errNode = overlay.querySelector('[data-dispatch-error]');
    assert.match(collectText(errNode), /Target binary busy/);
    assert.equal(promptEl.value, 'Audit P1-08 dispatch panel');
    assert.equal(submitBtn.disabled, false);

    // Retry succeeds -> overlay closes and global config untouched
    submitBtn.click();
    await flushMicrotasks();
    await flushMicrotasks();
    assert.equal(calls.send.length, 2);
    assert.equal(calls.send[1].to, 'codex');
    assert.equal(calls.send[1].worktree, true);
    assert.equal(calls.send[1].verifyCmd, 'npm test -- hosts/dispatch-panel.test.mjs');
    assert.equal(calls.send[1].raw, true);
    assert.equal(calls.saveConfig, 0, 'per-task dispatch must never overwrite global defaults');
    assert.equal(globalThis.document.body.querySelector('[data-dispatch-root]'), null);

    wb.destroy();
  });
});

test('P1-08 dispatch drafts: restore on reopen and isolate across workspaces/sidebar', async () => {
  await withFakeBoardEnv(async ({ BraidBoard, container }) => {
    const { adapter } = makeDispatchFixture();
    const wbHost = globalThis.document.createElement('div');
    const sbHost = globalThis.document.createElement('div');
    container.append(wbHost, sbHost);
    const wb = BraidBoard.mountWorkbench(wbHost, adapter);
    const sb = BraidBoard.mount(sbHost, adapter);
    await flushMicrotasks();

    // Draft in workbench workspace A -> close -> reopen restores draft
    wbHost.querySelector('[data-action="new-delegation"]').click();
    await flushMicrotasks();
    let overlay = globalThis.document.body.querySelector('[data-dispatch-root="true"]');
    const promptA = overlay.querySelector('[data-dispatch-prompt]');
    promptA.value = 'Draft for workspace alpha';
    promptA.emit('input', { target: promptA });
    overlay.querySelector('[data-action="dispatch-close"]').click();
    assert.equal(globalThis.document.body.querySelector('[data-dispatch-root]'), null);

    wbHost.querySelector('[data-action="new-delegation"]').click();
    await flushMicrotasks();
    overlay = globalThis.document.body.querySelector('[data-dispatch-root="true"]');
    assert.equal(
      overlay.querySelector('[data-dispatch-prompt]').value,
      'Draft for workspace alpha'
    );

    // Switch workspace to B -> separate empty draft; back to A -> original draft intact
    const wsSel = overlay.querySelector('[data-dispatch-workspace]');
    wsSel.value = WS_B;
    wsSel.emit('change', { target: wsSel });
    assert.equal(overlay.querySelector('[data-dispatch-prompt]').value, '');
    const promptB = overlay.querySelector('[data-dispatch-prompt]');
    promptB.value = 'Draft for workspace beta';
    promptB.emit('input', { target: promptB });
    wsSel.value = WS_A;
    wsSel.emit('change', { target: wsSel });
    assert.equal(
      overlay.querySelector('[data-dispatch-prompt]').value,
      'Draft for workspace alpha'
    );
    overlay.querySelector('[data-action="dispatch-close"]').click();

    // Open from sidebar -> locked to session workspace and isolated from workbench draft
    sbHost.querySelector('[data-action="open-dispatch"]').click();
    await flushMicrotasks();
    overlay = globalThis.document.body.querySelector('[data-dispatch-root="true"]');
    assert.equal(overlay.dataset.dispatchSource, 'sidebar');
    assert.equal(overlay.querySelector('[data-dispatch-prompt]').value, '');
    assert.ok(overlay.querySelector('[data-dispatch-session-hint]'));
    overlay.querySelector('[data-action="dispatch-close"]').click();

    wb.destroy();
    sb.destroy();
  });
});

test('P1-08 codex-board: global send forwards options, validates cwd and restart', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'braid-p108-codex-'));
  const repo = path.join(tmp, 'repo');
  const home = path.join(tmp, 'home');
  fs.mkdirSync(repo, { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: repo, windowsHide: true });
  execFileSync('git', ['config', 'user.email', 't@braid.local'], { cwd: repo, windowsHide: true });
  execFileSync('git', ['config', 'user.name', 'Braid'], { cwd: repo, windowsHide: true });
  fs.writeFileSync(path.join(repo, 'README.md'), '# test\n');
  execFileSync('git', ['add', '.'], { cwd: repo, windowsHide: true });
  execFileSync('git', ['commit', '-qm', 'init'], { cwd: repo, windowsHide: true });

  const prevEnv = {
    BRAID_HOME: process.env.BRAID_HOME,
    BRAID_CONFIG_DIR: process.env.BRAID_CONFIG_DIR,
    CODEX_BIN: process.env.CODEX_BIN,
  };
  process.env.BRAID_HOME = home;
  process.env.BRAID_CONFIG_DIR = home;
  process.env.CODEX_BIN = FAKE_FILES.codex;
  try {
    // Reject relative cwd on global send
    await assert.rejects(
      () =>
        boardAction({
          surface: 'global',
          action: 'send',
          payload: { workspace: repo, cwd: 'relative/path', to: 'codex', prompt: 'hi' },
        }),
      /absolute/i
    );

    // Valid global send forwards readonly/timeout/verifyCmd/raw
    const sent = await boardAction({
      surface: 'global',
      action: 'send',
      payload: {
        workspace: repo,
        to: 'codex',
        prompt: 'Global panel dispatch',
        readonly: true,
        timeout: '15m',
        verifyCmd: 'node -e "process.exit(0)"',
        raw: true,
      },
    });
    assert.equal(sent.ok, true);
    assert.ok(sent.job_id);
    assert.equal(sent.readonly, true);
    assert.equal(sent.timeout, '15m');

    // Wait for worker to settle before cleanup so Windows handles release cleanly
    const trajId = path.basename(
      fs.readdirSync(path.join(home, 'trajectories')).find((n) => n.startsWith('repo-')) || ''
    );
    assert.ok(trajId);
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      const listed = await boardAction({
        surface: 'global',
        action: 'list',
        payload: { trajectoryId: trajId },
      });
      const rec = listed.jobs.find((j) => j.id === sent.job_id);
      if (rec && rec.status !== 'running') break;
      await new Promise((r) => setTimeout(r, 150));
    }
  } finally {
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('v1.6 default focus: dispatch hides Claude/Grok and omits More', async () => {
  await withFakeBoardEnv(async ({ BraidBoard, container }) => {
    const { adapter } = makeDispatchFixture();
    localStorage.setItem('braid-board-dispatch-target', 'claude');
    const wb = BraidBoard.mountWorkbench(container, adapter);
    await flushMicrotasks();

    container.querySelector('[data-action="new-delegation"]').click();
    await flushMicrotasks();
    const overlay = globalThis.document.body.querySelector('[data-dispatch-root="true"]');
    assert.ok(overlay, 'dispatch overlay mounts');

    const targets = overlay
      .querySelectorAll('[data-dispatch-target]')
      .map((node) => node.dataset.dispatchTarget);
    assert.deepEqual(targets, ['agy', 'codex', 'dsh']);
    assert.equal(
      overlay.querySelector('[data-dispatch-summary]').dataset.target,
      'agy',
      'a hidden recent target is never auto-picked'
    );
    assert.equal(overlay.querySelector('[data-action="dispatch-more-targets"]'), null);
    assert.equal(overlay.querySelector('[data-dispatch-more-menu]'), null);
    assert.equal(overlay.querySelector('[data-dispatch-target-notice]').hidden, true);

    wb.destroy();
  });
});

test('v1.6 draft guard: hidden Claude target stays put and blocks submit', async () => {
  await withFakeBoardEnv(async ({ BraidBoard, container }) => {
    const { adapter, calls } = makeDispatchFixture({
      enabledAgents: ALL_ENABLED_AGENTS,
      ui: { showSecondaryAgents: false },
    });
    const slotKey = JSON.stringify(['workbench', WS_A, '']);
    localStorage.setItem(
      'braid-board-dispatch-drafts',
      JSON.stringify({
        [slotKey]: {
          target: 'claude',
          prompt: 'Review the saved Claude draft',
          updatedAt: Date.now(),
        },
      })
    );

    const wb = BraidBoard.mountWorkbench(container, adapter);
    await flushMicrotasks();
    container.querySelector('[data-action="new-delegation"]').click();
    await flushMicrotasks();
    const overlay = globalThis.document.body.querySelector('[data-dispatch-root="true"]');
    assert.ok(overlay);

    // loadSettings() returned showSecondaryAgents:false, but the restored target must survive.
    assert.equal(overlay.querySelector('[data-dispatch-summary]').dataset.target, 'claude');
    const notice = overlay.querySelector('[data-dispatch-target-notice]');
    assert.equal(notice.hidden, false);
    assert.equal(notice.dataset.reason, 'hidden');
    assert.match(collectText(notice), /已隐藏|hidden/);

    const submit = overlay.querySelector('[data-action="dispatch-submit"]');
    assert.equal(submit.disabled, true);
    submit.click();
    await flushMicrotasks();
    assert.equal(calls.send.length, 0, 'blocked target must never dispatch');
    assert.match(collectText(overlay.querySelector('[data-dispatch-error]')), /不可用|unavailable/);
    const stored = JSON.parse(localStorage.getItem('braid-board-dispatch-drafts'));
    assert.equal(stored[slotKey].target, 'claude', 'restored draft target is never rewritten');

    // Explicitly picking a visible + available target unblocks and dispatches.
    overlay.querySelector('[data-dispatch-target="agy"]').click();
    await flushMicrotasks();
    assert.equal(overlay.querySelector('[data-dispatch-summary]').dataset.target, 'agy');
    assert.equal(overlay.querySelector('[data-dispatch-target-notice]').hidden, true);
    assert.equal(submit.disabled, false);
    submit.click();
    await flushMicrotasks();
    assert.equal(calls.send.length, 1);
    assert.equal(calls.send[0].to, 'agy');

    wb.destroy();
  });
});

test('v1.6 draft guard: unavailable Grok target blocks until picked', async () => {
  await withFakeBoardEnv(async ({ BraidBoard, container }) => {
    const { adapter, calls } = makeDispatchFixture({
      enabledAgents: { ...ALL_ENABLED_AGENTS, grok: false },
      ui: { showSecondaryAgents: true },
    });
    const slotKey = JSON.stringify(['workbench', WS_A, '']);
    localStorage.setItem(
      'braid-board-dispatch-drafts',
      JSON.stringify({
        [slotKey]: { target: 'grok', prompt: 'Saved Grok draft', updatedAt: Date.now() },
      })
    );

    const wb = BraidBoard.mountWorkbench(container, adapter);
    await flushMicrotasks();
    container.querySelector('[data-action="new-delegation"]').click();
    await flushMicrotasks();
    const overlay = globalThis.document.body.querySelector('[data-dispatch-root="true"]');

    assert.equal(overlay.querySelector('[data-dispatch-summary]').dataset.target, 'grok');
    const notice = overlay.querySelector('[data-dispatch-target-notice]');
    assert.equal(notice.hidden, false);
    assert.equal(notice.dataset.reason, 'unavailable');
    assert.match(collectText(notice), /不可用|unavailable/);
    assert.equal(overlay.querySelector('[data-action="dispatch-submit"]').disabled, true);

    overlay.querySelector('[data-dispatch-target="dsh"]').click();
    await flushMicrotasks();
    overlay.querySelector('[data-action="dispatch-submit"]').click();
    await flushMicrotasks();
    assert.equal(calls.send.length, 1);
    assert.equal(calls.send[0].to, 'dsh');

    wb.destroy();
  });
});

test('v1.6 opt-in: showSecondaryAgents restores Claude/Grok in the More menu', async () => {
  await withFakeBoardEnv(async ({ BraidBoard, container }) => {
    const { adapter } = makeDispatchFixture({
      enabledAgents: ALL_ENABLED_AGENTS,
      ui: { showSecondaryAgents: true },
    });
    const wb = BraidBoard.mountWorkbench(container, adapter);
    await flushMicrotasks();
    container.querySelector('[data-action="new-delegation"]').click();
    await flushMicrotasks();
    const overlay = globalThis.document.body.querySelector('[data-dispatch-root="true"]');

    const moreBtn = overlay.querySelector('[data-action="dispatch-more-targets"]');
    assert.ok(moreBtn, 'the More control returns when secondary agents are enabled');
    moreBtn.click();
    const menu = overlay.querySelector('[data-dispatch-more-menu]');
    assert.ok(menu);
    assert.equal(menu.hidden, false);
    const ids = menu
      .querySelectorAll('[data-dispatch-target]')
      .map((node) => node.dataset.dispatchTarget);
    assert.deepEqual(ids, ['claude', 'grok']);
    assert.equal(menu.querySelector('[data-dispatch-target="claude"]').dataset.enabled, 'true');

    menu.querySelector('[data-dispatch-target="claude"]').click();
    await flushMicrotasks();
    assert.equal(overlay.querySelector('[data-dispatch-summary]').dataset.target, 'claude');
    assert.equal(overlay.querySelector('[data-dispatch-target-notice]').hidden, true);
    assert.equal(overlay.querySelector('[data-action="dispatch-submit"]').disabled, false);

    wb.destroy();
  });
});
