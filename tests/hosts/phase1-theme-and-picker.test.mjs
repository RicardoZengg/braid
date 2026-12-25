import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import {
  collectText,
  createFakeNode,
  flushMicrotasks,
  withFakeBoardEnv,
} from '../helpers/fake-dom.mjs';
import { executeControlAction } from '../../src/control-actions.mjs';
import { applyConfigPatch } from '../../src/config-patch.mjs';
import { readAppResource } from '../../src/mcp/codex-app.mjs';

function setupThemeGlobals(doc, { prefersDark = false } = {}) {
  const html = createFakeNode('html');
  html.hasAttribute = (name) => name in html.attributes;
  doc.body.hasAttribute = (name) => name in doc.body.attributes;
  doc.body.removeAttribute = (name) => {
    delete doc.body.attributes[name];
    if (name.startsWith('data-')) {
      const key = name.slice(5).replace(/-([a-z])/gu, (_, c) => c.toUpperCase());
      delete doc.body.dataset[key];
    }
  };
  doc.documentElement = html;

  const mediaListeners = new Set();
  const media = {
    matches: prefersDark,
    addEventListener(_type, fn) {
      mediaListeners.add(fn);
    },
    removeEventListener(_type, fn) {
      mediaListeners.delete(fn);
    },
  };
  const observers = [];
  const saved = {
    matchMedia: globalThis.matchMedia,
    MutationObserver: globalThis.MutationObserver,
  };
  globalThis.matchMedia = () => media;
  globalThis.MutationObserver = class FakeMutationObserver {
    constructor(cb) {
      this.cb = cb;
      this.target = null;
      this.disconnected = false;
      observers.push(this);
    }
    observe(target) {
      this.target = target;
    }
    disconnect() {
      this.disconnected = true;
    }
  };

  return {
    html,
    observers,
    setPrefersDark(next) {
      media.matches = next;
      for (const fn of mediaListeners) fn();
    },
    triggerMutations(target) {
      for (const obs of observers) {
        if (!obs.disconnected && obs.target === target) obs.cb();
      }
    },
    restore() {
      if (saved.matchMedia === undefined) delete globalThis.matchMedia;
      else globalThis.matchMedia = saved.matchMedia;
      if (saved.MutationObserver === undefined) delete globalThis.MutationObserver;
      else globalThis.MutationObserver = saved.MutationObserver;
    },
  };
}

function sampleCodexModels() {
  return {
    ok: true,
    targets: {
      codex: {
        models: [
          { id: 'gpt-6.2-sol', label: 'GPT-6.2 Sol', efforts: ['low', 'medium', 'high'] },
          { id: 'gpt-6.2-terra', label: 'GPT-6.2 Terra', efforts: ['low', 'high'] },
        ],
      },
    },
    defaults: { codex: { model: 'gpt-6.2-sol', effort: 'medium' } },
    mappings: {},
    effective: {
      codex: {
        efforts: ['low', 'medium', 'high'],
        send: {
          model: 'gpt-6.2-sol',
          effort: 'medium',
          modelSource: 'global',
          effortSource: 'global',
        },
        ask: {
          model: 'gpt-6.2-sol',
          effort: 'medium',
          modelSource: 'builtin',
          effortSource: 'builtin',
        },
      },
    },
  };
}

test('theme sync: DSH dark attr, manual override, and palette-only prefs', async () => {
  await withFakeBoardEnv(async ({ BraidBoard, doc, container }) => {
    const env = setupThemeGlobals(doc, { prefersDark: false });
    try {
      let boardUi = {};
      const adapter = {
        host: 'dsh',
        getInitialState: () => ({ workspaceLabel: '/ws', sessionId: 's1' }),
        fetchBoard: async () => ({ workspace: '/ws', jobs: [], ui: boardUi }),
        getSettings: async () => ({ ok: true, config: { ui: boardUi }, enabled_agents: {} }),
        patchSettings: async (patch) => {
          boardUi = { ...boardUi, ...(patch.ui || {}) };
          return { ok: true, config: { ui: boardUi }, enabled_agents: {} };
        },
        listModels: async () => ({ ok: true, targets: {}, defaults: {} }),
      };

      // 1. Host starts dark in DSH while mode=system -> resolves dark immediately.
      doc.body.setAttribute('data-ds-dark-theme', 'true');
      const wb = BraidBoard.mountWorkbench(container, adapter);
      await flushMicrotasks();
      assert.equal(env.html.dataset.braidMode, 'system');
      assert.equal(env.html.dataset.braidHostTheme, 'dark');
      assert.equal(env.html.dataset.braidTheme, 'dark');

      // 2. Host toggles back to light -> system mode tracks live without reload.
      doc.body.removeAttribute('data-ds-dark-theme');
      env.triggerMutations(doc.body);
      assert.equal(env.html.dataset.braidHostTheme, 'light');
      assert.equal(env.html.dataset.braidTheme, 'light');

      // 3. Board returns palette-only preference without theme -> applies palette cleanly.
      boardUi = { palette: 'deepseek' };
      wb.refresh();
      await flushMicrotasks();
      assert.equal(env.html.dataset.braidPalette, 'deepseek');
      assert.equal(env.html.dataset.braidMode, 'system');

      // 4. Manual dark mode persists and ignores host light switches.
      boardUi = { theme: 'dark', palette: 'deepseek' };
      wb.refresh();
      await flushMicrotasks();
      assert.equal(env.html.dataset.braidMode, 'dark');
      assert.equal(env.html.dataset.braidTheme, 'dark');
      doc.body.removeAttribute('data-ds-dark-theme');
      env.triggerMutations(doc.body);
      assert.equal(env.html.dataset.braidTheme, 'dark');

      // 5. Settings runtime tab reflects dark palette preview when mode=system and host=dark.
      wb.destroy();
      localStorage.setItem('braid-board-theme', 'system');
      boardUi = { theme: 'system', palette: 'claude' };
      doc.body.setAttribute('data-ds-dark-theme', 'true');
      const settings = BraidBoard.mountSettings(container, adapter, { initialTab: 'runtime' });
      await flushMicrotasks();
      const firstPreview = container.querySelector('.braid-palette-prev-main');
      assert.equal(firstPreview.style.background, '#191919');
      doc.body.removeAttribute('data-ds-dark-theme');
      env.triggerMutations(doc.body);
      assert.notEqual(
        container.querySelector('.braid-palette-prev-main').style.background,
        '#191919'
      );
      settings.destroy();
      assert.equal(
        env.observers.every((o) => o.disconnected),
        true
      );
    } finally {
      env.restore();
    }
  });
});

test('Codex iframe host-context-changed syncs theme live and keeps overrides', async () => {
  const html = readAppResource('ui://braid/global').contents[0].text;
  const scriptMatch = /<script>([\s\S]*)<\/script>/u.exec(html);
  assert.ok(scriptMatch, 'expected inline script in codex app html');
  const marker = '// MCP Apps 的 iframe 脚本';
  const viewSource = scriptMatch[1].slice(scriptMatch[1].indexOf(marker));

  const docEl = { dataset: {} };
  const listeners = new Map();
  const posted = [];
  const parentWin = { postMessage: (msg) => posted.push(msg) };
  const fakeWindow = {
    parent: parentWin,
    addEventListener(type, fn) {
      listeners.set(type, fn);
    },
    removeEventListener(type) {
      listeners.delete(type);
    },
    localStorage: { getItem: () => null, setItem() {} },
  };
  const ctx = vm.createContext({
    window: fakeWindow,
    navigator: { language: 'zh-CN' },
    document: {
      documentElement: docEl,
      body: { dataset: { surface: 'global' }, append() {} },
      getElementById: () => ({ textContent: '', append() {} }),
      createElement: () => ({ append() {} }),
    },
    BraidBoard: {
      mountWorkbench: () => ({ destroy() {} }),
    },
    setTimeout,
    clearTimeout,
  });
  vm.runInContext(viewSource, ctx);

  const onMessage = listeners.get('message');
  assert.equal(typeof onMessage, 'function');
  assert.equal(posted[0].method, 'ui/initialize');

  onMessage({
    source: parentWin,
    data: { jsonrpc: '2.0', id: posted[0].id, result: { hostContext: { theme: 'dark' } } },
  });
  await flushMicrotasks();
  assert.equal(docEl.dataset.braidHostTheme, 'dark');
  assert.equal(docEl.dataset.braidTheme, 'dark');

  onMessage({
    source: parentWin,
    data: {
      jsonrpc: '2.0',
      method: 'ui/notifications/host-context-changed',
      params: { theme: 'light' },
    },
  });
  assert.equal(docEl.dataset.braidHostTheme, 'light');
  assert.equal(docEl.dataset.braidTheme, 'light');

  docEl.dataset.braidMode = 'dark';
  docEl.dataset.braidTheme = 'dark';
  onMessage({
    source: parentWin,
    data: {
      jsonrpc: '2.0',
      method: 'ui/notifications/host-context-changed',
      params: { theme: 'light' },
    },
  });
  assert.equal(docEl.dataset.braidHostTheme, 'light');
  assert.equal(docEl.dataset.braidTheme, 'dark');

  onMessage({
    source: parentWin,
    data: { jsonrpc: '2.0', id: 99, method: 'ui/resource-teardown' },
  });
});

test('mountDispatchPicker isolates temporary draft overrides from saved defaults', async () => {
  await withFakeBoardEnv(async ({ BraidBoard, container }) => {
    let savedCalls = 0;
    const draft = {};
    const destroyDraft = BraidBoard.mountDispatchPicker(
      container,
      {
        host: 'codex',
        listModels: async () => sampleCodexModels(),
        saveConfig: async () => {
          savedCalls += 1;
          return { ok: true };
        },
      },
      'codex',
      draft,
      'zh'
    );
    await flushMicrotasks();
    await flushMicrotasks();

    const trigger = container.querySelector('.braid-model-select');
    assert.ok(trigger);
    assert.equal(trigger.dataset.value, 'gpt-6.2-sol');
    trigger.click();
    const terraOpt = container
      .querySelectorAll('.braid-model-option')
      .find((opt) => opt.dataset.value === 'gpt-6.2-terra');
    assert.ok(terraOpt, 'expected model option in dispatch picker');
    terraOpt.click();
    assert.equal(draft.model, 'gpt-6.2-terra');
    assert.equal(draft.effort, 'inherit');
    assert.equal(savedCalls, 0, 'dispatch draft override must never write saved defaults');
    destroyDraft();
  });
});

test('Settings agent card supports single refresh, optimistic save, and rollback', async () => {
  await withFakeBoardEnv(async ({ BraidBoard, container }) => {
    const modelsPayload = sampleCodexModels();
    const refreshCalls = [];
    let failSave = true;
    const pendingSaves = [];
    const flushSaves = async () => {
      while (pendingSaves.length) pendingSaves.shift()();
      await flushMicrotasks();
    };
    const settingsAdapter = {
      host: 'codex',
      getInitialState: () => ({ workspaceLabel: '/ws', sessionId: 's1' }),
      getSettings: async () => ({
        ok: true,
        config: { ui: {} },
        enabled_agents: { agy: false, codex: true, claude: false, dsh: false, grok: false },
        targets: { codex: { installed: true, version: '0.177.4', binary: '/bin/codex' } },
      }),
      patchSettings: async () => ({ ok: true, config: { ui: {} }, enabled_agents: {} }),
      listModels: async (opts) => {
        refreshCalls.push(opts);
        return structuredClone(modelsPayload);
      },
      saveConfig: () =>
        new Promise((resolve) => {
          pendingSaves.push(() =>
            resolve(
              failSave
                ? { ok: false, error: 'disk full' }
                : {
                    ok: true,
                    defaults: { codex: { model: 'gpt-6.2-terra', effort: 'inherit' } },
                    effective: {
                      codex: {
                        ...modelsPayload.effective.codex,
                        send: {
                          model: 'gpt-6.2-terra',
                          effort: null,
                          modelSource: 'global',
                          effortSource: 'global',
                        },
                      },
                    },
                  }
            )
          );
        }),
    };
    const settings = BraidBoard.mountSettings(container, settingsAdapter, { initialTab: 'agents' });
    await flushMicrotasks();
    await flushMicrotasks();

    const singleRefresh = container.querySelector('[data-action="refresh-agent-models"]');
    assert.ok(singleRefresh, 'expected per-agent refresh button');
    singleRefresh.click();
    await flushMicrotasks();
    assert.equal(
      refreshCalls.some((c) => c?.target === 'codex' && c?.refresh === true),
      true
    );

    // Pick terra -> optimistic UI shows terra immediately before saveConfig resolves.
    container.querySelector('.braid-model-select').click();
    container
      .querySelectorAll('.braid-model-option')
      .find((opt) => opt.dataset.value === 'gpt-6.2-terra')
      .click();
    assert.equal(container.querySelector('.braid-model-select').dataset.value, 'gpt-6.2-terra');

    // Reject save -> rolls back cleanly to gpt-6.2-sol.
    await flushSaves();
    assert.equal(container.querySelector('.braid-model-select').dataset.value, 'gpt-6.2-sol');

    // Retry and succeed -> persists terra.
    failSave = false;
    container.querySelector('.braid-model-select').click();
    container
      .querySelectorAll('.braid-model-option')
      .find((opt) => opt.dataset.value === 'gpt-6.2-terra')
      .click();
    await flushSaves();
    assert.equal(container.querySelector('.braid-model-select').dataset.value, 'gpt-6.2-terra');
    settings.destroy();
  });
});

test('three hosts share saved defaults and theme config across reopen', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'braid-three-hosts-'));
  const prevHome = process.env.BRAID_HOME;
  const prevCfg = process.env.BRAID_CONFIG_DIR;
  process.env.BRAID_HOME = tmp;
  process.env.BRAID_CONFIG_DIR = tmp;
  try {
    const save = await executeControlAction({
      action: 'config',
      currentHost: 'codex',
      payload: { target: 'codex', key: 'model', value: 'gpt-6.2-terra' },
    });
    assert.equal(save.ok, true);
    const theme = await executeControlAction({
      action: 'settings:patch',
      currentHost: 'dsh',
      payload: { patch: { ui: { theme: 'dark', palette: 'parchment' } } },
    });
    assert.equal(theme.ok, true);

    for (const host of ['agy', 'dsh', 'codex']) {
      const read = await executeControlAction({
        action: 'settings:get',
        currentHost: host,
        payload: { includeTargets: false },
      });
      assert.equal(read.body.config.defaults.codex.model, 'gpt-6.2-terra');
      assert.equal(read.body.config.ui.theme, 'dark');
      assert.equal(read.body.config.ui.palette, 'parchment');
      assert.equal(read.body.config.ui.showSecondaryAgents, false);
    }
  } finally {
    if (prevHome === undefined) delete process.env.BRAID_HOME;
    else process.env.BRAID_HOME = prevHome;
    if (prevCfg === undefined) delete process.env.BRAID_CONFIG_DIR;
    else process.env.BRAID_CONFIG_DIR = prevCfg;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

const ALL_AGENTS = { agy: true, codex: true, claude: true, dsh: true, grok: true };

function allAgentModels() {
  const model = (id) => ({ models: [{ id, label: id, efforts: ['low', 'high'] }] });
  return {
    ok: true,
    targets: {
      agy: model('gemini-focus'),
      codex: model('gpt-focus'),
      claude: model('claude-focus'),
      dsh: model('deepseek-focus'),
      grok: model('grok-focus'),
    },
    defaults: {},
    mappings: {},
    effective: {},
  };
}

test('v1.6 settings: default shows only AGY/DSH/Codex and the toggle opts in', async () => {
  await withFakeBoardEnv(async ({ BraidBoard, container }) => {
    const patches = [];
    let ui = { showSecondaryAgents: false };
    let enabledAgents = { ...ALL_AGENTS };
    const adapter = {
      host: 'dsh',
      getInitialState: () => ({ workspaceLabel: '/ws', sessionId: 's1' }),
      getSettings: async () => ({
        ok: true,
        config: { ui: { ...ui } },
        enabled_agents: { ...enabledAgents },
        targets: {},
      }),
      patchSettings: async (patch) => {
        patches.push(patch);
        ui = { ...ui, ...(patch.ui || {}) };
        if (patch.agents) {
          for (const [id, entry] of Object.entries(patch.agents)) {
            if (entry && typeof entry.enabled === 'boolean') enabledAgents[id] = entry.enabled;
          }
        }
        return { ok: true, config: { ui: { ...ui } }, enabled_agents: { ...enabledAgents } };
      },
      listModels: async () => ({ ok: true, targets: {}, defaults: {} }),
    };

    const settings = BraidBoard.mountSettings(container, adapter);
    await flushMicrotasks();
    assert.deepEqual(
      container.querySelectorAll('.braid-set-agent-card').map((node) => node.dataset.agentId),
      ['agy', 'codex', 'dsh']
    );

    const toggle = container.querySelector('[data-action="toggle-secondary-agents"]');
    assert.ok(toggle, 'expected the secondary-agent opt-in toggle');
    assert.equal(toggle.dataset.setting, 'showSecondaryAgents');
    assert.equal(toggle.getAttribute('aria-checked'), 'false');
    toggle.click();
    await flushMicrotasks();

    assert.deepEqual(patches[0], { ui: { showSecondaryAgents: true } });
    // Both Claude and Grok are enabled, so the secondary-agent toggle hides itself.
    assert.equal(
      container.querySelector('[data-action="toggle-secondary-agents"]'),
      null,
      'toggle should hide once both secondary agents are visible and enabled'
    );
    assert.deepEqual(
      container.querySelectorAll('.braid-set-agent-card').map((node) => node.dataset.agentId),
      ['agy', 'codex', 'claude', 'dsh', 'grok']
    );

    // Turning off Grok brings the toggle back so the user can hide secondary agents again.
    const grokCard = container.querySelector('[data-agent-id="grok"]');
    const grokToggle = grokCard.querySelector('.braid-set-toggle');
    grokToggle.click();
    await flushMicrotasks();
    assert.deepEqual(patches[1], { agents: { grok: { enabled: false } } });
    assert.equal(
      container
        .querySelector('[data-action="toggle-secondary-agents"]')
        .getAttribute('aria-checked'),
      'true'
    );
    settings.destroy();
  });
});

test('v1.6 config: ui.showSecondaryAgents accepts booleans only', () => {
  const next = applyConfigPatch({}, { ui: { showSecondaryAgents: true } });
  assert.equal(next.ui.showSecondaryAgents, true);
  assert.throws(
    () => applyConfigPatch({}, { ui: { showSecondaryAgents: 'yes' } }),
    /invalid ui\.showSecondaryAgents \(expected boolean\)/
  );
  assert.throws(
    () => applyConfigPatch({}, { ui: { showSecondaryAgents: 1 } }),
    /invalid ui\.showSecondaryAgents \(expected boolean\)/
  );
});

test('v1.6 header & picker: secondary agents hide until opt-in', async () => {
  await withFakeBoardEnv(async ({ BraidBoard, container }) => {
    let boardUi = { showSecondaryAgents: false };
    const adapter = {
      host: 'agy',
      getInitialState: () => ({ workspaceLabel: '/ws', sessionId: 's1' }),
      fetchBoard: async () => ({
        workspace: '/ws',
        jobs: [],
        ui: { ...boardUi },
        enabled_agents: { ...ALL_AGENTS },
      }),
      getSettings: async () => ({
        ok: true,
        config: { ui: { ...boardUi } },
        enabled_agents: { ...ALL_AGENTS },
      }),
      patchSettings: async () => ({
        ok: true,
        config: { ui: { ...boardUi } },
        enabled_agents: { ...ALL_AGENTS },
      }),
      listModels: async () => allAgentModels(),
    };

    const board = BraidBoard.mount(container, adapter);
    await flushMicrotasks();
    container.querySelector('.braid-gear-btn').click();
    await flushMicrotasks();
    assert.deepEqual(
      container.querySelectorAll('.braid-agent-toggle').map((node) => node.dataset.target),
      ['agy', 'codex', 'dsh']
    );

    assert.deepEqual(
      container.querySelectorAll('.braid-model-target').map((node) => collectText(node)),
      ['agy', 'codex', 'dsh']
    );

    boardUi = { showSecondaryAgents: true };
    await board.refresh();
    await flushMicrotasks();
    assert.deepEqual(
      container.querySelectorAll('.braid-agent-toggle').map((node) => node.dataset.target),
      ['agy', 'codex', 'claude', 'dsh', 'grok']
    );
    assert.deepEqual(
      container.querySelectorAll('.braid-model-target').map((node) => collectText(node)),
      ['agy', 'codex', 'dsh', 'claude', 'grok']
    );
    board.destroy();
  });
});

test('v1.6 handoff alternatives: exclude secondaries until opt-in', async () => {
  await withFakeBoardEnv(async ({ BraidBoard, container }) => {
    let boardUi = { showSecondaryAgents: false };
    const jobs = [
      {
        id: 'dsh-err-1',
        target: 'dsh',
        status: 'error',
        caller_match: true,
        prompt_preview: 'Failed delegation',
        started_at: '2026-12-18T01:00:00Z',
      },
    ];
    const adapter = {
      host: 'agy',
      getInitialState: () => ({ workspaceLabel: '/ws', sessionId: 's1' }),
      fetchBoard: async () => ({
        workspace: '/ws',
        caller_session_id: 's1',
        jobs,
        ui: { ...boardUi },
        enabled_agents: { ...ALL_AGENTS },
      }),
      fetchDetail: async (id) => ({
        ok: true,
        job_id: id,
        job: jobs[0],
        prompt: 'p',
        result_text: '',
      }),
      prefillInput: async () => {},
      restartJob: async () => ({ ok: true }),
      patchSettings: async () => ({ ok: true, enabled_agents: { ...ALL_AGENTS } }),
    };

    const board = BraidBoard.mount(container, adapter);
    await flushMicrotasks();
    container.querySelector('[data-action="card-handoff"]').click();
    assert.deepEqual(
      container.querySelectorAll('[data-handoff-agent]').map((node) => node.dataset.handoffAgent),
      ['agy', 'codex']
    );

    boardUi = { showSecondaryAgents: true };
    await board.refresh();
    await flushMicrotasks();
    assert.deepEqual(
      container.querySelectorAll('[data-handoff-agent]').map((node) => node.dataset.handoffAgent),
      ['agy', 'codex', 'claude', 'grok']
    );
    board.destroy();
  });
});

test('v1.6 compatibility: Claude/Grok cards inspect, archive and delete', async () => {
  await withFakeBoardEnv(async ({ BraidBoard, doc, container }) => {
    let jobs = [
      {
        id: 'claude-job',
        target: 'claude',
        status: 'done',
        caller_match: true,
        prompt_preview: 'Historical Claude task',
        started_at: '2026-12-10T01:00:00Z',
        finished_at: '2026-12-10T01:05:00Z',
      },
      {
        id: 'grok-job',
        target: 'grok',
        status: 'done',
        caller_match: true,
        prompt_preview: 'Historical Grok task',
        started_at: '2026-12-10T02:00:00Z',
        finished_at: '2026-12-10T02:05:00Z',
      },
    ];
    const archiveCalls = [];
    const deleteCalls = [];
    const adapter = {
      host: 'agy',
      getInitialState: () => ({ workspaceLabel: '/ws', sessionId: 's1' }),
      fetchBoard: async () => ({
        workspace: '/ws',
        caller_session_id: 's1',
        jobs: jobs.map((job) => ({ ...job })),
        ui: { showSecondaryAgents: false },
        enabled_agents: { ...ALL_AGENTS },
      }),
      fetchDetail: async (id) => ({
        ok: true,
        job_id: id,
        job: jobs.find((job) => job.id === id) || null,
        prompt: 'Historical task',
        result_text: 'Done.',
      }),
      archiveJobs: async (payload) => {
        archiveCalls.push(payload);
        return { ok: true, updated: payload.ids };
      },
      deleteJobs: async (payload) => {
        deleteCalls.push(payload);
        jobs = jobs.filter((job) => !payload.ids.includes(job.id));
        return { ok: true, deleted: payload.ids, skipped_running: [], not_found: [] };
      },
    };

    const board = BraidBoard.mount(container, adapter);
    await flushMicrotasks();
    assert.equal(container.querySelectorAll('.braid-task-card').length, 2);

    const claudeCard = container
      .querySelectorAll('.braid-task-card')
      .find((card) => collectText(card.querySelector('.braid-task-role')).includes('claude'));
    assert.ok(claudeCard, 'historical claude card renders');
    claudeCard.querySelector('.braid-task-summary').click();
    await flushMicrotasks();
    assert.ok(claudeCard.querySelector('.braid-task-detail'), 'claude detail opens');
    claudeCard.querySelector('[data-action="card-inspect"]').click();
    await flushMicrotasks();
    assert.ok(doc.body.querySelector('.braid-modal-overlay'), 'claude inspector opens');
    doc.emit('keydown', {
      key: 'Escape',
      preventDefault() {},
      stopPropagation() {},
    });

    container
      .querySelectorAll('.braid-task-card')
      .find((card) => collectText(card.querySelector('.braid-task-role')).includes('claude'))
      .querySelector('[data-action="card-archive"]')
      .click();
    await flushMicrotasks();
    assert.deepEqual(archiveCalls[0].ids, ['claude-job']);

    container
      .querySelectorAll('.braid-task-card')
      .find((card) => collectText(card.querySelector('.braid-task-role')).includes('grok'))
      .querySelector('[data-action="card-delete"]')
      .click();
    await flushMicrotasks();
    container
      .querySelectorAll('.braid-task-card')
      .find((card) => collectText(card.querySelector('.braid-task-role')).includes('grok'))
      .querySelector('[data-action="card-delete"]')
      .click();
    await flushMicrotasks();
    assert.deepEqual(deleteCalls[0].ids, ['grok-job']);
    board.destroy();
  });
});
