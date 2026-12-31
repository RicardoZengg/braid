import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as realDelay } from 'node:timers/promises';
import { flushMicrotasks, withFakeBoardEnv } from '../helpers/fake-dom.mjs';
import { executeControlAction } from '../helpers/native.mjs';

const neonEfforts = ['low', 'medium', 'high', 'xhigh'];

async function waitFor(predicate, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await predicate();
    if (value) return value;
    await realDelay(15);
  }
  return predicate();
}

function withIsolatedBraidHome(fn) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'braid-agy-effort-'));
  const prevHome = process.env.BRAID_HOME;
  const prevCfg = process.env.BRAID_CONFIG_DIR;
  process.env.BRAID_HOME = tmp;
  process.env.BRAID_CONFIG_DIR = tmp;
  const cleanup = () => {
    if (prevHome === undefined) delete process.env.BRAID_HOME;
    else process.env.BRAID_HOME = prevHome;
    if (prevCfg === undefined) delete process.env.BRAID_CONFIG_DIR;
    else process.env.BRAID_CONFIG_DIR = prevCfg;
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  };
  try {
    const out = fn(tmp);
    if (out && typeof out.then === 'function') return out.finally(cleanup);
    cleanup();
    return out;
  } catch (err) {
    cleanup();
    throw err;
  }
}

function createDeferred() {
  let resolve;
  const promise = new Promise((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

function sampleAgyModelsList() {
  return [
    { id: 'gemini-4-neon', efforts: neonEfforts },
    { id: 'gemini-4-hydrogen', efforts: neonEfforts },
  ];
}

function createCodexSettingsAdapter(home, agyModels, pendingProbe, isFirstLoad, tracker = null) {
  let saves = Promise.resolve();
  return {
    host: 'codex',
    getInitialState: () => ({ workspaceLabel: home, sessionId: 's1' }),
    getSettings: async () => ({
      ok: true,
      config: { ui: {} },
      enabled_agents: { agy: true, codex: false, claude: false, dsh: false, grok: false },
      targets: { agy: { installed: true, version: '1.5.5', binary: '/bin/agy' } },
    }),
    patchSettings: async () => ({ ok: true, config: { ui: {} }, enabled_agents: {} }),
    listModels: async (opts = {}) => {
      const res = await executeControlAction({
        action: 'models',
        currentHost: 'codex',
        payload: { target: 'agy', fast: true },
      });
      if (opts.target === 'agy' && opts.refresh) return pendingProbe.promise;
      const pending = isFirstLoad();
      return {
        ...res.body,
        targets: {
          agy: {
            target: 'agy',
            source: pending ? 'agy aliases' : 'agy models',
            models: agyModels,
            ...(pending ? { pending_probe: true } : {}),
          },
        },
      };
    },
    saveConfig: async (payload) => {
      const next = saves.then(
        async () =>
          (await executeControlAction({ action: 'config', currentHost: 'codex', payload })).body
      );
      saves = next.catch(() => {});
      if (tracker) tracker.saves = saves;
      return next;
    },
  };
}

test('Codex global settings persists agy neon effort across save, refresh, reopen', async () =>
  withIsolatedBraidHome(async (home) => {
    await withFakeBoardEnv(async ({ BraidBoard, container }) => {
      const agyModels = sampleAgyModelsList();
      const pendingProbe = createDeferred();
      let firstLoad = true;
      const tracker = { saves: Promise.resolve() };
      const makeAdapter = () =>
        createCodexSettingsAdapter(
          home,
          agyModels,
          pendingProbe,
          () => {
            const v = firstLoad;
            firstLoad = false;
            return v;
          },
          tracker
        );

      const settings = BraidBoard.mountSettings(container, makeAdapter(), { initialTab: 'agents' });
      await waitFor(() => container.querySelector('[data-model-slot="agy"] .braid-model-select'));

      const getSendTrigger = () =>
        container.querySelector('[data-model-slot="agy"]')?.querySelector('.braid-model-select');
      const getSendEffortText = () =>
        getSendTrigger()?.querySelector('.braid-model-select-effort')?.textContent || '';

      assert.ok(getSendTrigger(), 'expected agy send model trigger');
      getSendTrigger().click();
      await waitFor(() =>
        container.querySelector('.braid-model-option[data-value="gemini-4-neon"]')
      );
      const neonOpt = container.querySelector('.braid-model-option[data-value="gemini-4-neon"]');
      assert.ok(neonOpt, 'expected gemini-4-neon option');
      neonOpt.click();
      await waitFor(() => getSendTrigger()?.dataset.value === 'gemini-4-neon');
      await tracker.saves;
      assert.equal(getSendTrigger().dataset.value, 'gemini-4-neon');

      getSendTrigger().click();
      await waitFor(() => container.querySelector('.braid-effort-slider'));
      const slider = container.querySelector('.braid-effort-slider');
      assert.ok(slider, 'expected effort slider for gemini-4-neon');
      assert.equal(slider.min, '0');
      assert.equal(slider.max, '3');

      for (const [index, label] of ['Low', 'Medium', 'Extra High', 'High'].entries()) {
        const active = container.querySelector('.braid-effort-slider');
        active.value = ['0', '1', '3', '2'][index];
        active.emit('change');
        await flushMicrotasks();
        assert.equal(getSendEffortText(), label);
      }
      await tracker.saves;
      pendingProbe.resolve({
        ok: true,
        targets: { agy: { models: agyModels } },
        defaults: { agy: { model: 'gemini-4-hydrogen-medium', effort: 'medium' } },
        effective: { agy: { send: { model: 'gemini-4-hydrogen-medium', effort: 'medium' } } },
      });
      await waitFor(() => getSendTrigger()?.dataset.value === 'gemini-4-neon');
      getSendTrigger().click();
      await waitFor(() => container.querySelector('.braid-model-select-effort'));
      assert.equal(getSendTrigger().dataset.value, 'gemini-4-neon');
      assert.equal(getSendEffortText(), 'High');
      settings.destroy();

      // Reopen workbench settings with a fresh adapter -> saved neon + high persists
      const reopened = BraidBoard.mountSettings(container, makeAdapter(), { initialTab: 'agents' });
      await waitFor(
        () => getSendTrigger()?.dataset.value === 'gemini-4-neon' && getSendEffortText() === 'High'
      );
      assert.equal(getSendTrigger().dataset.value, 'gemini-4-neon');
      assert.equal(getSendEffortText(), 'High');
      reopened.destroy();
    });
  }));

test('Codex keeps the saved effort when a full refresh starts during the save', async () => {
  await withFakeBoardEnv(async ({ BraidBoard, container }) => {
    const save = createDeferred();
    const refresh = createDeferred();
    const snapshot = (effort) => ({
      ok: true,
      targets: { agy: { models: sampleAgyModelsList() } },
      defaults: { agy: { model: 'gemini-4-neon', effort } },
      effective: { agy: { send: { model: 'gemini-4-neon-' + effort, effort } } },
    });
    let refreshing = false;
    const adapter = {
      ...createCodexSettingsAdapter('/ws'),
      listModels: async (options) => {
        refreshing = options.refresh;
        return refreshing ? refresh.promise : snapshot('medium');
      },
      saveConfig: () => save.promise,
    };
    const settings = BraidBoard.mountSettings(container, adapter, { initialTab: 'agents' });
    await flushMicrotasks();
    const trigger = () =>
      container.querySelector('[data-model-slot="agy"]').querySelector('.braid-model-select');
    trigger().click();
    const slider = container.querySelector('.braid-effort-slider');
    slider.value = '2';
    slider.emit('change');
    trigger().click();
    container.querySelector('[data-action="settings-refresh-models"]').click();
    assert.equal(refreshing, true);
    save.resolve(snapshot('high'));
    await flushMicrotasks();
    refresh.resolve(snapshot('medium'));
    await flushMicrotasks();
    assert.equal(trigger().querySelector('.braid-model-select-effort').textContent, 'High');
    settings.destroy();
  });
});

test('Codex dispatch accepts Neon effort and suffixed model IDs', async () => {
  await withFakeBoardEnv(async ({ BraidBoard, container }) => {
    const agyModels = sampleAgyModelsList();
    const draft = {};
    const destroy = BraidBoard.mountDispatchPicker(
      container,
      {
        host: 'codex',
        listModels: async () => ({
          ok: true,
          targets: { agy: { target: 'agy', source: 'agy models', models: agyModels } },
          defaults: { agy: { model: 'gemini-4-hydrogen-medium', effort: 'medium' } },
          mappings: { agy: { neon: 'gemini-4-neon-medium' } },
        }),
      },
      'agy',
      draft,
      'zh'
    );
    await flushMicrotasks();
    await flushMicrotasks();

    const trigger = () => container.querySelector('.braid-model-select');
    trigger().click();
    await flushMicrotasks();
    container.querySelector('.braid-model-option[data-value="gemini-4-neon"]').click();
    await flushMicrotasks();
    assert.equal(draft.model, 'gemini-4-neon');

    trigger().click();
    await flushMicrotasks();
    const slider = container.querySelector('.braid-effort-slider');
    assert.ok(slider, 'expected effort slider in agy dispatch picker');
    assert.equal(slider.max, '3');
    slider.value = '2';
    slider.emit('change');
    await flushMicrotasks();
    assert.equal(draft.effort, 'high');
    assert.equal(trigger().querySelector('.braid-model-select-effort')?.textContent, 'High');

    // Custom suffixed model input splits into family + effort without keeping stale draft.effort
    const popover = container.querySelector('.braid-model-popover');
    assert.ok(popover, 'expected open model popover');
    const customInput = popover.querySelector('.braid-model-select');
    assert.ok(customInput, 'expected custom model input');
    customInput.value = 'gemini-4-neon-xhigh';
    popover.querySelector('.braid-mini-btn').click();
    await flushMicrotasks();
    assert.equal(draft.model, 'gemini-4-neon');
    assert.equal(draft.effort, 'xhigh');
    assert.equal(trigger().querySelector('.braid-model-select-effort')?.textContent, 'Extra High');
    destroy();
  });
});

test('unlisted agy effort family still renders 4-tier effort slider', async () => {
  await withFakeBoardEnv(async ({ BraidBoard, container }) => {
    const draft = {};
    const destroy = BraidBoard.mountDispatchPicker(
      container,
      {
        host: 'codex',
        listModels: async () => ({
          ok: true,
          targets: { agy: { target: 'agy', source: 'agy models', models: [] } },
          defaults: { agy: { model: 'gemini-4-neon', effort: 'high' } },
          mappings: { agy: { neon: 'gemini-4-neon-medium' } },
          effective: {
            agy: {
              efforts: ['low', 'medium', 'high', 'xhigh'],
              send: {
                model: 'gemini-4-neon-high',
                effort: 'high',
                modelSource: 'global',
                effortSource: 'global',
              },
            },
          },
        }),
      },
      'agy',
      draft,
      'zh'
    );
    await flushMicrotasks();
    await flushMicrotasks();

    const trigger = container.querySelector('.braid-model-select');
    assert.ok(trigger);
    trigger.click();
    await flushMicrotasks();
    const slider = container.querySelector('.braid-effort-slider');
    assert.ok(slider, 'expected effort slider even when agy model list is empty/unlisted');
    assert.equal(slider.min, '0');
    assert.equal(slider.max, '3');
    destroy();
  });
});
