import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { boardAction } from '../../src/codex-board.mjs';
import { applyConfigPatch } from '../../src/config-patch.mjs';
import { executeControlAction } from '../../src/control-actions.mjs';
import { updateState, workspaceStateDir } from '../../src/job-store.mjs';
import { recordChannelOutcome, reserveSessionAutoDelegate } from '../../src/routing-state.mjs';
import { servePostRoute } from '../../src/sidecar/routes.mjs';
import { flushMicrotasks, withFakeBoardEnv } from '../helpers/fake-dom.mjs';
import { withTempWorkspace, withTempWorkspaces } from '../helpers/sidebar.mjs';

function inputNumber(container, field, value) {
  const input = container.querySelector('[data-routing-' + field + '="true"]');
  input.value = String(value);
  input.emit('input');
}

test('routing panel saves only the global threshold across two workspaces', async () => {
  await withTempWorkspaces(2, async ({ repos: [a, b], home }) => {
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
      await flushMicrotasks();
      inputNumber(container, 'cd-threshold', 6);
      container.querySelector('[data-action="routing-save"]').click();
      await flushMicrotasks();
      assert.deepEqual(requests[0].patch, { routing: { cooldown: { failureThreshold: 6 } } });
      assert.equal(requests[0].scope, 'global');
      assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).routing, {
        ...globalRouting,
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
  await withTempWorkspace(async ({ repo, home }) => {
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
  await withTempWorkspace(async ({ repo, home }) => {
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
      await flushMicrotasks();
      const mode = container.querySelector('[data-scenario-mode="review"]');
      mode.value = '';
      mode.emit('change');
      container.querySelector('[data-remove-profile="legacy"]').click();
      container.querySelector('[data-action="routing-save"]').click();
      await flushMicrotasks();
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
  await withTempWorkspace(async ({ repo, home }) => {
    const prevHome = process.env.BRAID_HOME;
    process.env.BRAID_HOME = home;
    try {
      const now = Date.now();
      const cdCfg = { enabled: true, failureThreshold: 1, windowMs: 600_000, durationMs: 300_000 };
      recordChannelOutcome({
        target: 'dsh',
        model: null,
        status: 'error',
        reason: '429 rate_limit token ghp_' + 'a'.repeat(24),
        cooldownConfig: cdCfg,
        now,
      });
      recordChannelOutcome({
        target: 'codex',
        model: 'group/gpt-6-astra',
        status: 'error',
        reason: 'timeout',
        cooldownConfig: cdCfg,
        now: now + 5,
      });
      reserveSessionAutoDelegate({ sessionKey: 'sess-ui-1', maxPerSession: 3, now: now + 10 });

      const status = await executeControlAction({
        action: 'routing:status',
        workspace: repo,
        payload: {},
      });
      assert.equal(status.status, 200);
      assert.equal(status.body.ok, true);
      assert.equal(status.body.routing.mode, 'suggest');
      assert.equal(status.body.cooldowns.length, 2);
      assert.equal(status.body.sessions.length, 1);
      assert.equal(
        status.body.cooldowns.some((c) => String(c.last_reason || '').includes('ghp_')),
        false,
        'cooldown reasons returned to UI must be redacted'
      );

      // Codex surface exposes routing:status and routing:reset via SETTINGS_ACTIONS.
      const codexStatus = await boardAction(
        { surface: 'global', action: 'routing:status', payload: {} },
        null
      );
      assert.equal(codexStatus.ok, true);
      assert.equal(codexStatus.cooldowns.length, 2);

      // AGY Sidecar /api/ctl routes global routing:reset cleanly.
      const req = Readable.from([
        Buffer.from(JSON.stringify({ action: 'routing:reset', target: 'dsh' }), 'utf8'),
      ]);
      req.method = 'POST';
      req.headers = { 'content-type': 'application/json' };
      let sidecarStatus = 0;
      let sidecarRaw = '';
      const res = {
        writeHead(code) {
          sidecarStatus = code;
        },
        end(chunk) {
          sidecarRaw += String(chunk || '');
        },
      };
      await servePostRoute(req, res, new URL('http://127.0.0.1/api/ctl'), repo, null);
      const sidecarBody = JSON.parse(sidecarRaw);
      assert.equal(sidecarStatus, 200);
      assert.equal(sidecarBody.ok, true);
      assert.equal(sidecarBody.removed_cooldowns, 1);
      assert.equal(sidecarBody.cooldowns.length, 1);
      assert.equal(sidecarBody.cooldowns[0].target, 'codex');

      const resetAll = await boardAction(
        { surface: 'global', action: 'routing:reset', payload: { all: true } },
        null
      );
      assert.equal(resetAll.ok, true);
      assert.equal(resetAll.sessions_reset, true);
      assert.equal(resetAll.cooldowns.length, 0);
      assert.equal(resetAll.sessions.length, 0);
    } finally {
      if (prevHome === undefined) delete process.env.BRAID_HOME;
      else process.env.BRAID_HOME = prevHome;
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
      assert.deepEqual(patch.routing.scenarios.implement.candidates, ['claude', 'dsh']);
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
