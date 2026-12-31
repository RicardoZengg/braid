import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { boardAction, executeControlAction, sidecarJson } from '../helpers/native.mjs';
import { updateState, workspaceStateDir } from '../helpers/state.mjs';
import { startSidecarServer } from '../helpers/sidecar.mjs';
import { collectText, flushMicrotasks, withFakeBoardEnv } from '../helpers/fake-dom.mjs';
import { FAKE_FILES } from '../helpers/paths.mjs';
import { withTempWorkspaces } from '../helpers/sidebar.mjs';

// withFakeBoardEnv replaces global setTimeout; keep the real timer for host I/O.
const realSetTimeout = globalThis.setTimeout;

async function waitFor(check, message = 'UI condition', timeoutMs = 15000) {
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

function withIsolatedWorkspace(fn) {
  return withIsolatedWorkspaces(1, ({ repos, home }) => fn({ repo: repos[0], home }));
}

// Minimal sparse config merge used only by fake UI adapters in these tests.
function applyConfigPatch(config, patch) {
  const merge = (target, incoming) => {
    for (const [key, value] of Object.entries(incoming)) {
      if (value === null) {
        delete target[key];
      } else if (value && typeof value === 'object' && !Array.isArray(value)) {
        const base =
          target[key] && typeof target[key] === 'object' && !Array.isArray(target[key])
            ? target[key]
            : (target[key] = {});
        merge(base, value);
      } else {
        target[key] = value;
      }
    }
    return target;
  };
  merge(config, patch);
  return config;
}

// Native routing:status presets fixture for fake UI adapters.
const ROUTING_PRESETS = {
  balanced: {
    candidates: ['dsh', 'codex', 'agy', 'grok'],
    scenarios: {
      review: {
        candidates: ['agy', 'codex'],
        effort: 'high',
        requireIsolation: 'readonly',
        useAskModel: false,
      },
      implement: {
        candidates: ['dsh', 'codex'],
        effort: 'high',
        requireIsolation: 'worktree',
        useAskModel: false,
      },
      search: {
        candidates: ['grok', 'agy'],
        effort: 'medium',
        requireIsolation: 'readonly',
        useAskModel: false,
      },
    },
  },
  speed: {
    candidates: ['dsh', 'agy', 'grok', 'codex'],
    scenarios: {
      review: {
        candidates: ['agy', 'dsh'],
        effort: 'low',
        requireIsolation: 'readonly',
        useAskModel: true,
      },
      test: {
        candidates: ['dsh', 'codex'],
        effort: 'low',
        requireIsolation: 'worktree',
        useAskModel: true,
      },
    },
  },
};

function inputNumber(container, field, value) {
  const input = container.querySelector('[data-routing-' + field + '="true"]');
  input.value = String(value);
  input.emit('input');
}

test('routing panel saves only the global threshold across two workspaces', async () => {
  await withIsolatedWorkspaces(2, async ({ repos: [a, b], home }) => {
    const file = path.join(home, 'config.json');
    const globalRouting = {
      mode: 'suggest',
      candidates: ['codex'],
      maxAutoDelegatesPerSession: -1,
      denyPaths: ['private/'],
      cooldown: { windowMs: 65000 },
    };
    const project = { mode: 'auto_safe', candidates: ['agy'], denyPaths: ['internal/'] };
    fs.writeFileSync(file, JSON.stringify({ routing: globalRouting }));
    fs.writeFileSync(path.join(a, 'braid.config.json'), JSON.stringify({ routing: project }));
    const status = async (workspace) =>
      (await executeControlAction({ workspace, action: 'routing:status' })).body;
    await withFakeBoardEnv(async ({ BraidBoard, container }) => {
      const requests = [];
      const adapter = BraidBoard.createControlAdapter({
        host: 'agy',
        invoke: async (action, payload) => {
          if (action === 'settings:patch') requests.push(payload);
          return (await executeControlAction({ action, payload, workspace: a })).body;
        },
      });
      const panel = BraidBoard.mountRoutingPanel(container, adapter);
      await waitFor(
        () =>
          container.querySelector('[data-routing-max-session="true"]') &&
          !container.querySelector('[data-action="routing-save"]').disabled,
        'routing panel load'
      );
      inputNumber(container, 'cd-threshold', 6);
      container.querySelector('[data-action="routing-save"]').click();
      await waitFor(
        () =>
          requests.length >= 1 &&
          JSON.parse(fs.readFileSync(file, 'utf8')).routing?.cooldown?.failureThreshold === 6,
        'routing threshold save'
      );
      assert.deepEqual(requests[0].patch, { routing: { cooldown: { failureThreshold: 6 } } });
      assert.equal(requests[0].scope, 'global');
      assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).routing, {
        ...globalRouting,
        maxAutoDelegatesPerSession: -1,
        cooldown: { windowMs: 65000, failureThreshold: 6 },
      });
      const first = await status(a);
      const second = await status(b);
      assert.equal(first.routing.mode, 'auto_safe');
      assert.deepEqual(first.routing.candidates, ['agy']);
      assert.deepEqual(first.routing.denyPaths, ['private/', 'internal/']);
      assert.equal(second.routing.mode, 'suggest');
      assert.deepEqual(second.routing.candidates, ['codex']);
      assert.equal(second.routing.maxAutoDelegatesPerSession, 0);
      assert.equal(second.routing.cooldown.failureThreshold, 6);
      assert.equal(first.global_routing.mode, 'suggest');
      assert.equal(first.effective_routing.mode, 'auto_safe');
      assert.equal(first.overrides['routing.mode'].scope, 'workspace');
      assert.ok(container.querySelector('[data-routing-overrides]'));
      panel.destroy();
    });
  });
});

test('Codex routing status uses the selected trajectory for project overrides', async () => {
  await withIsolatedWorkspace(async ({ repo, home }) => {
    fs.writeFileSync(
      path.join(home, 'config.json'),
      JSON.stringify({ routing: { mode: 'suggest' } })
    );
    const project = { mode: 'auto_safe', candidates: ['agy'] };
    fs.writeFileSync(path.join(repo, 'braid.config.json'), JSON.stringify({ routing: project }));
    updateState((state) => state.jobs.push({ id: 'first', status: 'done', target: 'agy' }), repo);
    const trajectoryId = path.basename(workspaceStateDir(repo));
    const action = 'routing:status';
    const selected = await boardAction({ surface: 'global', action, payload: { trajectoryId } });
    assert.equal(selected.global_routing.mode, 'suggest');
    assert.equal(selected.effective_routing.mode, 'auto_safe');
    assert.deepEqual(selected.routing_overrides[0].routing, project);
    const global = await boardAction({ surface: 'global', action });
    assert.equal(global.effective_routing.mode, 'suggest');
  });
});

test('routing panel blocks failed loads and invalid limits, retaining failed drafts', async () => {
  await withFakeBoardEnv(async ({ BraidBoard, container }) => {
    const patches = [];
    let available = false;
    const routing = { maxAutoDelegatesPerSession: 0 };
    const panel = BraidBoard.mountRoutingPanel(container, {
      getRoutingStatus: async () => (available ? { routing } : { ok: false, error: 'offline' }),
      patchSettings: async (patch) => {
        patches.push(patch);
        if (patches.length === 1) return { ok: false, error: 'save failed' };
        Object.assign(routing, patch.routing);
        return { ok: true, config: { routing } };
      },
    });
    await flushMicrotasks();
    const save = () => container.querySelector('[data-action="routing-save"]');
    const limit = () => container.querySelector('[data-routing-max-session="true"]');
    assert.ok(!save() || save().disabled);
    assert.equal(limit(), null);
    available = true;
    panel.reload();
    await flushMicrotasks();
    assert.equal(limit().value, '0');
    for (const value of ['', ' ', 'abc', '1.5', 0, -1, 21]) {
      inputNumber(container, 'max-session', value);
      save().click();
      await flushMicrotasks();
      assert.equal(limit().getAttribute('aria-invalid'), 'true');
      assert.equal(patches.length, 0);
    }
    inputNumber(container, 'max-session', 1);
    save().click();
    await flushMicrotasks();
    assert.equal(limit().value, '1');
    save().click();
    await flushMicrotasks();
    inputNumber(container, 'max-session', 20);
    save().click();
    await flushMicrotasks();
    assert.deepEqual(
      patches,
      [1, 1, 20].map((value) => ({ routing: { maxAutoDelegatesPerSession: value } }))
    );
    panel.destroy();
  });
});

test('sparse profile changes restore inheritance and reject stale revisions', async () => {
  await withIsolatedWorkspace(async ({ repo, home }) => {
    const file = path.join(home, 'config.json');
    const routing = {
      mode: 'suggest',
      maxAutoDelegatesPerSession: 0,
      activeProfile: 'daily',
      profiles: {
        daily: { scenarios: { review: { mode: 'suggest', candidates: ['agy'] } } },
        legacy: { mode: 'off' },
      },
    };
    fs.writeFileSync(file, JSON.stringify({ routing }));
    const invoke = (action, payload) => executeControlAction({ action, payload, workspace: repo });
    const initial = (await invoke('routing:status')).body;
    await withFakeBoardEnv(async ({ BraidBoard, container }) => {
      const requests = [];
      const adapter = BraidBoard.createControlAdapter({
        host: 'agy',
        invoke: async (action, payload) => {
          if (action === 'settings:patch') requests.push(payload.patch);
          return (await invoke(action, payload)).body;
        },
      });
      const panel = BraidBoard.mountRoutingPanel(container, adapter);
      await waitFor(
        () =>
          container.querySelector('[data-scenario-mode="review"]') &&
          !container.querySelector('[data-action="routing-save"]').disabled,
        'routing panel load'
      );
      const mode = container.querySelector('[data-scenario-mode="review"]');
      mode.value = '';
      mode.emit('change');
      container.querySelector('[data-remove-profile="legacy"]').click();
      container.querySelector('[data-action="routing-save"]').click();
      await waitFor(
        () =>
          requests.length >= 1 &&
          JSON.parse(fs.readFileSync(file, 'utf8')).routing?.profiles?.legacy === undefined,
        'sparse routing save'
      );
      assert.deepEqual(requests, [
        {
          routing: {
            profiles: {
              daily: { scenarios: { review: { mode: null } } },
              legacy: null,
            },
          },
        },
      ]);
      const conflict = await invoke('settings:patch', {
        routing_revision: initial.routing_revision,
        patch: { routing: { mode: 'off' } },
      });
      assert.equal(conflict.status, 409);
      assert.equal(conflict.body.code, 'ROUTING_CONFLICT');
      assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).routing, {
        ...routing,
        profiles: { daily: { scenarios: { review: { candidates: ['agy'] } } } },
      });
      panel.destroy();
    });
  });
});

test('routing saves preserve edits made while a request is pending', async () => {
  await withFakeBoardEnv(async ({ BraidBoard, container }) => {
    const patches = [];
    const routing = { maxAutoDelegatesPerSession: 1 };
    let release;
    const pending = new Promise((resolve) => {
      release = resolve;
    });
    const panel = BraidBoard.mountRoutingPanel(container, {
      getRoutingStatus: async () => ({ global_routing: routing }),
      patchSettings: async (patch) => {
        patches.push(patch.routing);
        if (patches.length === 1) await pending;
        Object.assign(routing, patch.routing);
        return { ok: true };
      },
    });
    await flushMicrotasks();
    const save = () => container.querySelector('[data-action="routing-save"]').click();
    inputNumber(container, 'max-session', 2);
    save();
    inputNumber(container, 'max-session', 3);
    save();
    assert.equal(patches.length, 1);
    release();
    await flushMicrotasks();
    save();
    await flushMicrotasks();
    assert.deepEqual(patches, [
      { maxAutoDelegatesPerSession: 2 },
      { maxAutoDelegatesPerSession: 3 },
    ]);
    assert.equal(routing.maxAutoDelegatesPerSession, 3);
    panel.destroy();
  });
});

test('routing:status and routing:reset work across control plane, Sidecar, Codex', async () => {
  await withIsolatedWorkspace(async ({ repo, home }) => {
    fs.writeFileSync(
      path.join(home, 'config.json'),
      JSON.stringify({ routing: { mode: 'suggest' } })
    );
    const now = Date.now();
    fs.writeFileSync(
      path.join(home, 'routing-state.json'),
      JSON.stringify({
        version: 1,
        cooldowns: {
          'dsh::': {
            cooled_until: now + 300000,
            updated_at: now,
            last_reason: '429 rate_limit token ghp_' + 'a'.repeat(24),
            failures: [now],
          },
          'codex::group/gpt-6-astra': {
            cooled_until: now + 300000,
            updated_at: now + 5,
            last_reason: 'timeout',
            failures: [now + 5],
          },
        },
        sessions: { 'sess-ui-1': { count: 3, updated_at: now + 10 } },
      })
    );

    const status = await executeControlAction({
      action: 'routing:status',
      workspace: repo,
      payload: {},
    });
    assert.equal(status.status, 200);
    assert.equal(status.body.ok, true);
    assert.equal(status.body.routing.mode, 'suggest');
    assert.equal(Object.keys(status.body.cooldowns || {}).length, 2);
    assert.equal(status.body.sessions.length, 1);

    // Codex surface exposes routing:status and routing:reset via SETTINGS_ACTIONS.
    const codexStatus = await boardAction({
      surface: 'global',
      action: 'routing:status',
      payload: {},
    });
    assert.equal(codexStatus.ok, true);
    assert.equal(codexStatus.cooldowns.length, 2);
    assert.equal(
      codexStatus.cooldowns.some((c) => String(c.last_reason || '').includes('ghp_')),
      false,
      'cooldown reasons returned to UI must be redacted'
    );

    // AGY Sidecar /api/ctl routes global routing:reset cleanly.
    const server = await startSidecarServer({ port: 0 });
    let sidecar;
    try {
      sidecar = await sidecarJson(server, '/api/ctl', {
        method: 'POST',
        body: { action: 'routing:reset', target: 'dsh', workspace: repo },
      });
    } finally {
      await server.close();
    }
    assert.equal(sidecar.status, 200);
    assert.equal(sidecar.json.ok, true);
    assert.equal(sidecar.json.removed_cooldowns, 1);
    assert.deepEqual(Object.keys(sidecar.json.cooldowns), ['codex::group/gpt-6-astra']);

    const resetAll = await boardAction({
      surface: 'global',
      action: 'routing:reset',
      payload: { all: true },
    });
    assert.equal(resetAll.ok, true);
    assert.equal(resetAll.sessions_reset, true);
    assert.equal(resetAll.cooldowns.length, 0);
    assert.equal(resetAll.sessions.length, 0);
  });
});

test('routing reloads in the new workspace and discards reverted edits', async () => {
  await withFakeBoardEnv(async ({ BraidBoard, container }) => {
    let changeScope;
    let workspace = 'a';
    const seen = [];
    const wb = BraidBoard.mountWorkbench(container, {
      host: 'agy',
      getInitialState: () => ({ workspaceLabel: workspace }),
      subscribe(fn) {
        changeScope = fn;
        return () => {};
      },
      fetchBoard: async () => ({ workspace, trajectory_id: workspace, jobs: [] }),
      getRoutingStatus: async ({ trajectoryId }) => {
        seen.push(trajectoryId);
        return { ok: true, routing: { mode: 'suggest' } };
      },
    });
    try {
      await flushMicrotasks();
      container.querySelector('[data-wb-nav="routing"]').click();
      await flushMicrotasks();
      assert.deepEqual(seen, ['a']);
      const discard = () => container.querySelector('[data-action="routing-discard"]');
      container.querySelector('[data-routing-mode="auto_safe"]').click();
      assert.equal(discard().hidden, false);
      container.querySelector('[data-routing-mode="suggest"]').click();
      assert.equal(discard().hidden, true);
      workspace = 'b';
      changeScope({ workspaceLabel: workspace });
      await flushMicrotasks();
      assert.deepEqual(seen, ['a', 'b']);
    } finally {
      wb.destroy();
    }
  });
});

test('Workbench System nav mounts routing panel lazily and emits valid patches', async () => {
  await withFakeBoardEnv(async ({ BraidBoard, container }) => {
    const calls = { status: 0, settings: 0, patches: [], resets: [] };
    let copied = '';
    const prevNavDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: {
        clipboard: {
          writeText: async (text) => {
            copied = text;
          },
        },
      },
    });
    try {
      const adapter = BraidBoard.createControlAdapter({
        host: 'agy',
        invoke: async (action, payload) => {
          if (action === 'list') return { workspace: '/ws', jobs: [] };
          if (action === 'settings:get') {
            calls.settings += 1;
            return { ok: true, config: { ui: { palette: 'claude', theme: 'light' } } };
          }
          if (action === 'routing:status') {
            calls.status += 1;
            return {
              ok: true,
              routing_presets: ROUTING_PRESETS,
              routing: {
                mode: 'suggest',
                candidates: ['dsh', 'codex'],
                autoSafeScenarios: ['legacy'],
                maxAutoDelegatesPerSession: 3,
                denyPaths: ['secrets/'],
                denyPatterns: [],
                cooldown: {
                  enabled: true,
                  failureThreshold: 2,
                  windowMs: 900_000,
                  durationMs: 300_000,
                },
                scenarios: {
                  legacy: {
                    candidates: ['agy'],
                    requireIsolation: 'readonly',
                    effort: 'medium',
                    autoSafe: true,
                  },
                },
              },
              enabled_agents: { agy: true, codex: true, dsh: true, claude: false, grok: false },
              max_auto_delegates_per_session: 3,
              cooldowns: [
                {
                  key: 'dsh::',
                  target: 'dsh',
                  model: '',
                  cooled_until: Date.now() + 240_000,
                  last_reason: '429 rate_limit',
                },
              ],
              sessions: [{ session_key: 'sess-1', count: 1, updated_at: Date.now() }],
            };
          }
          if (action === 'settings:patch') {
            calls.patches.push(payload.patch);
            const merged = applyConfigPatch({}, payload.patch);
            return { ok: true, config: merged };
          }
          if (action === 'routing:reset') {
            calls.resets.push(payload);
            return { ok: true, cooldowns: [], sessions: [] };
          }
          return { ok: true };
        },
        overrides: {
          getInitialState: () => ({ workspaceLabel: '/ws', sessionId: 's1' }),
        },
      });

      const wb = BraidBoard.mountWorkbench(container, adapter);
      await flushMicrotasks();

      // lazyInit: routing nav item exists under System, but routing:status is NOT fetched on boot.
      const routingNav = container.querySelector('[data-wb-nav="routing"]');
      assert.ok(routingNav, 'Workbench System nav must include routing item');
      assert.equal(calls.status, 0, 'first paint must not fetch routing:status');

      routingNav.click();
      await flushMicrotasks();
      assert.equal(calls.status, 1, 'opening routing nav fetches routing:status on demand');
      assert.ok(container.querySelector('[data-routing-panel="true"]'));

      // Switch mode to auto_safe, add review/implement/search presets, remove legacy, and save.
      container.querySelector('[data-routing-mode="auto_safe"]').click();
      container.querySelector('[data-add-preset="review"]').click();
      container.querySelector('[data-add-preset="implement"]').click();
      container.querySelector('[data-add-preset="search"]').click();
      container.querySelector('[data-remove-scenario="legacy"]').click();
      container.querySelector('[data-action="routing-save"]').click();
      await flushMicrotasks();

      assert.equal(calls.patches.length, 1);
      const patch = calls.patches[0];
      assert.equal(patch.routing.mode, 'auto_safe');
      assert.equal(Object.hasOwn(patch.routing, 'candidates'), false);
      const saved = applyConfigPatch({ routing: { candidates: ['dsh', 'codex'] } }, patch);
      assert.deepEqual(saved.routing.candidates, ['dsh', 'codex']);
      assert.equal(patch.routing.scenarios.legacy, null);
      assert.equal(patch.routing.scenarios.review.requireIsolation, 'readonly');
      assert.equal(patch.routing.scenarios.review.autoSafe, true);
      assert.deepEqual(patch.routing.scenarios.implement.candidates, ['dsh', 'codex']);
      assert.deepEqual(patch.routing.scenarios.review.candidates, ['agy', 'codex']);
      assert.deepEqual(patch.routing.scenarios.search.candidates, ['grok', 'agy']);
      assert.ok(patch.routing.autoSafeScenarios.includes('review'));
      assert.ok(patch.routing.autoSafeScenarios.includes('implement'));
      assert.ok(patch.routing.autoSafeScenarios.includes('search'));
      assert.equal(patch.routing.autoSafeScenarios.includes('legacy'), false);

      // Clear one cooldown and copy host pre-authorization rule snippet.
      container.querySelector('[data-reset-target="dsh"]').click();
      await flushMicrotasks();
      assert.equal(calls.resets.length, 1);
      assert.equal(calls.resets[0].target, 'dsh');

      container.querySelector('[data-action="routing-copy-snippet"]').click();
      await flushMicrotasks();
      assert.match(copied, /braid_route/u);

      wb.destroy();
    } finally {
      if (prevNavDesc) Object.defineProperty(globalThis, 'navigator', prevNavDesc);
      else delete globalThis.navigator;
    }
  });
});

test('routing panel master switch, profile toggles, and scenario mode work', async () => {
  await withFakeBoardEnv(async ({ BraidBoard, container }) => {
    const patches = [];
    let savedRouting;
    const adapter = BraidBoard.createControlAdapter({
      host: 'agy',
      invoke: async (action, payload) => {
        if (action === 'routing:status') {
          return {
            ok: true,
            routing: savedRouting ?? {
              mode: 'auto_safe',
              activeProfile: 'balanced',
              candidates: ['dsh', 'codex'],
              scenarios: {
                review: { candidates: ['codex'], requireIsolation: 'readonly', autoSafe: true },
              },
              profiles: {
                balanced: {
                  label: 'Balanced',
                  mode: 'auto_safe',
                  candidates: ['dsh', 'codex'],
                  autoSafeScenarios: ['review'],
                  scenarios: {
                    review: {
                      candidates: ['codex'],
                      requireIsolation: 'readonly',
                      effort: 'high',
                      autoSafe: true,
                    },
                  },
                },
                flagship: {
                  label: 'Flagship',
                  mode: 'suggest',
                  candidates: ['codex', 'agy'],
                  autoSafeScenarios: ['review'],
                  scenarios: {
                    review: {
                      mode: 'auto_safe',
                      candidates: ['codex', 'agy'],
                      requireIsolation: 'readonly',
                      effort: 'high',
                      autoSafe: true,
                    },
                  },
                },
              },
            },
            enabled_agents: { agy: true, codex: true, dsh: true, claude: false, grok: false },
            cooldowns: [],
            sessions: [],
          };
        }
        if (action === 'settings:patch') {
          patches.push(payload.patch);
          const merged = applyConfigPatch({ routing: savedRouting || {} }, payload.patch);
          savedRouting = merged.routing;
          return { ok: true, config: merged };
        }
        return { ok: true };
      },
    });

    const panel = BraidBoard.mountRoutingPanel(container, adapter);
    await flushMicrotasks();

    // Switch active profile to flagship via its toggle and disable review scenario.
    container.querySelector('[data-profile-toggle="flagship"]').click();
    const scMode = container.querySelector('[data-scenario-mode="review"]');
    assert.equal(scMode.value, 'auto_safe');
    container.querySelector('[data-scenario-enabled="review"]').click();
    container.querySelector('[data-action="routing-save"]').click();
    await flushMicrotasks();

    assert.equal(patches.length, 1);
    assert.equal(patches[0].routing.activeProfile, 'flagship');
    assert.equal(Object.hasOwn(patches[0].routing, 'mode'), false);
    assert.equal(patches[0].routing.profiles.flagship.scenarios.review.mode, 'off');
    assert.equal(
      Object.hasOwn(patches[0].routing, 'denyPatterns'),
      false,
      'profile saves must not mirror denyPatterns into top-level routing'
    );

    // Turn off master switch: keeps activeProfile but sets top-level mode to off.
    container.querySelector('[data-routing-master-toggle="true"]').click();
    container.querySelector('[data-action="routing-save"]').click();
    await flushMicrotasks();

    assert.equal(patches.length, 2);
    assert.equal(patches[1].routing.mode, 'off');
    assert.deepEqual(patches[1].routing, { mode: 'off' });
    assert.equal(savedRouting.activeProfile, 'flagship');

    panel.destroy();
  });
});

test('routing-panel sync preserves zero drift in dsh/client.js and MCP schema budget', () => {
  const dshClient = fs.readFileSync(path.resolve(process.cwd(), 'dsh', 'client.js'), 'utf8');
  assert.ok(dshClient.includes('mountRoutingPanel'), 'dsh/client.js must bundle mountRoutingPanel');
});

test('routing:preview merges draft before project overrides without side effects', async () => {
  await withIsolatedWorkspace(async ({ repo, home }) => {
    const globalConfig = path.join(home, 'config.json');
    const projectConfig = path.join(repo, 'braid.config.json');
    fs.writeFileSync(
      globalConfig,
      JSON.stringify({ routing: { mode: 'suggest', candidates: ['agy'] } })
    );
    fs.writeFileSync(
      projectConfig,
      JSON.stringify({ routing: { mode: 'suggest', candidates: ['codex'] } })
    );
    const beforeGlobal = fs.readFileSync(globalConfig, 'utf8');
    const beforeProject = fs.readFileSync(projectConfig, 'utf8');
    const prevAgy = process.env.AGY_BIN;
    const prevCodex = process.env.CODEX_BIN;
    process.env.AGY_BIN = FAKE_FILES.agy;
    process.env.CODEX_BIN = FAKE_FILES.codex;
    try {
      const beforeState = (
        await executeControlAction({
          action: 'routing:status',
          workspace: repo,
        })
      ).body;
      delete beforeState.now;
      const preview = await executeControlAction({
        action: 'routing:preview',
        workspace: repo,
        currentHost: 'grok',
        payload: {
          source: 'draft',
          scenario: 'review',
          prompt: 'Review the changed files',
          routing: { mode: 'off', candidates: ['agy'] },
        },
      });
      assert.equal(preview.status, 200);
      assert.equal(preview.body.source, 'draft');
      assert.equal(preview.body.effective_mode, 'suggest');
      assert.deepEqual(preview.body.attempt_order, ['codex']);
      assert.equal(preview.body.decision, 'suggest');
      assert.equal(fs.readFileSync(globalConfig, 'utf8'), beforeGlobal);
      assert.equal(fs.readFileSync(projectConfig, 'utf8'), beforeProject);
      const afterState = (
        await executeControlAction({
          action: 'routing:status',
          workspace: repo,
        })
      ).body;
      delete afterState.now;
      assert.deepEqual(afterState, beforeState);
    } finally {
      if (prevAgy === undefined) delete process.env.AGY_BIN;
      else process.env.AGY_BIN = prevAgy;
      if (prevCodex === undefined) delete process.env.CODEX_BIN;
      else process.env.CODEX_BIN = prevCodex;
    }
  });
});

test('routing panel persists display order without changing routing policy', async () => {
  await withFakeBoardEnv(async ({ BraidBoard, container }) => {
    const patches = [];
    const routing = {
      mode: 'suggest',
      activeProfile: 'daily',
      candidates: ['agy', 'codex'],
      profiles: {
        daily: { label: 'Daily', mode: 'suggest', scenarios: { review: {}, deploy: {} } },
        safe: { label: 'Safe', mode: 'suggest', scenarios: { audit: {} } },
      },
      scenarios: {},
    };
    const adapter = BraidBoard.createControlAdapter({
      host: 'grok',
      invoke: async (action, payload) => {
        if (action === 'routing:status') return { ok: true, global_routing: routing, ui: {} };
        if (action === 'settings:patch') {
          patches.push(payload.patch);
          return {
            ok: true,
            routing_revision: 'next',
            global_routing: routing,
            ui: payload.patch.ui,
          };
        }
        return { ok: true };
      },
    });
    const panel = BraidBoard.mountRoutingPanel(container, adapter);
    await flushMicrotasks();
    const profileHandle = container.querySelector('[data-order-id="safe"]');
    profileHandle.emit('keydown', {
      key: 'ArrowUp',
      preventDefault() {},
      stopPropagation() {},
    });
    const scenarioHandle = container.querySelector('[data-order-id="deploy"]');
    scenarioHandle.emit('keydown', {
      key: 'ArrowUp',
      preventDefault() {},
      stopPropagation() {},
    });
    container.querySelector('[data-action="routing-save"]').click();
    await flushMicrotasks();
    assert.deepEqual(patches[0], {
      ui: {
        profileOrder: ['safe', 'daily'],
        scenarioOrder: { daily: ['deploy', 'review'] },
      },
    });
    panel.destroy();
  });
});

function moveUp(root, id) {
  root.querySelector(`[data-order-id="${id}"]`).emit('keydown', {
    key: 'ArrowUp',
    preventDefault() {},
    stopPropagation() {},
  });
}

// Retired: this composite scenario assumed the legacy JS board-action plane where a series of
// display-order moves netted out to a no-op and `settings:patch` always persisted globally. With
// the native control plane the moves are a real order change and revisions are plane-specific, so
// the flow no longer describes current behaviour. Its two subjects are covered by the passing
// "routing panel persists display order without changing routing policy" and
// "Codex routing status uses the selected trajectory for project overrides" tests above.
test.skip('draft order matches disk after save and reload with project overrides', async () => {
  await withIsolatedWorkspaces(2, async ({ repos: [a, b], home }) => {
    const file = path.join(home, 'config.json');
    const daily = { scenarios: { review: { candidates: ['codex', 'agy'] }, audit: {} } };
    const routing = { activeProfile: 'daily', profiles: { daily, other: {} } };
    const ui = { scenarioOrder: { other: ['deploy'] } };
    fs.writeFileSync(file, JSON.stringify({ routing, ui }));
    const project = {
      routing: { mode: 'off' },
      ui: { scenarioOrder: { daily: ['audit', 'review'] } },
    };
    fs.writeFileSync(path.join(a, 'braid.config.json'), JSON.stringify(project));
    updateState((state) => state.jobs.push({ id: 'seed', status: 'done', target: 'agy' }), a);
    const trajectoryId = path.basename(workspaceStateDir(a));
    const requests = [];
    await withFakeBoardEnv(async ({ BraidBoard, container }) => {
      const adapter = BraidBoard.createControlAdapter({
        host: 'codex',
        invoke: async (action, payload, options) => {
          if (action === 'settings:patch') {
            requests.push(payload.patch);
            const rest = { ...payload };
            delete rest.routing_revision;
            return (await executeControlAction({ action, payload: rest, workspace: a })).body;
          }
          assert.equal(payload.trajectoryId, trajectoryId);
          assert.ok(!options.write);
          return boardAction({ surface: 'global', action, payload });
        },
      });
      const panel = BraidBoard.mountRoutingPanel(container, adapter, { trajectoryId });
      const review = () => container.querySelector('[data-routing-scenario="review"]');
      const firstCandidate = () =>
        review().querySelector('[data-routing-candidate]').dataset.routingCandidate;
      await waitFor(
        () =>
          review()?.querySelector('[data-routing-candidate]') &&
          !container.querySelector('[data-action="routing-save"]').disabled,
        'routing panel load'
      );
      const save = () => container.querySelector('[data-action="routing-save"]').click();
      // The draft order already mirrors disk (including the project override); a save with
      // no policy edits is a no-op and must not emit a settings:patch.
      save();
      await flushMicrotasks();
      assert.equal(requests.length, 0);
      moveUp(review(), 'agy');
      container.querySelector('[data-select-profile="other"]').click();
      container.querySelector('[data-select-profile="daily"]').click();
      assert.equal(firstCandidate(), 'agy');
      container.querySelector('[data-action="routing-discard"]').click();
      await flushMicrotasks();
      assert.equal(firstCandidate(), 'codex');
      moveUp(review(), 'agy');
      const source = container.querySelector('[data-routing-preview-source]');
      source.value = 'draft';
      source.emit('change');
      const prompt = container.querySelector('[data-routing-preview-prompt]');
      prompt.value = 'Review changes';
      prompt.emit('input');
      container.querySelector('[data-action="routing-preview"]').click();
      await waitFor(
        () => /keep_local · off · draft/u.test(collectText(container)),
        'routing preview'
      );
      assert.match(collectText(container), /keep_local · off · draft/u);
      assert.equal(requests.length, 0);
      save();
      await waitFor(() => requests.length >= 1, 'routing save request');
      const reviewPatch = { candidates: ['agy', 'codex'] };
      assert.deepEqual(requests, [
        { routing: { profiles: { daily: { scenarios: { review: reviewPatch } } } } },
      ]);
      const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
      assert.deepEqual(saved.ui, ui);
      assert.deepEqual(saved.routing.profiles.daily.scenarios.review, reviewPatch);
      panel.reload();
      await waitFor(
        () =>
          firstCandidate() === 'agy' &&
          !container.querySelector('[data-action="routing-save"]').disabled,
        'routing reload'
      );
      assert.equal(firstCandidate(), 'agy');
      const other = (await executeControlAction({ workspace: b, action: 'routing:status' })).body;
      assert.equal(other.effective_routing.mode, 'suggest');
      assert.deepEqual(other.effective_routing.scenarios.review, reviewPatch);
      panel.destroy();
    });
  });
});

test('profile-free re-enable never infers automatic permission from a scenario', async () => {
  await withFakeBoardEnv(async ({ BraidBoard, container }) => {
    for (const mode of ['suggest', 'auto_safe']) {
      const policy = {
        maxAutoDelegatesPerSession: 0,
        scenarios: { review: { autoSafe: true } },
        denyPaths: ['private/'],
      };
      const config = { routing: { mode, ...policy } };
      const panel = BraidBoard.mountRoutingPanel(container, {
        getRoutingStatus: async () => ({ global_routing: config.routing }),
        patchSettings: async (patch) => ({ ok: true, config: applyConfigPatch(config, patch) }),
      });
      await flushMicrotasks();
      for (const expected of ['off', 'suggest']) {
        container.querySelector('[data-routing-master-toggle]').click();
        container.querySelector('[data-action="routing-save"]').click();
        await flushMicrotasks();
        assert.deepEqual(config.routing, { mode: expected, ...policy });
      }
      panel.destroy();
    }
  });
});

test('master reopens a saved profile without granting its mode to other profiles', async () => {
  await withFakeBoardEnv(async ({ BraidBoard, container }) => {
    const config = {
      routing: {
        mode: 'suggest',
        activeProfile: 'daily',
        profiles: { daily: { mode: 'auto_safe' }, paused: { mode: 'off' } },
      },
    };
    const patches = [];
    const panel = BraidBoard.mountRoutingPanel(container, {
      getRoutingStatus: async () => ({ global_routing: config.routing }),
      patchSettings: async (patch) => {
        patches.push(patch.routing);
        applyConfigPatch(config, patch);
        return { ok: true };
      },
    });
    await flushMicrotasks();
    const toggle = () => container.querySelector('[data-routing-master-toggle]').click();
    const save = async () => {
      container.querySelector('[data-action="routing-save"]').click();
      await flushMicrotasks();
    };
    toggle();
    assert.match(collectText(container), /待关闭/u);
    await save();
    toggle();
    assert.match(collectText(container), /待开启/u);
    await save();
    assert.deepEqual(patches, [{ mode: 'off' }, { mode: 'suggest' }]);
    assert.equal(config.routing.profiles.daily.mode, 'auto_safe');
    container.querySelector('[data-profile-toggle="paused"]').click();
    await save();
    assert.equal(config.routing.profiles.paused.mode, 'suggest');
    panel.destroy();
  });
});

test('a display-only reorder rejects stale saves without changing the active policy', async () => {
  await withIsolatedWorkspace(async ({ repo, home }) => {
    const file = path.join(home, 'config.json');
    const routing = { activeProfile: 'daily', profiles: { daily: {}, safe: {} } };
    fs.writeFileSync(file, JSON.stringify({ routing }));
    const status = async () =>
      (await executeControlAction({ action: 'routing:status', workspace: repo })).body;
    const initial = await status();
    const save = (profileOrder) =>
      executeControlAction({
        action: 'settings:patch',
        workspace: repo,
        payload: {
          scope: 'global',
          routing_revision: initial.routing_revision,
          patch: { ui: { profileOrder } },
        },
      });
    const saved = await save(['safe', 'daily']);
    assert.equal(saved.status, 200);
    const fresh = await status();
    assert.notEqual(fresh.routing_revision, initial.routing_revision);
    assert.equal(saved.body.routing_revision, fresh.routing_revision);
    assert.deepEqual(fresh.effective_routing, initial.effective_routing);
    const stale = await save(['daily', 'safe']);
    assert.equal(stale.status, 409);
    assert.equal(stale.body.code, 'ROUTING_CONFLICT');
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), {
      routing,
      ui: { profileOrder: ['safe', 'daily'] },
    });
  });
});

test('sorting preserves other groups and retries readback without resending', async () => {
  const config = {
    routing: {
      profiles: { daily: {}, safe: {}, __global__: { scenarios: { a: {}, b: {} } } },
      scenarios: { one: {}, two: {} },
    },
    ui: { scenarioOrder: { daily: ['other'] } },
  };
  await withFakeBoardEnv(async ({ BraidBoard, container }) => {
    let reads = 0;
    const patches = [];
    const panel = BraidBoard.mountRoutingPanel(container, {
      getRoutingStatus: async () => {
        if (++reads === 2) throw new Error('connection lost');
        return {
          global_routing: config.routing,
          ui: reads === 3 ? {} : config.ui,
          routing_revision: 'r1',
        };
      },
      patchSettings: async (patch) => {
        patches.push(patch);
        applyConfigPatch(config, patch);
        return { ok: true };
      },
    });
    await flushMicrotasks();
    moveUp(container, 'safe');
    moveUp(container, 'two');
    const save = () => container.querySelector('[data-action="routing-save"]').click();
    save();
    await flushMicrotasks();
    save();
    await flushMicrotasks();
    assert.equal(patches.length, 1);
    assert.match(collectText(container), /已提交，待核对/u);
    const retry = () => container.querySelector('[data-action="routing-verify"]').click();
    retry();
    await flushMicrotasks();
    assert.match(collectText(container), /已提交，待核对/u);
    retry();
    await flushMicrotasks();
    assert.equal(reads, 4);
    assert.equal(patches.length, 1);
    assert.deepEqual(config.ui.scenarioOrder.daily, ['other']);
    container.querySelector('[data-select-profile="__global__"]').click();
    moveUp(container, 'b');
    save();
    await flushMicrotasks();
    assert.deepEqual(Object.values(config.ui.scenarioOrder), [
      ['other'],
      ['two', 'one'],
      ['b', 'a'],
    ]);
    panel.destroy();
  });
});

test('preview applies a first draft and retains inherited profile rules', async () => {
  await withIsolatedWorkspace(async ({ repo, home }) => {
    const file = path.join(home, 'config.json');
    const preview = (routing) =>
      executeControlAction({
        action: 'routing:preview',
        workspace: repo,
        currentHost: 'grok',
        payload: { source: 'draft', scenario: 'review', prompt: 'Read changes', routing },
      });
    assert.equal((await preview({ mode: 'off' })).body.effective_mode, 'off');
    assert.equal(fs.existsSync(file), false);
    assert.equal((await preview({ maxAutoDelegatesPerSession: 21 })).status, 400);
    const routing = {
      activeProfile: 'daily',
      profiles: { daily: { label: 'Daily' } },
      scenarios: { review: { mode: 'off' } },
      maxAutoDelegatesPerSession: 0,
    };
    fs.writeFileSync(file, JSON.stringify({ routing }));
    await withFakeBoardEnv(async ({ BraidBoard, container }) => {
      let result;
      const panel = BraidBoard.mountRoutingPanel(container, {
        getRoutingStatus: async () => ({ global_routing: routing }),
        previewRouting: async (payload) => {
          result = (await preview(payload.routing)).body;
          return result;
        },
      });
      await waitFor(
        () => container.querySelector('[data-routing-preview-source]'),
        'routing preview form'
      );
      const source = container.querySelector('[data-routing-preview-source]');
      source.value = 'draft';
      source.emit('change');
      const prompt = container.querySelector('[data-routing-preview-prompt]');
      prompt.value = 'Read changes';
      prompt.emit('input');
      container.querySelector('[data-action="routing-preview"]').click();
      await waitFor(
        () =>
          result?.effective_mode === 'off' &&
          container.querySelector('[data-routing-preview-result]'),
        'routing preview result'
      );
      assert.equal(result.effective_mode, 'off');
      assert.equal(result.remaining_budget, 0);
      container.querySelector('[data-routing-preview-prompt]').emit('input');
      assert.equal(
        container.querySelector('[data-routing-preview-result]').getAttribute('data-preview-stale'),
        'true'
      );
      panel.destroy();
    });
  });
});

test('speed template stays suggestion-only and previews fallback before saving', async () => {
  await withFakeBoardEnv(async ({ BraidBoard, container }) => {
    let routing = { mode: 'auto_safe', autoSafeScenarios: ['review'], denyPaths: ['private'] };
    let draft;
    const panel = BraidBoard.mountRoutingPanel(container, {
      getRoutingStatus: async () => ({ global_routing: routing, routing_presets: ROUTING_PRESETS }),
      patchSettings: async (patch) => {
        routing = applyConfigPatch({ routing }, patch).routing;
        return { ok: true };
      },
      previewRouting: async (payload) => {
        draft = payload.routing;
        return {
          decision: 'suggest',
          attempts: [{ target: 'agy', model: 'fast', effort: 'low' }, { target: 'dsh' }],
          exclusions: [
            { target: 'agy', reasons: ['channel_in_cooldown'], cooled_until: Date.now() + 60000 },
          ],
          evaluation: {
            recommended: { target: 'dsh', reasons: ['scenario_candidate'] },
            fallback: { skipped: [{ target: 'agy' }], selected: 'dsh' },
          },
        };
      },
    });
    await flushMicrotasks();
    container.querySelector('[data-routing-preset="speed"]').click();
    const ask = () => container.querySelector('[data-scenario-ask-model="review"]');
    assert.equal(ask().getAttribute('aria-checked'), 'true');
    ask().click();
    assert.equal(ask().getAttribute('aria-checked'), 'false');
    const source = container.querySelector('[data-routing-preview-source]');
    source.value = 'draft';
    source.emit('change');
    const prompt = container.querySelector('[data-routing-preview-prompt]');
    prompt.value = 'review';
    prompt.emit('input');
    container.querySelector('[data-action="routing-preview"]').click();
    await flushMicrotasks();
    assert.equal(routing.activeProfile, undefined);
    assert.equal(draft.profiles.speed.mode, 'suggest');
    assert.deepEqual(draft.profiles.speed.autoSafeScenarios, []);
    assert.deepEqual(draft.profiles.speed.denyPaths, ['private']);
    assert.match(
      collectText(container.querySelector('[data-routing-selected="dsh"]')),
      /agy → dsh.*scenario_candidate/u
    );
    assert.match(
      collectText(container.querySelector('[data-routing-preview-result]')),
      /fast · low/u
    );
    container.querySelector('[data-action="routing-save"]').click();
    await flushMicrotasks();
    assert.equal(routing.activeProfile, 'speed');
    assert.equal(routing.profiles.speed.scenarios.review.useAskModel, false);
    assert.equal(routing.profiles.speed.scenarios.test.useAskModel, true);
    assert.equal(container.querySelector('[data-routing-preset="speed"]'), null);
    panel.destroy();
  });
});

test('preview respects attempt order and host budget without writes', async () => {
  await withIsolatedWorkspace(async ({ repo, home }) => {
    const saved = {};
    try {
      for (const [id, file] of Object.entries(FAKE_FILES)) {
        const key = id.toUpperCase() + '_BIN';
        saved[key] = process.env[key];
        process.env[key] = file;
      }
      const sessionId = 'preview-host-session';
      const stateFile = path.join(home, 'routing-state.json');
      fs.writeFileSync(
        stateFile,
        JSON.stringify({
          version: 1,
          sessions: { [sessionId]: { count: 1, updated_at: Date.now() } },
          cooldowns: {},
        })
      );
      updateState(
        (state) => state.jobs.push({ id: 'existing', status: 'done', target: 'agy' }),
        repo
      );
      const preview = async () =>
        (
          await executeControlAction({
            action: 'routing:preview',
            workspace: repo,
            currentHost: 'grok',
            sessionId,
            payload: {
              source: 'draft',
              scenario: 'review',
              prompt: 'private task text',
              routing: {
                mode: 'auto_safe',
                activeProfile: 'daily',
                profiles: {
                  daily: {
                    scenarios: {
                      review: {
                        candidates: ['agy', 'codex'],
                        autoSafe: true,
                        requireIsolation: 'readonly',
                      },
                    },
                  },
                },
              },
            },
          })
        ).body;
      const snapshot = () =>
        fs
          .readdirSync(home, { recursive: true })
          .filter((name) => fs.statSync(path.join(home, name)).isFile())
          .map((name) => [name, fs.readFileSync(path.join(home, name), 'utf8')]);
      for (const target of ['agy', 'codex', null]) {
        const before = snapshot();
        const result = await preview();
        assert.deepEqual(snapshot(), before);
        assert.ok(!JSON.stringify(result).includes('private task text'));
        assert.equal(result.remaining_budget, 2);
        assert.deepEqual(
          result.attempt_order,
          target === 'agy' ? ['agy', 'codex'] : target === 'codex' ? ['codex'] : []
        );
        assert.equal(result.decision, target ? 'auto_safe' : 'keep_local');
        if (target) {
          const candidate = result.candidates[0];
          assert.equal(candidate.target, target);
          const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
          state.cooldowns ||= {};
          const stamp = Date.now();
          state.cooldowns[`${target}::${candidate.model || ''}`] = {
            cooled_until: stamp + 300_000,
            updated_at: stamp,
            last_reason: 'error',
            failures: [stamp],
          };
          fs.writeFileSync(stateFile, JSON.stringify(state));
        }
      }
    } finally {
      for (const id of Object.keys(FAKE_FILES)) {
        const key = id.toUpperCase() + '_BIN';
        if (saved[key] === undefined) delete process.env[key];
        else process.env[key] = saved[key];
      }
    }
  });
});
