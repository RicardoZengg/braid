import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { flushMicrotasks, withFakeBoardEnv } from '../helpers/fake-dom.mjs';
import { executeControlAction } from '../helpers/native.mjs';
import { FAKE_FILES } from '../helpers/paths.mjs';

const MODELS = {
  dsh: { models: [{ id: 'm1', efforts: ['low'], label: 'M1' }], pending_probe: true },
};

function boardAdapter(overrides = {}) {
  return {
    host: 'agy',
    getInitialState: () => ({ workspaceLabel: '/ws', sessionId: 's1' }),
    fetchBoard: async () => ({ workspace: '/ws', jobs: [] }),
    getSettings: async () => ({ ok: true, config: { ui: {} }, enabled_agents: {} }),
    patchSettings: async () => ({ ok: true, config: { ui: {} }, enabled_agents: {} }),
    listModels: async () => ({ ok: true, targets: {}, defaults: {} }),
    runDoctor: async () => ({ ok: true }),
    ...overrides,
  };
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function openDrawerAndLoad(container) {
  container.querySelector('.braid-gear-btn').click();
  await flushMicrotasks();
  await flushMicrotasks();
}

test('lazyInit intact: first paint does zero Settings DOM and zero probe requests', async () => {
  await withFakeBoardEnv(async ({ BraidBoard, container }) => {
    const calls = { settings: 0, models: 0, doctor: 0 };
    const adapter = boardAdapter({
      getSettings: async () => {
        calls.settings += 1;
        return { ok: true, config: { ui: {} }, enabled_agents: {} };
      },
      listModels: async () => {
        calls.models += 1;
        return { ok: true, targets: {}, defaults: {} };
      },
      runDoctor: async () => {
        calls.doctor += 1;
        return { ok: true };
      },
    });
    const board = BraidBoard.mount(container, adapter);
    await flushMicrotasks();
    assert.deepEqual(calls, { settings: 0, models: 0, doctor: 0 });
    assert.equal(container.querySelector('.braid-model-section'), null);
    assert.equal(container.querySelector('.braid-set-root'), null);

    await openDrawerAndLoad(container);
    assert.ok(calls.settings > 0, 'opening the drawer loads settings prefs');
    assert.ok(calls.models > 0, 'opening the drawer starts the model probe');
    assert.equal(calls.doctor, 0, 'doctor stays behind the explicit scan button');
    assert.ok(container.querySelector('.braid-model-section'));
    board.destroy();
  });
});

test('model probe: pending target shows probing, then settles to cached', async () => {
  await withFakeBoardEnv(async ({ BraidBoard, container }) => {
    const refresh = deferred();
    let calls = 0;
    const adapter = boardAdapter({
      listModels: async () => {
        calls += 1;
        if (calls === 1) return { ok: true, targets: MODELS, defaults: {} };
        return refresh.promise;
      },
    });
    const board = BraidBoard.mount(container, adapter);
    await openDrawerAndLoad(container);
    const row = container.querySelector('.braid-model-row');
    assert.ok(row, 'the model row renders from the cold load');
    assert.equal(row.dataset.probeState, 'probing');

    refresh.resolve({ ok: true, targets: { dsh: { models: MODELS.dsh.models } }, defaults: {} });
    await flushMicrotasks();
    await flushMicrotasks();
    const settled = container.querySelector('.braid-model-row');
    assert.equal(settled.dataset.probeState, 'cached');
    assert.equal(container.querySelector('.braid-model-probe-retry'), null);
    board.destroy();
  });
});

test('model probe: error keeps a compact reason and Retry recovers', async () => {
  await withFakeBoardEnv(async ({ BraidBoard, container }) => {
    let calls = 0;
    const adapter = boardAdapter({
      listModels: async () => {
        calls += 1;
        if (calls === 1) return { ok: true, targets: MODELS, defaults: {} };
        if (calls === 2) return { ok: false, error: 'probe boom' };
        return { ok: true, targets: { dsh: { models: MODELS.dsh.models } }, defaults: {} };
      },
    });
    const board = BraidBoard.mount(container, adapter);
    await openDrawerAndLoad(container);
    const retry = container.querySelector('.braid-model-probe-retry');
    assert.ok(retry, 'a failed probe must offer Retry');
    assert.equal(container.querySelector('.braid-model-row').dataset.probeState, 'error');
    assert.match(
      container.querySelector('.braid-model-probe-text').textContent,
      /probe boom/,
      'the compact reason is shown, not a silent catch'
    );

    retry.click();
    await flushMicrotasks();
    await flushMicrotasks();
    assert.equal(container.querySelector('.braid-model-probe-retry'), null);
    assert.equal(container.querySelector('.braid-model-row').dataset.probeState, 'cached');
    board.destroy();
  });
});

test('settings read failure: warning bar explains and retry load recovers', async () => {
  await withFakeBoardEnv(async ({ BraidBoard, container }) => {
    let fail = true;
    const adapter = boardAdapter({
      getSettings: async () => {
        if (fail) throw new Error('settings boom');
        return { ok: true, config: { ui: {} }, enabled_agents: {} };
      },
    });
    const inst = BraidBoard.mountSettings(container, adapter);
    await flushMicrotasks();
    const warn = container.querySelector('.braid-set-warnbar');
    assert.ok(warn, 'a failed read shows the warning bar instead of an empty page');
    assert.match(
      warn.querySelector('.braid-set-warnbar-text').textContent,
      /settings boom/,
      'the warning bar carries the reason'
    );
    assert.equal(container.querySelectorAll('.braid-set-tab').length, 3);

    fail = false;
    warn.querySelector('[data-action="settings-retry-load"]').click();
    await flushMicrotasks();
    assert.equal(container.querySelector('.braid-set-warnbar'), null);
    assert.equal(container.querySelectorAll('.braid-set-tab').length, 3);
    inst.destroy();
  });
});

test('doctor runs against the given workspace', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'braid-doctor-ws-'));
  const home = path.join(tmp, 'home');
  fs.mkdirSync(home, { recursive: true });
  const prev = {
    BRAID_HOME: process.env.BRAID_HOME,
    BRAID_CONFIG_DIR: process.env.BRAID_CONFIG_DIR,
    AGY_BIN: process.env.AGY_BIN,
    CODEX_BIN: process.env.CODEX_BIN,
    CLAUDE_BIN: process.env.CLAUDE_BIN,
    DSH_BIN: process.env.DSH_BIN,
    GROK_BIN: process.env.GROK_BIN,
  };
  process.env.BRAID_HOME = home;
  process.env.BRAID_CONFIG_DIR = home;
  for (const [id, file] of Object.entries(FAKE_FILES)) {
    process.env[id.toUpperCase() + '_BIN'] = file;
  }
  try {
    const out = (await executeControlAction({ action: 'doctor', workspace: tmp })).body;
    assert.equal(out.ok, true);
    assert.ok(out.targets && typeof out.contracts === 'object');
    const fallback = (await executeControlAction({ action: 'doctor' })).body;
    assert.equal(fallback.ok, true);
  } finally {
    for (const [key, value] of Object.entries(prev)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
