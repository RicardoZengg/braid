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
import { executeControlAction } from '../helpers/native.mjs';
import { withTempWorkspaces } from '../helpers/sidebar.mjs';
import { readAppResource } from '../helpers/mcp.mjs';

// withFakeBoardEnv replaces global setTimeout; keep the real timer for host I/O.
const realSetTimeout = globalThis.setTimeout;

async function waitFor(check, message = 'UI condition', timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await flushMicrotasks();
    if (check()) return;
    await new Promise((resolve) => realSetTimeout(resolve, 10));
  }
  assert.fail(`Timed out waiting for ${message}`);
}

async function withIsolatedWorkspaces(count, fn) {
  const prevCfg = process.env.BRAID_CONFIG_DIR;
  return withTempWorkspaces(count, async (ctx) => {
    process.env.BRAID_CONFIG_DIR = ctx.home;
    try {
      return await fn(ctx);
    } finally {
      if (prevCfg === undefined) delete process.env.BRAID_CONFIG_DIR;
      else process.env.BRAID_CONFIG_DIR = prevCfg;
    }
  });
}

async function withIsolatedHome(fn) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'braid-phase1-home-'));
  const prev = {
    BRAID_HOME: process.env.BRAID_HOME,
    BRAID_CONFIG_DIR: process.env.BRAID_CONFIG_DIR,
  };
  process.env.BRAID_HOME = tmp;
  process.env.BRAID_CONFIG_DIR = tmp;
  try {
    return await fn({ home: tmp });
  } finally {
    if (prev.BRAID_HOME === undefined) delete process.env.BRAID_HOME;
    else process.env.BRAID_HOME = prev.BRAID_HOME;
    if (prev.BRAID_CONFIG_DIR === undefined) delete process.env.BRAID_CONFIG_DIR;
    else process.env.BRAID_CONFIG_DIR = prev.BRAID_CONFIG_DIR;
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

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
  const html = await withIsolatedHome(
    async () => readAppResource('ui://braid/global').contents[0].text
  );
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

test('v1.6 config: ui.showSecondaryAgents accepts booleans only', async () => {
  await withIsolatedWorkspaces(1, async ({ repos: [workspace] }) => {
    const patch = (ui) =>
      executeControlAction({
        action: 'settings:patch',
        workspace,
        payload: { patch: { ui } },
      });
    const next = await patch({ showSecondaryAgents: true });
    assert.equal(next.status, 200);
    assert.equal(next.body.config.ui.showSecondaryAgents, true);
    for (const bad of ['yes', 1]) {
      const res = await patch({ showSecondaryAgents: bad });
      assert.equal(res.status, 400, `showSecondaryAgents=${JSON.stringify(bad)} must be rejected`);
      assert.equal(res.ok, false);
    }
  });
});

test('display orders reject unsafe values and merge one model list per config layer', async () => {
  await withIsolatedWorkspaces(1, async ({ repos: [workspace], home }) => {
    for (const ui of [
      { agentOrder: 'codex' },
      { agentOrder: [false] },
      { agentOrder: ['unknown'] },
      { agentOrder: [] },
      { modelOrder: null },
      { modelOrder: [] },
      { modelOrder: { unknown: ['ok'] } },
      { modelOrder: { codex: null } },
      { modelOrder: { codex: [' '] } },
      { modelOrder: { codex: [123] } },
      { modelOrder: { codex: ['__proto__'] } },
      { modelOrder: { constructor: ['ok'] } },
      JSON.parse('{"modelOrder":{"__proto__":["ok"]}}'),
    ]) {
      const res = await executeControlAction({
        action: 'settings:patch',
        workspace,
        payload: { patch: { ui } },
      });
      assert.equal(res.status, 400, `invalid ui patch must be rejected: ${JSON.stringify(ui)}`);
      assert.equal(res.ok, false);
    }
    assert.equal(
      fs.existsSync(path.join(home, 'config.json')),
      false,
      'rejected patches must not create config.json'
    );
  });

  await withIsolatedWorkspaces(2, async ({ repos, home }) => {
    const [first, second] = repos;
    const local = { ui: { modelOrder: { dsh: ['local'], codex: [false] } } };
    const file = path.join(first, 'braid.config.json');
    fs.writeFileSync(file, JSON.stringify(local));
    const patch = (ui) =>
      executeControlAction({
        action: 'settings:patch',
        workspace: first,
        payload: { patch: { ui } },
      });
    const get = async (workspace, currentHost) =>
      (await executeControlAction({ action: 'settings:get', workspace, currentHost })).body;
    assert.equal((await get(second, 'dsh')).config.ui.modelOrder, undefined);
    assert.ok((await patch({ theme: 'dark', modelOrder: { dsh: ['global'] } })).ok);
    assert.ok(
      (
        await patch({
          agentOrder: ['codex', 'agy', 'agy'],
          modelOrder: { codex: ['inherit', 'x/a', 'y/a', 'x/a'] },
        })
      ).ok
    );
    const disk = JSON.parse(fs.readFileSync(path.join(home, 'config.json'), 'utf8'));
    assert.deepEqual(disk.ui.agentOrder, ['codex', 'agy']);
    assert.deepEqual(disk.ui.modelOrder, { dsh: ['global'], codex: ['x/a', 'y/a'] });
    assert.equal(disk.ui.theme, 'dark');
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), local);
    for (const host of ['agy', 'codex', 'dsh']) {
      const scoped = await get(first, host);
      assert.deepEqual(scoped.config.ui.modelOrder, { dsh: ['local'], codex: ['x/a', 'y/a'] });
      assert.equal(scoped.overrides['ui.modelOrder.dsh'].scope, 'workspace');
      assert.deepEqual((await get(second, host)).config.ui.modelOrder, disk.ui.modelOrder);
    }
  });
});

function moveHandle(root, id, key) {
  const handle = root.querySelectorAll('.braid-order-handle').find((n) => n.dataset.orderId === id);
  assert.ok(handle?.getAttribute('aria-label'), id);
  handle.emit('keydown', { key, preventDefault() {}, stopPropagation() {} });
}

test('Agent ordering preserves hidden and disabled slots and survives reopen', async () => {
  await withFakeBoardEnv(async ({ BraidBoard, container }) => {
    const patches = [];
    const ui = { agentOrder: ['agy', 'claude', 'dsh', 'codex', 'grok'] };
    const adapter = {
      getSettings: async () => ({
        ok: true,
        config: { ui },
        enabled_agents: { ...ALL_AGENTS, dsh: false },
        targets: {},
      }),
      patchSettings: async (patch) => {
        patches.push(patch);
        Object.assign(ui, patch.ui);
        return { ok: true, config: { ui } };
      },
    };
    const cards = () =>
      container.querySelectorAll('.braid-set-agent-card').map((n) => n.dataset.agentId);
    let panel = BraidBoard.mountSettings(container, adapter);
    await flushMicrotasks();
    moveHandle(container, 'agy', 'ArrowUp');
    moveHandle(container, 'codex', 'ArrowUp');
    assert.deepEqual(cards(), ['codex', 'agy']);
    container.querySelector('.braid-set-fold-toggle').click();
    moveHandle(container, 'dsh', 'ArrowUp');
    assert.deepEqual(cards(), ['codex', 'agy', 'dsh']);
    await flushMicrotasks();
    assert.deepEqual(patches, [{ ui: { agentOrder: ['codex', 'claude', 'dsh', 'agy', 'grok'] } }]);
    panel.destroy();
    ui.showSecondaryAgents = true;
    panel = BraidBoard.mountSettings(container, adapter);
    await flushMicrotasks();
    assert.deepEqual(cards(), ['codex', 'claude', 'agy', 'grok']);
    panel.destroy();
  });
});

test('send and ask share complete model IDs, retaining absent IDs and selection', async () => {
  await withFakeBoardEnv(async ({ BraidBoard, container }) => {
    const patches = [];
    const ui = { modelOrder: { codex: ['x/a', 'b', 'y/a'] } };
    const ids = ['x/a', 'y/a', 'd', 'x/a'];
    const adapter = {
      getSettings: async () => ({ ok: true, config: { ui }, targets: {} }),
      patchSettings: async (patch) => {
        patches.push(patch);
        Object.assign(ui, patch.ui);
        return { ok: true };
      },
      listModels: async () => ({
        ok: true,
        targets: {
          codex: { models: ids.map((id) => ({ id, label: 'Same', efforts: ['low', 'high'] })) },
        },
        defaults: { codex: { model: 'x/a', effort: 'high', askModel: 'x/a', askEffort: 'high' } },
      }),
    };
    const choices = () =>
      container.querySelectorAll('.braid-model-option').map((n) => n.dataset.value);
    const open = (index) => container.querySelectorAll('.braid-model-select')[index].click();
    let panel = BraidBoard.mountSettings(container, adapter);
    await flushMicrotasks();
    open(0);
    assert.deepEqual(choices(), ['inherit', 'x/a', 'y/a', 'd']);
    assert.equal(container.querySelectorAll('.braid-model-order-row').length, 3);
    moveHandle(container, 'y/a', 'ArrowUp');
    moveHandle(container, 'y/a', 'ArrowUp');
    await flushMicrotasks();
    assert.deepEqual(patches, [{ ui: { modelOrder: { codex: ['y/a', 'b', 'x/a', 'd'] } } }]);
    assert.deepEqual(choices(), ['inherit', 'y/a', 'x/a', 'd']);
    assert.equal(container.querySelector('.braid-effort-slider').value, '1');
    container.querySelectorAll('.braid-model-option')[2].click();
    open(1);
    assert.deepEqual(choices(), ['inherit', 'y/a', 'x/a', 'd']);
    assert.equal(container.querySelector('.braid-model-select').dataset.value, 'x/a');
    panel.destroy();
    ids.push('b');
    panel = BraidBoard.mountSettings(container, { ...adapter });
    await flushMicrotasks();
    open(0);
    assert.deepEqual(choices(), ['inherit', 'y/a', 'b', 'x/a', 'd']);
    assert.equal(patches.length, 1);
    panel.destroy();
  });
});

test('serial order writes roll back to the last success and expire stale retries', async () => {
  await withFakeBoardEnv(async ({ BraidBoard, container }) => {
    const writes = [];
    const panel = BraidBoard.mountSettings(container, {
      getSettings: async () => ({ ok: true, config: { ui: { theme: 'light' } }, targets: {} }),
      patchSettings: (patch) => new Promise((resolve) => writes.push({ patch, resolve })),
    });
    const cards = () =>
      container.querySelectorAll('.braid-set-agent-card').map((n) => n.dataset.agentId);
    const settle = async (index, ok) => {
      writes[index].resolve({ ok, config: { ui: { theme: 'dark' } } });
      await flushMicrotasks();
    };
    await flushMicrotasks();
    moveHandle(container, 'dsh', 'ArrowUp');
    moveHandle(container, 'dsh', 'ArrowUp');
    panel.refresh();
    await flushMicrotasks();
    assert.equal(writes.length, 1);
    assert.deepEqual(cards(), ['dsh', 'agy', 'codex']);
    await settle(0, false);
    assert.deepEqual(cards(), ['dsh', 'agy', 'codex']);
    assert.equal(container.querySelector('.braid-order-retry'), null);
    await settle(1, true);
    moveHandle(container, 'dsh', 'ArrowDown');
    moveHandle(container, 'dsh', 'ArrowDown');
    await flushMicrotasks();
    await settle(2, true);
    await settle(3, false);
    assert.deepEqual(cards(), ['agy', 'dsh', 'codex']);
    const retry = container.querySelector('.braid-order-retry');
    retry.click();
    await flushMicrotasks();
    assert.deepEqual(writes[4].patch, writes[3].patch);
    await settle(4, false);
    const stale = container.querySelector('.braid-order-retry');
    moveHandle(container, 'dsh', 'ArrowUp');
    stale.click();
    await flushMicrotasks();
    assert.equal(writes.length, 6);
    await settle(5, true);
    assert.deepEqual(cards(), ['dsh', 'agy', 'codex']);
    panel.destroy();
  });
});

test('a fresh settings read retires a failed retry only when its saved order changed', async () => {
  await withIsolatedWorkspaces(1, async ({ repos: [workspace] }) => {
    const patch = (ui) =>
      executeControlAction({ action: 'settings:patch', workspace, payload: { patch: { ui } } });
    const read = async () =>
      (await executeControlAction({ action: 'settings:get', workspace })).body;
    await patch({ agentOrder: ['agy', 'codex', 'dsh'] });
    await withFakeBoardEnv(async ({ BraidBoard, container }) => {
      let attempts = 0;
      let reads = 0;
      const panel = BraidBoard.mountSettings(container, {
        getSettings: async () => {
          const res = await read();
          reads += 1;
          return { ...res, targets: {} };
        },
        patchSettings: async ({ ui }) => {
          if (++attempts === 1) throw new Error('offline');
          return (await patch(ui)).body;
        },
      });
      await flushMicrotasks();
      await waitFor(
        () => reads >= 1 && !container.querySelector('.braid-order-handle')?.disabled,
        'initial settings load'
      );
      moveHandle(container, 'codex', 'ArrowUp');
      await waitFor(() => container.querySelector('.braid-order-retry'), 'failed order retry');
      await patch({ theme: 'dark' });
      panel.refresh();
      await waitFor(
        () => reads >= 2 && container.querySelector('.braid-order-retry'),
        'settings refresh'
      );
      const retry = container.querySelector('.braid-order-retry');
      assert.ok(retry);
      const latest = ['dsh', 'agy', 'codex'];
      await patch({ agentOrder: latest });
      panel.refresh();
      await waitFor(() => reads >= 3, 'second settings refresh');
      retry.click();
      await waitFor(() => container.querySelector('.braid-order-retry') === null, 'retired retry');
      assert.equal(attempts, 1);
      assert.equal(container.querySelector('.braid-order-retry'), null);
      assert.equal(container.querySelector('.braid-set-agent-card').dataset.agentId, 'dsh');
      assert.deepEqual((await read()).config.ui.agentOrder, latest);
      panel.destroy();
    });
  });
});

test('reopening waits for writes and workspace orders stay local', async () => {
  await withFakeBoardEnv(async ({ BraidBoard, container }) => {
    const pending = [];
    const ui = {};
    let overrides = {};
    const adapter = {
      getSettings: async () => ({ ok: true, config: { ui: { ...ui } }, overrides, targets: {} }),
      patchSettings: (patch) =>
        new Promise((resolve) => {
          pending.push(() => {
            Object.assign(ui, patch.ui);
            resolve({ ok: true });
          });
        }),
    };
    const panel = BraidBoard.mountSettings(container, adapter);
    assert.ok(container.querySelector('.braid-order-handle').disabled);
    await flushMicrotasks();
    moveHandle(container, 'dsh', 'ArrowUp');
    moveHandle(container, 'dsh', 'ArrowUp');
    panel.destroy();
    const reopened = BraidBoard.mountSettings(container, adapter);
    await flushMicrotasks();
    assert.equal(pending.length, 1);
    pending.shift()();
    await flushMicrotasks();
    pending.shift()();
    await flushMicrotasks();
    assert.equal(container.querySelector('.braid-set-agent-card').dataset.agentId, 'dsh');
    let late;
    const get = adapter.getSettings;
    adapter.getSettings = () => new Promise((resolve) => (late = resolve));
    reopened.refresh();
    adapter.getSettings = get;
    overrides = { 'ui.agentOrder': { scope: 'workspace' } };
    reopened.refresh();
    await flushMicrotasks();
    late({ ok: true, config: { ui: { agentOrder: ['agy', 'dsh'] } } });
    await flushMicrotasks();
    assert.equal(container.querySelector('.braid-set-agent-card').dataset.agentId, 'dsh');
    assert.ok(container.querySelector('.braid-order-handle').disabled);
    moveHandle(container, 'dsh', 'ArrowDown');
    await flushMicrotasks();
    assert.equal(pending.length, 0);
    reopened.destroy();
  });
});

test('drag release checks live model IDs, cancels safely and cleans up its listeners', async () => {
  await withFakeBoardEnv(async ({ BraidBoard, container, doc }) => {
    const previousWindow = globalThis.window;
    const win = createFakeNode('window');
    globalThis.window = Object.assign(win, { innerHeight: 800, innerWidth: 500 });
    let panel;
    try {
      let refresh;
      const patches = [];
      const models = (ids) => ({
        ok: true,
        targets: { codex: { models: ids.map((id) => ({ id })) } },
      });
      panel = BraidBoard.mountSettings(container, {
        getSettings: async () => ({ ok: true, config: { ui: {} }, targets: {} }),
        listModels: async (opts) =>
          opts.refresh ? new Promise((resolve) => (refresh = resolve)) : models(['a', 'b', 'c']),
        patchSettings: async (patch) => {
          patches.push(patch);
          return { ok: true };
        },
      });
      await flushMicrotasks();
      const event = (clientY) => ({ clientX: 25, clientY, button: 0, pointerId: 7 });
      const start = () => {
        const list = container.querySelector('.braid-model-listbox');
        list.getBoundingClientRect = () => ({ top: 0, bottom: 160, left: 0, right: 100 });
        const rows = list.querySelectorAll('.braid-model-order-row');
        rows.forEach((row, i) => {
          row.getBoundingClientRect = () => ({ top: 40 * i, bottom: 40 * (i + 1) });
        });
        rows[2].querySelector('.braid-order-handle').emit('pointerdown', event(99));
        doc.emit('pointermove', event(5));
        assert.equal(rows[0].dataset.orderInsert, 'top');
        return list;
      };
      const open = () => {
        container.querySelector('[data-action="settings-refresh-models"]').click();
        container.querySelector('.braid-model-select').click();
      };
      open();
      start();
      doc.emit('pointercancel', event(5));
      start();
      win.emit('keydown', { key: 'Escape', preventDefault() {}, stopPropagation() {} });
      const list = start();
      refresh(models(['b', 'c', 'd']));
      await flushMicrotasks();
      assert.equal(container.querySelector('.braid-model-listbox'), list);
      doc.emit('pointerup', event(5));
      await flushMicrotasks();
      assert.equal(patches.length, 0);
      assert.equal(doc.listenerCount('pointerup'), 0);
      container.querySelector('.braid-model-select').click();
      open();
      start();
      refresh(models(['x', 'b', 'c', 'd']));
      await flushMicrotasks();
      doc.emit('pointerup', event(5));
      await flushMicrotasks();
      assert.deepEqual(patches, [{ ui: { modelOrder: { codex: ['x', 'd', 'b', 'c'] } } }]);
      start();
      panel.destroy();
      for (const type of ['pointermove', 'pointerup', 'pointercancel']) {
        assert.equal(doc.listenerCount(type), 0);
      }
      assert.equal(container.querySelector('.braid-model-popover'), null);
    } finally {
      panel?.destroy();
      if (previousWindow === undefined) delete globalThis.window;
      else globalThis.window = previousWindow;
    }
  });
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
