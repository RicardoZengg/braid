import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { createFakeNode, flushMicrotasks, withFakeBoardEnv } from '../helpers/fake-dom.mjs';
import { executeControlAction } from '../../src/control-actions.mjs';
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
    }
  } finally {
    if (prevHome === undefined) delete process.env.BRAID_HOME;
    else process.env.BRAID_HOME = prevHome;
    if (prevCfg === undefined) delete process.env.BRAID_CONFIG_DIR;
    else process.env.BRAID_CONFIG_DIR = prevCfg;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
