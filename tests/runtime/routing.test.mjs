import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { AGENT_SPECS } from '../../src/agent-registry.mjs';
import { applyConfigPatch } from '../../src/config-patch.mjs';
import { ROUTING_PRESETS } from '../../src/routing-presets.mjs';
import { loadEffectiveConfig, workspaceTrajectoryDir } from '../../src/config.mjs';
import { callTool, TOOLS } from '../../src/mcp/tools.mjs';
import { runInProcess } from '../../src/mcp/in-process.mjs';
import { appTools } from '../../src/mcp/codex-app.mjs';
import { workspaceStateDir } from '../../src/job-store.mjs';
import {
  dispatchAutoSafeRoute,
  evaluateRoute,
  isGitWorkspace,
  resolveEffectiveRouting,
  resolveEffectiveRoutingDepth,
} from '../../src/routing.mjs';
import {
  readRoutingState,
  recordChannelOutcome,
  reserveSessionAutoDelegate,
} from '../../src/routing-state.mjs';
import { BRAID_BIN, FAKE_FILES } from '../helpers/paths.mjs';
import { runBraidInHome, withTempWorkspace, withTempWorkspaces } from '../helpers/sidebar.mjs';

const ALL_AGENTS = Object.fromEntries(
  Object.keys(AGENT_SPECS).map((id) => [id, { enabled: true }])
);
const ALL_DEFAULTS = {
  agy: { model: 'gemini-4-hydrogen-medium', effort: 'medium' },
  codex: { model: 'gpt-6.2-sol', effort: 'high' },
  claude: { model: 'sonnet', effort: 'high' },
  dsh: { model: 'inherit', effort: 'inherit' },
  grok: { model: 'inherit', effort: 'high' },
};

function makeConfig({ routing = {}, ...rest } = {}) {
  return {
    agents: structuredClone(ALL_AGENTS),
    ui: { showSecondaryAgents: false },
    defaults: structuredClone(ALL_DEFAULTS),
    ...rest,
    routing: {
      mode: 'suggest',
      candidates: [],
      scenarios: {},
      autoSafeScenarios: [],
      maxAutoDelegatesPerSession: 3,
      denyPaths: [],
      denyPatterns: [],
      cooldown: {
        enabled: true,
        failureThreshold: 2,
        windowMs: 900_000,
        durationMs: 300_000,
      },
      ...routing,
    },
  };
}

function binaryMap(overrides = {}) {
  return (id) => (Object.hasOwn(overrides, id) ? overrides[id] : `/fake/${id}`);
}

function evaluate(request, options = {}) {
  return evaluateRoute(request, {
    config: options.config ?? makeConfig(),
    agentSpecs: options.specs ?? AGENT_SPECS,
    resolveBinary: options.binaries ?? binaryMap(),
    isGitRepo: options.git === undefined ? () => true : options.git,
    routingState: options.routingState ?? { sessions: {}, cooldowns: {} },
    env: options.env ?? {},
    now: options.now,
  });
}

function excludedOf(result, target) {
  return result.excluded.find((item) => item.target === target);
}

function fakeEnv() {
  return {
    AGY_BIN: FAKE_FILES.agy,
    CODEX_BIN: FAKE_FILES.codex,
    CLAUDE_BIN: FAKE_FILES.claude,
    DSH_BIN: FAKE_FILES.dsh,
    GROK_BIN: FAKE_FILES.grok,
    BRAID_CALLER_HOST: '',
  };
}

async function withFakeBinaryEnv(fn) {
  const keys = ['AGY_BIN', 'CODEX_BIN', 'CLAUDE_BIN', 'DSH_BIN', 'GROK_BIN'];
  const saved = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  Object.assign(process.env, {
    AGY_BIN: FAKE_FILES.agy,
    CODEX_BIN: FAKE_FILES.codex,
    CLAUDE_BIN: FAKE_FILES.claude,
    DSH_BIN: FAKE_FILES.dsh,
    GROK_BIN: FAKE_FILES.grok,
  });
  try {
    return await fn();
  } finally {
    for (const key of keys) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  }
}

test('mode: off globally and per scenario returns keep_local with mode:off', () => {
  const globalOff = evaluate(
    { cwd: '/work/demo', prompt: 'audit this module' },
    { config: makeConfig({ routing: { mode: 'off' } }) }
  );
  assert.equal(globalOff.decision, 'keep_local');
  assert.equal(globalOff.mode, 'off');
  assert.deepEqual(globalOff.matched_rules, ['mode:off']);
  assert.equal(globalOff.recommended, null);
  assert.deepEqual(globalOff.candidates, []);

  const scenarioOff = evaluate(
    { cwd: '/work/demo', scenario: 'review', prompt: 'audit this module' },
    {
      config: makeConfig({
        routing: { mode: 'suggest', scenarios: { review: { mode: 'off' } } },
      }),
    }
  );
  assert.equal(scenarioOff.decision, 'keep_local');
  assert.equal(scenarioOff.mode, 'off');
  assert.equal(scenarioOff.scenario, 'review');
  assert.deepEqual(scenarioOff.matched_rules, ['mode:off']);

  const lockedOff = evaluate(
    { cwd: '/work/demo', scenario: 'review', prompt: 'audit this module' },
    {
      config: makeConfig({
        routing: { mode: 'off', scenarios: { review: { mode: 'suggest' } } },
      }),
    }
  );
  assert.equal(lockedOff.decision, 'keep_local');
  assert.equal(lockedOff.mode, 'off');
});

test('global + workspace config layering merges routing and unions deny boundaries', async () => {
  await withTempWorkspace(async ({ repo, home }) => {
    const globalPath = path.join(home, 'config.json');
    const globalDenied = path.join(repo, 'global-denied');
    const projectDenied = path.join(repo, 'project-denied');
    fs.writeFileSync(
      globalPath,
      JSON.stringify({
        routing: {
          mode: 'suggest',
          candidates: ['agy'],
          scenarios: {
            review: {
              mode: 'suggest',
              candidates: ['agy'],
              allow: ['agy', 'codex'],
              deny: ['grok'],
            },
          },
          denyPaths: [globalDenied],
          denyPatterns: ['global-only'],
        },
      })
    );
    fs.mkdirSync(path.join(repo, '.braid'), { recursive: true });
    const wsPath = path.join(repo, '.braid', 'config.json');
    fs.writeFileSync(
      wsPath,
      JSON.stringify({
        routing: {
          mode: 'suggest',
          candidates: ['codex', 'agy'],
          scenarios: { review: { candidates: ['codex', 'dsh'], effort: 'high' } },
          denyPaths: [projectDenied],
          denyPatterns: ['project-only', 'global-only'],
        },
      })
    );

    const loaded = loadEffectiveConfig({ workspaceRoot: repo });
    const routing = loaded.config.routing;
    assert.equal(routing.mode, 'suggest');
    assert.deepEqual(routing.candidates, ['codex', 'agy']);
    assert.deepEqual(routing.scenarios.review, {
      mode: 'suggest',
      candidates: ['codex', 'dsh'],
      allow: ['agy', 'codex'],
      deny: ['grok'],
      effort: 'high',
    });
    assert.deepEqual(routing.denyPaths, [globalDenied, projectDenied]);
    assert.deepEqual(routing.denyPatterns, ['global-only', 'project-only']);
    assert.equal(loaded.overrides['routing.mode'].scope, 'workspace');
    assert.equal(loaded.overrides['routing.candidates'].scope, 'workspace');
    assert.equal(loaded.overrides['routing.denyPaths'].scope, 'workspace');
    assert.equal(loaded.overrides['routing.scenarios.review.effort'].scope, 'workspace');

    // Invalid workspace values are ignored; global deny boundaries still accumulate.
    fs.writeFileSync(
      wsPath,
      JSON.stringify({
        routing: { mode: 'reckless', candidates: ['codex'], denyPatterns: ['project-only'] },
      })
    );
    const reloaded = loadEffectiveConfig({ workspaceRoot: repo });
    assert.equal(reloaded.config.routing.mode, 'suggest');
    assert.deepEqual(reloaded.config.routing.candidates, ['codex']);
    assert.deepEqual(reloaded.config.routing.denyPaths, [globalDenied]);
    assert.deepEqual(reloaded.config.routing.denyPatterns, ['global-only', 'project-only']);
  });
});

test('project and explicit routing fields override inherited active profile fields', async () => {
  await withTempWorkspace(async ({ repo, home }) => {
    const write = (file, routing) => fs.writeFileSync(file, JSON.stringify({ routing }));
    const daily = {
      mode: 'auto_safe',
      maxAutoDelegatesPerSession: 5,
      scenarios: { review: { autoSafe: true, candidates: ['codex'] } },
      cooldown: { durationMs: 9000, windowMs: 3000 },
      denyPaths: ['private'],
    };
    write(path.join(home, 'config.json'), { activeProfile: 'daily', profiles: { daily } });
    const trajectory = workspaceTrajectoryDir(repo);
    fs.mkdirSync(trajectory, { recursive: true });
    write(path.join(trajectory, 'config.json'), { maxAutoDelegatesPerSession: 2 });
    write(path.join(repo, 'braid.config.json'), {
      mode: 'suggest',
      scenarios: { review: { mode: 'off' } },
      cooldown: { durationMs: 4500 },
      denyPaths: ['other'],
    });
    const opts = { workspaceRoot: repo };
    const { config } = loadEffectiveConfig(opts);
    const routing = resolveEffectiveRouting(config.routing);
    assert.equal(routing.mode, 'suggest');
    assert.equal(routing.maxAutoDelegatesPerSession, 2);
    assert.equal(routing.cooldown.durationMs, 4500);
    assert.equal(routing.cooldown.windowMs, 3000);
    assert.equal(routing.scenarios.review.mode, 'off');
    assert.deepEqual(routing.scenarios.review.candidates, ['codex']);
    assert.deepEqual(routing.denyPaths, ['other', 'private']);
    assert.equal(evaluate({ cwd: repo, scenario: 'review' }, { config }).decision, 'keep_local');
    const explicitConfigPath = path.join(home, 'other.json');
    write(explicitConfigPath, {
      mode: 'off',
      profiles: { daily: { mode: 'auto_safe' } },
      maxAutoDelegatesPerSession: 1,
      scenarios: { review: { autoSafe: false } },
    });
    const explicit = loadEffectiveConfig({ ...opts, explicitConfigPath });
    const resolved = resolveEffectiveRouting(explicit.config.routing);
    assert.equal(resolved.mode, 'off');
    assert.equal(resolved.maxAutoDelegatesPerSession, 1);
    assert.equal(resolved.scenarios.review.autoSafe, false);
    assert.equal(resolved.scenarios.review.mode, 'off');
  });
});

test('routing orders normalize on read and write without dropping inherit IDs', async () => {
  await withTempWorkspace(async ({ repo, home }) => {
    const file = path.join(home, 'config.json');
    const read = () => loadEffectiveConfig({ workspaceRoot: repo, includeRoutingLayers: true });
    for (const ids of ['bad', [], ['__proto__'], ['constructor'], [' prototype ']]) {
      const ui = { profileOrder: ids, scenarioOrder: { daily: ids } };
      fs.writeFileSync(file, JSON.stringify({ ui }));
      const loaded = read();
      assert.equal(loaded.config.ui.profileOrder, undefined);
      assert.deepEqual(loaded.globalRoutingUi, {});
      for (const [k, value] of Object.entries(ui)) {
        assert.throws(() => applyConfigPatch({}, { ui: { [k]: value } }), /invalid ui/);
      }
    }
    const ui = { profileOrder: [' inherit ', 'inherit'], scenarioOrder: { inherit: ['inherit'] } };
    fs.writeFileSync(file, JSON.stringify({ ui }));
    const loaded = read();
    const patched = {};
    applyConfigPatch(patched, { ui });
    assert.deepEqual(loaded.globalRoutingUi, patched.ui);
    assert.deepEqual(loaded.config.ui.profileOrder, ['inherit']);
    assert.deepEqual(loaded.config.ui.scenarioOrder, { inherit: ['inherit'] });
  });
});

test('routing layers override autoSafe settings while deny boundaries stay unioned', async () => {
  await withTempWorkspace(async ({ repo, home }) => {
    fs.writeFileSync(
      path.join(home, 'config.json'),
      JSON.stringify({
        routing: {
          mode: 'auto_safe',
          autoSafeScenarios: ['review'],
          maxAutoDelegatesPerSession: 4,
          cooldown: { failureThreshold: 3 },
        },
      })
    );
    fs.mkdirSync(path.join(repo, '.braid'), { recursive: true });
    fs.writeFileSync(
      path.join(repo, '.braid', 'config.json'),
      JSON.stringify({
        routing: {
          autoSafeScenarios: ['audit'],
          maxAutoDelegatesPerSession: 5,
          cooldown: { durationMs: 1_000 },
        },
      })
    );
    const routing = loadEffectiveConfig({ workspaceRoot: repo }).config.routing;
    assert.equal(routing.mode, 'auto_safe');
    assert.deepEqual(routing.autoSafeScenarios, ['audit']);
    assert.equal(routing.maxAutoDelegatesPerSession, 5);
    assert.equal(routing.cooldown.enabled, true);
    assert.equal(routing.cooldown.failureThreshold, 3);
    assert.equal(routing.cooldown.windowMs, 900_000);
    assert.equal(routing.cooldown.durationMs, 1_000);
  });
});

test('config patch validates routing.mode, lists, scenarios and unknown keys', () => {
  const applied = applyConfigPatch(
    {},
    {
      routing: {
        mode: 'off',
        denyPaths: ['/a', '/a', '/b'],
        scenarios: { review: { requireIsolation: 'readonly', candidates: ['agy'] } },
      },
    }
  );
  assert.equal(applied.routing.mode, 'off');
  assert.deepEqual(applied.routing.denyPaths, ['/a', '/b']);
  assert.equal(applied.routing.scenarios.review.requireIsolation, 'readonly');
  assert.deepEqual(applied.routing.scenarios.review.candidates, ['agy']);
  const autoSafe = applyConfigPatch(
    {},
    {
      routing: {
        mode: 'auto_safe',
        autoSafeScenarios: ['review', 'review', ' audit '],
        maxAutoDelegatesPerSession: 5,
        cooldown: { enabled: false, failureThreshold: 3, windowMs: 60_000, durationMs: 5_000 },
        scenarios: { review: { autoSafe: true } },
      },
    }
  );
  assert.equal(autoSafe.routing.mode, 'auto_safe');
  assert.deepEqual(autoSafe.routing.autoSafeScenarios, ['review', 'audit']);
  assert.equal(autoSafe.routing.maxAutoDelegatesPerSession, 5);
  assert.deepEqual(autoSafe.routing.cooldown, {
    enabled: false,
    failureThreshold: 3,
    windowMs: 60_000,
    durationMs: 5_000,
  });
  assert.equal(autoSafe.routing.scenarios.review.autoSafe, true);
  assert.throws(
    () => applyConfigPatch({}, { routing: { mode: 'reckless' } }),
    /invalid routing\.mode/u
  );
  assert.throws(
    () => applyConfigPatch({}, { routing: { maxAutoDelegatesPerSession: 21 } }),
    /invalid routing\.maxAutoDelegatesPerSession/u
  );
  assert.throws(
    () => applyConfigPatch({}, { routing: { cooldown: { failureThreshold: 11 } } }),
    /invalid routing\.cooldown\.failureThreshold/u
  );
  assert.throws(
    () => applyConfigPatch({}, { routing: { cooldown: { durationMs: 0 } } }),
    /invalid routing\.cooldown\.durationMs/u
  );
  assert.throws(
    () => applyConfigPatch({}, { routing: { denyPatterns: 'x' } }),
    /invalid routing\.denyPatterns/u
  );
  const scenarioAutoSafe = applyConfigPatch(
    {},
    { routing: { scenarios: { review: { mode: 'auto_safe' } } } }
  );
  assert.equal(scenarioAutoSafe.routing.scenarios.review.mode, 'auto_safe');
  assert.throws(
    () => applyConfigPatch({}, { routing: { mystery: 1 } }),
    /invalid routing key "mystery"/u
  );
});

test('all templates select both candidates in order without granting auto-safe', () => {
  for (const [id, profile] of Object.entries(ROUTING_PRESETS)) {
    const config = applyConfigPatch(makeConfig(), {
      routing: { mode: 'auto_safe', activeProfile: id, profiles: { [id]: profile } },
    });
    for (const [scenario, rule] of Object.entries(profile.scenarios)) {
      const [primary, backup] = rule.candidates;
      const result = evaluate({ scenario }, { config });
      assert.equal(result.decision, 'suggest');
      assert.deepEqual(
        result.candidates.map((item) => item.target),
        rule.candidates
      );
      const fallback = evaluate({ scenario, callerHost: primary }, { config });
      assert.equal(fallback.recommended.target, backup);
      assert.deepEqual(fallback.fallback.skipped, [
        { target: primary, reasons: ['caller_host_self'] },
      ]);
      const denied = evaluate(
        { scenario, callerHost: primary },
        { config, binaries: binaryMap({ [backup]: null }) }
      );
      assert.equal(denied.decision, 'keep_local');
      assert.equal(denied.fallback, undefined);
      if (rule.requireIsolation === 'worktree') {
        assert.equal(evaluate({ scenario }, { config, git: false }).decision, 'keep_local');
      }
    }
  }
});

test('scenario model selection matches effort-qualified AGY cooldowns and dispatch', async () => {
  await withTempWorkspace(async ({ repo, home }) => {
    const review = {
      candidates: ['agy', 'codex'],
      effort: 'low',
      useAskModel: true,
      autoSafe: true,
      requireIsolation: 'readonly',
    };
    assert.throws(
      () => applyConfigPatch({}, { routing: { scenarios: { review: { useAskModel: 'yes' } } } }),
      /useAskModel/u
    );
    fs.writeFileSync(
      path.join(home, 'config.json'),
      JSON.stringify({
        defaults: { agy: { model: 'gemini-4-neon', askModel: 'gemini-4-hydrogen' } },
        routing: { mode: 'auto_safe', scenarios: { review } },
      })
    );
    const { config } = loadEffectiveConfig({ workspaceRoot: repo });
    const request = { cwd: repo, scenario: 'review', prompt: 'check code', sessionId: 'review' };
    const first = evaluate(request, { config });
    assert.equal(first.recommended.model, 'gemini-4-hydrogen');
    assert.ok(first.recommended.reasons.includes('scenario_ask_model'));
    const now = Date.now();
    recordChannelOutcome({
      target: 'agy',
      model: 'gemini-4-hydrogen-low',
      status: 'timeout',
      cooldownConfig: { failureThreshold: 1 },
      now,
    });
    const deps = { config, resolveBinary: binaryMap(), now, env: {} };
    const cooled = evaluateRoute(request, deps);
    assert.equal(cooled.recommended.target, 'codex');
    assert.equal(cooled.fallback.skipped[0].reasons[0], 'channel_in_cooldown');
    config.defaults.agy.askModel = 'gemini-4-hydrogen-low';
    assert.equal(evaluateRoute({ ...request, effort: 'high' }, deps).recommended.target, 'agy');
    const calls = [];
    const result = await dispatchAutoSafeRoute(request, {
      ...deps,
      dispatchSend: (opts) => {
        calls.push(opts);
        return { id: 'fake', readonly: opts.readonly };
      },
    });
    assert.equal(result.dispatched, true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].to, 'codex');
    assert.equal(calls[0].model, config.defaults.codex.askModel);
    assert.equal(calls[0].effort, 'low');
    assert.equal(calls[0].readonly, true);
  });
});

test('dynamic candidate filters record exact reasons and explicit secondary opt-in', () => {
  const config = makeConfig({
    agents: { ...structuredClone(ALL_AGENTS), codex: { enabled: false } },
  });
  const res = evaluate(
    { cwd: '/work/demo', prompt: 'audit', callerHost: 'codex-mcp-client' },
    { config, binaries: binaryMap({ dsh: null }) }
  );
  assert.equal(res.decision, 'suggest');
  assert.equal(res.caller_host, 'codex');
  assert.equal(res.recommended.target, 'agy');
  assert.equal(res.recommended.model, 'gemini-4-hydrogen-medium');
  assert.equal(res.recommended.effort, 'medium');
  assert.deepEqual(res.recommended.isolation_options, ['readonly', 'worktree']);
  assert.deepEqual(excludedOf(res, 'codex').reasons, ['agent_disabled', 'caller_host_self']);
  assert.deepEqual(excludedOf(res, 'claude').reasons, ['secondary_agent_hidden']);
  assert.deepEqual(excludedOf(res, 'grok').reasons, ['secondary_agent_hidden']);
  assert.deepEqual(excludedOf(res, 'dsh').reasons, ['binary_unavailable']);

  const namedCandidate = evaluate(
    { cwd: '/work/demo' },
    { config: makeConfig({ routing: { candidates: ['claude'] } }) }
  );
  assert.equal(namedCandidate.decision, 'suggest');
  assert.equal(namedCandidate.recommended.target, 'claude');

  const namedAllow = evaluate(
    { cwd: '/work/demo' },
    {
      config: makeConfig({
        routing: { scenarios: { default: { allow: ['claude'] } } },
      }),
    }
  );
  assert.equal(namedAllow.decision, 'suggest');
  assert.equal(namedAllow.recommended.target, 'claude');
  for (const item of namedAllow.excluded) {
    assert.ok(item.reasons.includes('scenario_not_allowed'), item.target);
  }

  const visible = evaluate(
    { cwd: '/work/demo' },
    { config: makeConfig({ ui: { showSecondaryAgents: true } }) }
  );
  assert.ok(visible.candidates.some((item) => item.target === 'claude'));
  assert.ok(visible.candidates.some((item) => item.target === 'grok'));

  const scenarioFiltered = evaluate(
    { cwd: '/work/demo' },
    {
      config: makeConfig({
        routing: {
          scenarios: {
            default: {
              candidates: ['agy', 'codex', 'dsh', 'ghost'],
              allow: ['agy', 'codex'],
              deny: ['codex'],
            },
          },
        },
      }),
    }
  );
  assert.equal(scenarioFiltered.recommended.target, 'agy');
  assert.deepEqual(excludedOf(scenarioFiltered, 'codex').reasons, ['scenario_denied']);
  assert.deepEqual(excludedOf(scenarioFiltered, 'dsh').reasons, ['scenario_not_allowed']);
  assert.deepEqual(excludedOf(scenarioFiltered, 'ghost').reasons, [
    'scenario_not_allowed',
    'unknown_target',
  ]);
});

test('isolation hard checks never downgrade to unisolated work', () => {
  const noReadonlySpecs = Object.fromEntries(
    Object.entries(AGENT_SPECS).map(([id, spec]) => [
      id,
      { ...spec, capabilities: { ...spec.capabilities, readonly: false } },
    ])
  );
  const missing = evaluate(
    { cwd: '/work/demo', requireReadonly: true },
    {
      config: makeConfig({ routing: { candidates: ['agy'] } }),
      specs: noReadonlySpecs,
    }
  );
  assert.equal(missing.decision, 'keep_local');
  assert.equal(missing.required_isolation, 'readonly');
  assert.equal(missing.recommended, null);
  assert.deepEqual(missing.candidates, []);
  assert.deepEqual(excludedOf(missing, 'agy').reasons, ['missing_readonly_capability']);

  const missingFieldSpecs = Object.fromEntries(
    Object.entries(AGENT_SPECS).map(([id, spec]) => {
      const capabilities = { ...spec.capabilities };
      delete capabilities.readonly;
      return [id, { ...spec, capabilities }];
    })
  );
  const absentField = evaluate(
    { cwd: '/work/demo', requireReadonly: true },
    {
      config: makeConfig({ routing: { candidates: ['agy'] } }),
      specs: missingFieldSpecs,
    }
  );
  assert.deepEqual(excludedOf(absentField, 'agy').reasons, ['missing_readonly_capability']);

  const noGit = evaluate(
    { cwd: '/work/nongit', requireWorktree: true },
    {
      config: makeConfig({ routing: { candidates: ['agy', 'codex'] } }),
      git: false,
    }
  );
  assert.equal(noGit.decision, 'keep_local');
  assert.equal(noGit.required_isolation, 'worktree');
  assert.deepEqual(
    noGit.excluded.map((item) => item.reasons),
    [['worktree_requires_git_repo'], ['worktree_requires_git_repo']]
  );

  const both = evaluate(
    { cwd: '/work/nongit', requireReadonly: true, requireWorktree: true },
    {
      config: makeConfig({ routing: { candidates: ['agy'] } }),
      git: false,
    }
  );
  assert.equal(both.required_isolation, 'readonly+worktree');
  assert.equal(both.decision, 'keep_local');
  assert.deepEqual(excludedOf(both, 'agy').reasons, ['worktree_requires_git_repo']);

  const anyUnavailable = evaluate(
    { cwd: '/work/nongit', isolation: 'any' },
    {
      config: makeConfig({ routing: { candidates: ['agy'] } }),
      specs: noReadonlySpecs,
      git: false,
    }
  );
  assert.equal(anyUnavailable.required_isolation, 'any');
  assert.equal(anyUnavailable.decision, 'keep_local');
  assert.deepEqual(excludedOf(anyUnavailable, 'agy').reasons, ['isolation_unavailable']);

  const anyViaReadonly = evaluate(
    { cwd: '/work/nongit', isolation: 'any' },
    {
      config: makeConfig({ routing: { candidates: ['agy'] } }),
      git: false,
    }
  );
  assert.equal(anyViaReadonly.decision, 'suggest');
  assert.equal(anyViaReadonly.recommended.target, 'agy');
  assert.deepEqual(anyViaReadonly.recommended.isolation_options, ['readonly']);

  const scenarioWorktree = evaluate(
    { cwd: '/work/nongit', requireReadonly: true },
    {
      config: makeConfig({
        routing: { scenarios: { default: { requireIsolation: 'worktree' } } },
      }),
      git: false,
    }
  );
  assert.equal(scenarioWorktree.required_isolation, 'readonly+worktree');
  assert.equal(scenarioWorktree.decision, 'keep_local');
});

test('effort validation filters unsupported targets from request or scenario', () => {
  const unsupported = evaluate(
    { cwd: '/work/demo', effort: 'max' },
    { config: makeConfig({ routing: { candidates: ['agy'] } }) }
  );
  assert.equal(unsupported.decision, 'keep_local');
  assert.deepEqual(excludedOf(unsupported, 'agy').reasons, ['unsupported_effort']);

  const supported = evaluate(
    { cwd: '/work/demo', effort: 'max' },
    { config: makeConfig({ routing: { candidates: ['claude', 'dsh'] } }) }
  );
  assert.equal(supported.decision, 'suggest');
  assert.equal(supported.recommended.target, 'claude');
  assert.equal(supported.recommended.effort, 'max');

  const grokMax = evaluate(
    { cwd: '/work/demo' },
    {
      config: makeConfig({
        routing: {
          candidates: ['grok'],
          scenarios: { default: { effort: 'max' } },
        },
      }),
    }
  );
  assert.equal(grokMax.recommended.target, 'grok');
  assert.equal(grokMax.recommended.effort, 'max');

  const scenarioUnsupported = evaluate(
    { cwd: '/work/demo' },
    {
      config: makeConfig({
        routing: {
          candidates: ['codex'],
          scenarios: { default: { effort: 'max' } },
        },
      }),
    }
  );
  assert.equal(scenarioUnsupported.decision, 'keep_local');
  assert.deepEqual(excludedOf(scenarioUnsupported, 'codex').reasons, ['unsupported_effort']);
});

test('all candidates excluded returns keep_local without unisolated downgrade', () => {
  const noBinary = evaluate(
    { cwd: '/work/demo', requireReadonly: true },
    { config: makeConfig(), binaries: () => null }
  );
  assert.equal(noBinary.decision, 'keep_local');
  assert.equal(noBinary.recommended, null);
  assert.deepEqual(noBinary.candidates, []);
  assert.ok(noBinary.excluded.length >= 5);

  const worktreeScenario = evaluate(
    { cwd: '/work/nongit', prompt: 'implement feature' },
    {
      config: makeConfig({
        routing: { scenarios: { default: { requireIsolation: 'worktree' } } },
      }),
      git: false,
    }
  );
  assert.equal(worktreeScenario.decision, 'keep_local');
  assert.equal(worktreeScenario.recommended, null);
  assert.ok(
    worktreeScenario.excluded.every((item) => item.reasons.includes('worktree_requires_git_repo'))
  );
});

test('denyPaths and denyPatterns block with exact rules and never echo prompt secrets', () => {
  const root = process.platform === 'win32' ? 'C:\\work\\denied' : '/work/denied';
  const posixRoot = root.replaceAll('\\', '/');
  const secret = 'ghp_' + 'a'.repeat(24);
  const aws = 'AKIA' + 'B'.repeat(16);
  const config = makeConfig({
    routing: {
      denyPaths: [posixRoot],
      denyPatterns: ['deploy-prod'],
      candidates: ['agy'],
    },
  });

  const cwdPath = process.platform === 'win32' ? 'C:\\work\\denied\\repo' : '/work/denied/repo';
  const byCwd = evaluate({ cwd: cwdPath, prompt: 'review' }, { config });
  assert.equal(byCwd.decision, 'keep_local');
  assert.ok(byCwd.matched_rules.includes(`deny_path:${posixRoot}`));

  const sibling =
    process.platform === 'win32' ? 'C:\\work\\denied-other\\repo' : '/work/denied-other/repo';
  const notDenied = evaluate({ cwd: sibling, prompt: 'review' }, { config });
  assert.equal(notDenied.decision, 'suggest');
  assert.equal(notDenied.recommended.target, 'agy');

  const byFile = evaluate(
    { cwd: '/work/other', files: [`${posixRoot}/sub/secret.js`], prompt: 'review' },
    { config }
  );
  assert.equal(byFile.decision, 'keep_local');
  assert.ok(byFile.matched_rules.includes(`deny_path:${posixRoot}`));

  const byPattern = evaluate(
    { cwd: '/work/other', prompt: 'Please DEPLOY-PROD tonight' },
    { config }
  );
  assert.equal(byPattern.decision, 'keep_local');
  assert.ok(byPattern.matched_rules.includes('deny_pattern:deploy-prod'));
  assert.equal(byPattern.redaction.has_secrets, false);

  const secretPrompt = `audit ${secret} and ${aws}`;
  const redacted = evaluate(
    { cwd: '/work/other', prompt: secretPrompt },
    { config: makeConfig({ routing: { candidates: ['agy'] } }) }
  );
  assert.equal(redacted.redaction.has_secrets, true);
  assert.equal(redacted.redaction.detected_count, 2);
  assert.deepEqual([...redacted.redaction.types].sort(), ['aws_access_key', 'github_token']);
  const serialized = JSON.stringify(redacted);
  assert.equal(serialized.includes(secret), false);
  assert.equal(serialized.includes(aws), false);
  assert.equal(redacted.summary.includes(secret), false);
  assert.match(redacted.summary, /redacted/u);

  const secretDenied = evaluate(
    { cwd: '/work/other', prompt: `deploy-prod with ${secret}` },
    { config: makeConfig({ routing: { denyPatterns: ['deploy-prod'] } }) }
  );
  assert.equal(secretDenied.decision, 'keep_local');
  assert.equal(JSON.stringify(secretDenied).includes(secret), false);
});

test('isGitWorkspace detects git repos without spawning git', async () => {
  await withTempWorkspace(async ({ repo, home }) => {
    const nested = path.join(repo, 'nested', 'dir');
    fs.mkdirSync(nested, { recursive: true });
    assert.equal(isGitWorkspace(repo), true);
    assert.equal(isGitWorkspace(nested), true);
    assert.equal(isGitWorkspace(home), false);
    assert.equal(isGitWorkspace(path.join(repo, 'no-such-dir')), false);
  });
});

test('CLI braid route --json evaluates layered routing offline', async () => {
  await withTempWorkspace(async ({ repo, home }) => {
    fs.writeFileSync(
      path.join(home, 'config.json'),
      JSON.stringify({
        routing: {
          scenarios: { review: { allow: ['agy', 'codex'] } },
          denyPatterns: ['forbidden'],
        },
      })
    );
    fs.mkdirSync(path.join(repo, '.braid'), { recursive: true });
    fs.writeFileSync(
      path.join(repo, '.braid', 'config.json'),
      JSON.stringify({
        routing: {
          scenarios: { review: { requireIsolation: 'readonly' } },
          denyPatterns: ['local-block'],
        },
      })
    );
    const env = fakeEnv();
    const ok = runBraidInHome(
      ['route', '--scenario', 'review', '--json', '--prompt', 'review auth module'],
      { cwd: repo, home, env }
    );
    assert.equal(ok.code, 0, ok.stderr);
    const parsed = JSON.parse(ok.stdout);
    assert.equal(parsed.decision, 'suggest');
    assert.equal(parsed.scenario, 'review');
    assert.equal(parsed.mode, 'suggest');
    assert.equal(parsed.required_isolation, 'readonly');
    assert.equal(parsed.recommended.target, 'agy');
    assert.equal(parsed.recommended.model, 'gemini-4-hydrogen-medium');
    assert.equal(parsed.recommended.effort, 'medium');
    assert.deepEqual(parsed.recommended.isolation_options, ['readonly', 'worktree']);

    const blocked = runBraidInHome(
      ['route', '--scenario', 'review', '--json', '--prompt', 'run local-block now'],
      { cwd: repo, home, env }
    );
    assert.equal(blocked.code, 0, blocked.stderr);
    const blockedParsed = JSON.parse(blocked.stdout);
    assert.equal(blockedParsed.decision, 'keep_local');
    assert.ok(blockedParsed.matched_rules.includes('deny_pattern:local-block'));

    const globalBlocked = runBraidInHome(['route', '--json', '--prompt', 'please FORBIDDEN'], {
      cwd: repo,
      home,
      env,
    });
    assert.equal(globalBlocked.code, 0, globalBlocked.stderr);
    assert.ok(JSON.parse(globalBlocked.stdout).matched_rules.includes('deny_pattern:forbidden'));

    const secret = 'ghp_' + 'b'.repeat(24);
    const secretRun = runBraidInHome(['route', '--json', '--prompt', `token ${secret}`], {
      cwd: repo,
      home,
      env,
    });
    assert.equal(secretRun.code, 0, secretRun.stderr);
    const secretParsed = JSON.parse(secretRun.stdout);
    assert.equal(secretParsed.redaction.has_secrets, true);
    assert.equal(secretRun.stdout.includes(secret), false);

    const nonGit = fs.mkdtempSync(path.join(os.tmpdir(), 'braid-route-nongit-'));
    try {
      const wtRun = runBraidInHome(['route', '--worktree', '--json', '--prompt', 'edit file'], {
        cwd: nonGit,
        home,
        env,
      });
      assert.equal(wtRun.code, 0, wtRun.stderr);
      const wtParsed = JSON.parse(wtRun.stdout);
      assert.equal(wtParsed.decision, 'keep_local');
      assert.equal(wtParsed.required_isolation, 'worktree');
      assert.ok(
        wtParsed.excluded.some((item) => item.reasons.includes('worktree_requires_git_repo'))
      );
    } finally {
      fs.rmSync(nonGit, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });
});

test('MCP braid_route runs in-process with caller_host self-exclusion', async () => {
  await withTempWorkspace(async ({ repo, home }) => {
    fs.writeFileSync(
      path.join(home, 'config.json'),
      JSON.stringify({
        routing: { scenarios: { review: { candidates: ['codex'], allow: ['codex'] } } },
      })
    );
    await withFakeBinaryEnv(async () => {
      const direct = await runInProcess(
        BRAID_BIN,
        'braid_route',
        { scenario: 'review', prompt: 'review it' },
        repo,
        null
      );
      assert.ok(direct);
      assert.equal(direct.exitCode, 0);
      assert.equal(JSON.parse(direct.stdout).recommended.target, 'codex');

      const toolRes = await callTool(BRAID_BIN, 'braid_route', {
        cwd: repo,
        scenario: 'review',
        prompt: 'review it',
      });
      assert.equal(toolRes.isError, false, toolRes.content[0].text);
      const payload = JSON.parse(toolRes.content[0].text);
      assert.equal(payload.decision, 'suggest');
      assert.equal(payload.recommended.target, 'codex');

      const selfRes = await callTool(BRAID_BIN, 'braid_route', {
        cwd: repo,
        scenario: 'review',
        prompt: 'review it',
        caller_host: 'codex',
      });
      assert.equal(selfRes.isError, false, selfRes.content[0].text);
      const selfPayload = JSON.parse(selfRes.content[0].text);
      assert.equal(selfPayload.decision, 'keep_local');
      assert.ok(
        selfPayload.excluded.some(
          (item) => item.target === 'codex' && item.reasons.includes('caller_host_self')
        )
      );
    });
  });
});

test('cached binary lookup respects env overrides and UNC denyPaths preserve leading //', () => {
  const prevCodex = process.env.CODEX_BIN;
  const prevPath = process.env.PATH;
  const prevHome = process.env.BRAID_HOME;
  try {
    delete process.env.CODEX_BIN;
    process.env.PATH = '';
    process.env.BRAID_HOME = path.join(os.tmpdir(), `braid-no-pin-${process.pid}`);
    const before = evaluateRoute(
      { cwd: '/work/demo' },
      { config: makeConfig({ routing: { candidates: ['codex'] } }), isGitRepo: true }
    );
    assert.equal(before.decision, 'keep_local');
    assert.deepEqual(excludedOf(before, 'codex').reasons, ['binary_unavailable']);

    process.env.CODEX_BIN = FAKE_FILES.codex;
    const after = evaluateRoute(
      { cwd: '/work/demo' },
      { config: makeConfig({ routing: { candidates: ['codex'] } }), isGitRepo: true }
    );
    assert.equal(after.decision, 'suggest');
    assert.equal(after.recommended.target, 'codex');
    process.env.CODEX_BIN = path.join(process.env.BRAID_HOME, 'missing-codex');
    const missing = evaluateRoute(
      { sessionId: 'missing-binary' },
      { config: makeConfig({ routing: { candidates: ['codex'] } }) }
    );
    assert.equal(missing.decision, 'keep_local');
    assert.deepEqual(missing.excluded[0].reasons, ['binary_unavailable']);
  } finally {
    if (prevCodex === undefined) delete process.env.CODEX_BIN;
    else process.env.CODEX_BIN = prevCodex;
    if (prevPath === undefined) delete process.env.PATH;
    else process.env.PATH = prevPath;
    if (prevHome === undefined) delete process.env.BRAID_HOME;
    else process.env.BRAID_HOME = prevHome;
  }

  const uncDenied = evaluate(
    { cwd: '\\\\Server\\Share\\Repo\\Sub' },
    { config: makeConfig({ routing: { denyPaths: ['\\\\server\\share\\repo'] } }) }
  );
  assert.equal(uncDenied.decision, 'keep_local');
  assert.deepEqual(uncDenied.matched_rules, ['deny_path:\\\\server\\share\\repo']);

  const nonUncAllowed = evaluate(
    { cwd: '/server/share/repo/sub' },
    { config: makeConfig({ routing: { denyPaths: ['\\\\server\\share\\repo'] } }) }
  );
  assert.equal(nonUncAllowed.decision, 'suggest');
});

test('Wave 4 auto_safe stays explicit opt-in and whitelist-gated', () => {
  assert.equal(makeConfig().routing.mode, 'suggest');
  assert.equal(evaluate({ cwd: '/work/demo', prompt: 'audit' }).decision, 'suggest');

  const config = makeConfig({
    routing: { mode: 'auto_safe', candidates: ['agy'], autoSafeScenarios: ['review'] },
  });
  const notWhitelisted = evaluate(
    { cwd: '/work/demo', scenario: 'default', prompt: 'audit' },
    { config }
  );
  assert.equal(notWhitelisted.decision, 'suggest');
  assert.ok(notWhitelisted.matched_rules.includes('auto_safe_not_whitelisted'));
  assert.equal(notWhitelisted.auto_safe_isolation, undefined);

  const whitelisted = evaluate(
    { cwd: '/work/demo', scenario: 'review', prompt: 'audit' },
    { config }
  );
  assert.equal(whitelisted.decision, 'auto_safe');
  assert.equal(whitelisted.auto_safe_isolation, 'readonly');
  assert.deepEqual(whitelisted.session_budget, { used: 0, limit: 3, remaining: 3 });

  const scenarioOptIn = evaluate(
    { cwd: '/work/demo', scenario: 'audit', prompt: 'audit' },
    {
      config: makeConfig({
        routing: {
          mode: 'auto_safe',
          candidates: ['agy'],
          scenarios: { audit: { autoSafe: true } },
        },
      }),
    }
  );
  assert.equal(scenarioOptIn.decision, 'auto_safe');
});

test('Wave 4 auto_safe requires strong isolation and blocks secret prompts', () => {
  const noReadonlySpecs = Object.fromEntries(
    Object.entries(AGENT_SPECS).map(([id, spec]) => [
      id,
      { ...spec, capabilities: { ...spec.capabilities, readonly: false } },
    ])
  );
  const worktreeConfig = makeConfig({
    routing: { mode: 'auto_safe', candidates: ['agy'], autoSafeScenarios: ['review'] },
  });
  const worktree = evaluate(
    { cwd: '/work/demo', scenario: 'review', prompt: 'implement', worktree: 'auto' },
    { config: worktreeConfig, specs: noReadonlySpecs }
  );
  assert.equal(worktree.decision, 'auto_safe');
  assert.equal(worktree.auto_safe_isolation, 'worktree');

  const noIsolation = evaluate(
    { cwd: '/work/nongit', scenario: 'review', prompt: 'implement' },
    { config: worktreeConfig, specs: noReadonlySpecs, git: false }
  );
  assert.notEqual(noIsolation.decision, 'auto_safe');
  assert.ok(noIsolation.matched_rules.includes('auto_safe_requires_isolation'));

  const secret = 'ghp_' + 'c'.repeat(24);
  const secretResult = evaluate(
    { cwd: '/work/demo', scenario: 'review', prompt: `audit ${secret}` },
    { config: worktreeConfig }
  );
  assert.notEqual(secretResult.decision, 'auto_safe');
  assert.ok(secretResult.matched_rules.includes('secrets_detected_block_auto_safe'));
  assert.equal(JSON.stringify(secretResult).includes(secret), false);
});

test('Wave 4 routing depth cannot be forged and worker children receive depth + 1', async () => {
  assert.equal(resolveEffectiveRoutingDepth(0, {}), 0);
  assert.equal(resolveEffectiveRoutingDepth(0, { BRAID_ROUTING_DEPTH: '3' }), 3);
  assert.equal(resolveEffectiveRoutingDepth(2, { BRAID_ROUTING_DEPTH: '1' }), 2);

  const config = makeConfig({
    routing: { mode: 'auto_safe', candidates: ['agy'], autoSafeScenarios: ['review'] },
  });
  const locked = evaluate(
    { cwd: '/work/demo', scenario: 'review', prompt: 'audit', depth: 0 },
    { config, env: { BRAID_ROUTING_DEPTH: '1' } }
  );
  assert.equal(locked.decision, 'keep_local');
  assert.deepEqual(locked.matched_rules, ['nested_depth_locked']);
  assert.equal(locked.routing_depth, 1);

  await withTempWorkspace(async ({ repo, home }) => {
    const marker = path.join(home, 'routing-depth.txt');
    const fake = path.join(home, 'fake-codex-depth.mjs');
    fs.writeFileSync(
      fake,
      [
        "import fs from 'node:fs';",
        "if (process.argv.includes('--version')) {",
        "  process.stdout.write('codex-cli fake\\n');",
        '  process.exit(0);',
        '}',
        'fs.writeFileSync(',
        '  process.env.FAKE_DEPTH_FILE,',
        "  String(process.env.BRAID_ROUTING_DEPTH ?? 'missing')",
        ');',
        'process.stdout.write(',
        "  JSON.stringify({ type: 'thread.started', thread_id: 'depth-thread' }) + '\\n'",
        ');',
        "fs.readFileSync(0, 'utf8');",
        'process.stdout.write(',
        '  JSON.stringify({',
        "    type: 'item.completed',",
        "    item: { type: 'agent_message', text: 'Status: DONE' },",
        "  }) + '\\n'",
        ');',
        'process.stdout.write(',
        '  JSON.stringify({',
        "    type: 'turn.completed',",
        '    usage: { input_tokens: 1, output_tokens: 1 },',
        "  }) + '\\n'",
        ');',
      ].join('\n')
    );
    const send = runBraidInHome(['send', '--to', 'codex', '--prompt', 'depth probe', '--json'], {
      cwd: repo,
      home,
      env: {
        CODEX_BIN: fake,
        FAKE_DEPTH_FILE: marker,
        BRAID_ROUTING_DEPTH: '1',
      },
    });
    assert.equal(send.code, 0, send.stderr);
    const body = JSON.parse(send.stdout);
    const waited = runBraidInHome(['wait', body.job_id, '--timeout', '20s'], { cwd: repo, home });
    assert.equal(waited.code, 0, waited.stderr);
    assert.equal(fs.readFileSync(marker, 'utf8').trim(), '2');
    const state = JSON.parse(
      fs.readFileSync(path.join(workspaceStateDir(repo), 'state.json'), 'utf8')
    );
    assert.equal(state.jobs.find((job) => job.id === body.job_id).routing_depth, 2);
  });
});

test('Wave 4 session budget is atomic and worktree failure rolls it back', async () => {
  await withTempWorkspace(async ({ repo }) => {
    const sessionA = reserveSessionAutoDelegate({
      sessionKey: 'atomic-a',
      maxPerSession: 2,
    });
    assert.equal(sessionA.ok, true);
    assert.equal(reserveSessionAutoDelegate({ sessionKey: 'atomic-a', maxPerSession: 2 }).ok, true);
    const exhausted = reserveSessionAutoDelegate({
      sessionKey: 'atomic-a',
      maxPerSession: 2,
    });
    assert.equal(exhausted.ok, false);
    assert.equal(exhausted.reason, 'session_budget_exhausted');

    const config = makeConfig({
      routing: {
        mode: 'auto_safe',
        candidates: ['agy'],
        autoSafeScenarios: ['review'],
        maxAutoDelegatesPerSession: 1,
      },
    });
    const deps = {
      config,
      agentSpecs: AGENT_SPECS,
      resolveBinary: binaryMap(),
      isGitRepo: true,
    };
    let calls = 0;
    const first = await dispatchAutoSafeRoute(
      { cwd: repo, scenario: 'review', prompt: 'audit', sessionId: 'budget-session' },
      {
        ...deps,
        dispatchSend: () => {
          calls += 1;
          return { record: { id: 'auto-1', target: 'agy', readonly: true } };
        },
      }
    );
    assert.equal(first.dispatched, true);
    assert.equal(first.job.id, 'auto-1');
    const second = await dispatchAutoSafeRoute(
      { cwd: repo, scenario: 'review', prompt: 'audit', sessionId: 'budget-session' },
      {
        ...deps,
        dispatchSend: () => {
          calls += 1;
          return { record: { id: 'auto-2', target: 'agy', readonly: true } };
        },
      }
    );
    assert.equal(second.dispatched, false);
    assert.equal(second.reason, 'session_budget_exhausted');
    assert.equal(calls, 1);

    const failed = await dispatchAutoSafeRoute(
      {
        cwd: repo,
        scenario: 'review',
        prompt: 'implement',
        sessionId: 'worktree-session',
        worktree: 'auto',
      },
      {
        ...deps,
        dispatchSend: (options) => {
          assert.equal(options.worktree, true);
          assert.equal(options.readonly, undefined);
          return { record: { id: 'missing-isolation', target: 'agy' } };
        },
      }
    );
    assert.equal(failed.dispatched, false);
    assert.equal(failed.reason, 'isolation_failed');
    assert.match(failed.error, /worktree isolation/u);
    assert.equal(readRoutingState({ now: Date.now() }).sessions['worktree-session'], undefined);

    const retry = await dispatchAutoSafeRoute(
      {
        cwd: repo,
        scenario: 'review',
        prompt: 'implement',
        sessionId: 'worktree-session',
        worktree: 'auto',
      },
      {
        ...deps,
        dispatchSend: () => ({
          record: { id: 'auto-wt', target: 'agy', readonly: false, worktree_path: '/tmp/wt' },
        }),
      }
    );
    assert.equal(retry.dispatched, true);
  });
});

test('Wave 4 short cooldowns survive job retention trimming and decay/reset', async () => {
  await withTempWorkspace(async ({ repo, home }) => {
    const t = 1_700_000_000_000;
    const cooldown = {
      enabled: true,
      failureThreshold: 2,
      windowMs: 60_000,
      durationMs: 5_000,
    };
    recordChannelOutcome({
      target: 'agy',
      model: 'model-a',
      status: 'error',
      reason: 'rate_limit',
      cooldownConfig: cooldown,
      now: t,
    });
    recordChannelOutcome({
      target: 'agy',
      model: 'model-a',
      status: 'error',
      reason: 'rate_limit',
      cooldownConfig: cooldown,
      now: t + 1_000,
    });
    const active = readRoutingState({ now: t + 2_000 });
    assert.equal(active.cooldowns['agy::model-a'].cooled_until, t + 6_000);

    const config = makeConfig({
      maxRetainedJobs: 1,
      defaults: {
        ...ALL_DEFAULTS,
        agy: { model: 'model-a', effort: 'medium' },
      },
      routing: { candidates: ['agy', 'codex'], cooldown },
    });
    const cooled = evaluateRoute(
      { cwd: repo, prompt: 'audit' },
      {
        config,
        agentSpecs: AGENT_SPECS,
        resolveBinary: binaryMap(),
        isGitRepo: true,
        routingState: active,
        now: t + 2_000,
      }
    );
    assert.equal(cooled.recommended.target, 'codex');
    assert.ok(excludedOf(cooled, 'agy').reasons.includes('channel_in_cooldown'));
    assert.equal(excludedOf(cooled, 'agy').cooled_until, t + 6_000);

    const decayed = evaluateRoute(
      { cwd: repo, prompt: 'audit' },
      {
        config,
        agentSpecs: AGENT_SPECS,
        resolveBinary: binaryMap(),
        isGitRepo: true,
        routingState: readRoutingState({ now: t + 7_000 }),
        now: t + 7_000,
      }
    );
    assert.equal(decayed.recommended.target, 'agy');
    assert.equal(excludedOf(decayed, 'agy'), undefined);

    recordChannelOutcome({
      target: 'agy',
      model: 'model-a',
      status: 'done',
      cooldownConfig: cooldown,
      now: t + 8_000,
    });
    assert.equal(readRoutingState({ now: t + 8_000 }).cooldowns['agy::model-a'], undefined);

    const cliNow = Date.now();
    const cliCooldown = { ...cooldown, durationMs: 300_000 };
    recordChannelOutcome({
      target: 'agy',
      model: 'model-a',
      status: 'error',
      reason: 'rate_limit',
      cooldownConfig: cliCooldown,
      now: cliNow,
    });
    recordChannelOutcome({
      target: 'agy',
      model: 'model-a',
      status: 'error',
      reason: 'rate_limit',
      cooldownConfig: cliCooldown,
      now: cliNow + 10,
    });
    reserveSessionAutoDelegate({ sessionKey: 'cli-session', maxPerSession: 3, now: cliNow + 20 });

    const cooldownRun = runBraidInHome(['route', 'cooldown', '--json'], { cwd: repo, home });
    assert.equal(cooldownRun.code, 0, cooldownRun.stderr);
    const cooldownReport = JSON.parse(cooldownRun.stdout);
    assert.equal(cooldownReport.cooldowns.length, 1);
    assert.equal(cooldownReport.cooldowns[0].target, 'agy');
    assert.equal(cooldownReport.sessions[0].session_key, 'cli-session');

    const resetRun = runBraidInHome(
      ['route', 'reset', '--target', 'agy', '--model', 'model-a', '--json'],
      { cwd: repo, home }
    );
    assert.equal(resetRun.code, 0, resetRun.stderr);
    assert.equal(JSON.parse(resetRun.stdout).removed_cooldowns, 1);
    assert.equal(readRoutingState({ now: Date.now() }).cooldowns['agy::model-a'], undefined);

    const resetAll = runBraidInHome(['route', 'reset', '--all', '--json'], { cwd: repo, home });
    assert.equal(resetAll.code, 0, resetAll.stderr);
    assert.equal(JSON.parse(resetAll.stdout).sessions_reset, true);
    assert.deepEqual(readRoutingState({ now: Date.now() }).sessions, {});
  });
});

test('Wave 4 braid_route MCP stays read-only inside the schema budget', async () => {
  await withTempWorkspace(async ({ repo, home }) => {
    fs.writeFileSync(
      path.join(home, 'config.json'),
      JSON.stringify({
        routing: { mode: 'auto_safe', candidates: ['codex'], autoSafeScenarios: ['review'] },
      })
    );
    await withFakeBinaryEnv(async () => {
      const res = await callTool(BRAID_BIN, 'braid_route', {
        cwd: repo,
        scenario: 'review',
        prompt: 'audit routing',
      });
      assert.equal(res.isError, false, res.content[0].text);
      const payload = JSON.parse(res.content[0].text);
      assert.equal(payload.decision, 'auto_safe');
      assert.equal(payload.routing_depth, 0);
      assert.deepEqual(payload.session_budget, { used: 0, limit: 3, remaining: 3 });
      assert.equal(payload.dispatched, undefined);
      assert.equal(
        fs.existsSync(path.join(workspaceStateDir(repo), 'state.json')),
        false,
        'braid_route must never launch a job'
      );
    });

    const bytes = Buffer.byteLength(JSON.stringify(TOOLS));
    const appBytes = Buffer.byteLength(JSON.stringify(appTools));
    assert.ok(bytes <= 7800, `TOOLS schema ${bytes} bytes must stay <= 7800`);
    assert.ok(appBytes <= 7800, `appTools schema ${appBytes} bytes must stay <= 7800`);
    const route = TOOLS.find((tool) => tool.name === 'braid_route');
    assert.ok(route);
    assert.equal(route.inputSchema.properties.execute, undefined);
    assert.equal(route.inputSchema.properties.session?.type, 'string');
    assert.equal(route.inputSchema.required.includes('session'), false);
  });
});

test('session reservation admits one process per session at limit one', async () => {
  await withTempWorkspace(async ({ repo, home }) => {
    const moduleUrl = new URL('../../src/routing-state.mjs', import.meta.url).href;
    const source = [
      'import { reserveSessionAutoDelegate } from ' + JSON.stringify(moduleUrl) + ';',
      'const claim = reserveSessionAutoDelegate({sessionKey: process.argv[1], maxPerSession: 1});',
      'process.stdout.write(JSON.stringify(claim.ok));',
    ].join('\n');
    const reserve = async (id) => {
      const { stdout } = await promisify(execFile)(
        process.execPath,
        ['--input-type=module', '-e', source, id],
        {
          cwd: repo,
          windowsHide: true,
          env: { ...process.env, ...fakeEnv(), BRAID_HOME: home, BRAID_CONFIG_DIR: home },
        }
      );
      return JSON.parse(stdout);
    };
    const [a, b, c] = await Promise.all([reserve('one'), reserve('one'), reserve('two')]);
    assert.notEqual(a, b);
    assert.equal(c, true);
    assert.equal(readRoutingState().sessions.one.count, 1);
  });
});

test('route shares budgets across CLI and MCP with explicit ID priority', async () => {
  await withTempWorkspace(async ({ repo, home }) => {
    fs.writeFileSync(
      path.join(home, 'config.json'),
      JSON.stringify({
        routing: {
          mode: 'auto_safe',
          candidates: ['codex'],
          autoSafeScenarios: ['review'],
          maxAutoDelegatesPerSession: 1,
        },
      })
    );
    reserveSessionAutoDelegate({ sessionKey: 'host', maxPerSession: 1 });
    const env = { BRAID_CALLER_HOST: 'dsh', BRAID_CALLER_SESSION_ID: 'host' };
    const before = fs.readFileSync(path.join(home, 'routing-state.json'), 'utf8');
    await withFakeBinaryEnv(async () => {
      for (const session of [undefined, 'independent', '  ']) {
        const args = { cwd: repo, scenario: 'review', session };
        const fast = await runInProcess(BRAID_BIN, 'braid_route', args, repo, env);
        const fallbackEnv = { ...env, BRAID_CONFIG_DIR: path.join(home, 'force-fallback') };
        assert.equal(await runInProcess(BRAID_BIN, 'braid_route', args, repo, fallbackEnv), null);
        const fallback = await callTool(BRAID_BIN, 'braid_route', args, { env: fallbackEnv });
        const cli = runBraidInHome(
          ['route', '--json', '--scenario', 'review', ...(session ? ['--session', session] : [])],
          { cwd: repo, home, env: { ...fakeEnv(), ...env } }
        );
        const report = JSON.parse(fast.stdout);
        assert.deepEqual(JSON.parse(fallback.content[0].text), report);
        assert.deepEqual(JSON.parse(cli.stdout), report);
        assert.equal(report.session_budget.used, session?.trim() ? 0 : 1);
      }
    });
    assert.equal(fs.readFileSync(path.join(home, 'routing-state.json'), 'utf8'), before);
    assert.equal(fs.existsSync(path.join(workspaceTrajectoryDir(repo), 'state.json')), false);
  });
});

test('route without session ID scopes the budget by host and workspace', async () => {
  await withTempWorkspaces(2, async ({ repos: [a, b] }) => {
    const deps = {
      config: makeConfig({
        routing: {
          mode: 'auto_safe',
          candidates: ['agy'],
          autoSafeScenarios: ['review'],
          maxAutoDelegatesPerSession: 1,
        },
      }),
      resolveBinary: binaryMap(),
      env: {},
      dispatchSend: () => ({ record: { id: 'job', readonly: true } }),
    };
    const request = { cwd: a, callerHost: 'codex', scenario: 'review', prompt: 'review' };
    assert.equal((await dispatchAutoSafeRoute(request, deps)).dispatched, true);
    const subdir = path.join(a, 'nested');
    fs.mkdirSync(subdir);
    const same = evaluateRoute({ ...request, cwd: subdir }, deps);
    assert.equal(same.session_budget.used, 1);
    assert.equal(evaluateRoute({ ...request, callerHost: 'dsh' }, deps).session_budget.used, 0);
    assert.equal(evaluateRoute({ ...request, cwd: b }, deps).session_budget.used, 0);
    assert.equal(same.session_scope, 'host_workspace');
  });
});

test('route --execute distinguishes empty tasks, policy, isolation and launch errors', async () => {
  await withTempWorkspace(async ({ repo, home }) => {
    const routing = {
      mode: 'auto_safe',
      candidates: ['codex'],
      autoSafeScenarios: ['review'],
      maxAutoDelegatesPerSession: 1,
    };
    fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ routing }));
    const opts = { cwd: repo, home, env: fakeEnv() };
    const execute = (...extra) => {
      const res = runBraidInHome(
        ['route', '--scenario', 'review', '--execute', '--json', '--session', 'retry', ...extra],
        opts
      );
      return { ...JSON.parse(res.stdout), code: res.code };
    };
    for (const args of [[], ['--prompt', '  ']]) {
      const empty = execute(...args);
      assert.equal(empty.code, 1);
      assert.equal(empty.reason, 'invalid_prompt');
      assert.match(empty.error, /--prompt/u);
    }
    assert.equal(fs.existsSync(path.join(home, 'routing-state.json')), false);
    const denied = execute('--prompt', 'audit', '--caller-host', 'codex');
    assert.equal(denied.reason, 'policy_denied');
    assert.equal(denied.dispatched, false);
    assert.equal(fs.existsSync(path.join(home, 'routing-state.json')), false);
    // An unborn repository cannot create an isolated worktree.
    const isolation = execute('--prompt', 'audit', '--worktree');
    assert.equal(isolation.code, 1);
    assert.equal(isolation.reason, 'isolation_failed');
    assert.equal(readRoutingState().sessions.retry, undefined);
    const dir = workspaceTrajectoryDir(repo);
    fs.mkdirSync(dir, { recursive: true });
    const jobs = path.join(dir, 'jobs');
    fs.writeFileSync(jobs, 'simulate an unavailable jobs directory');
    const failed = execute('--prompt', 'audit', '--readonly');
    assert.equal(failed.code, 1);
    assert.equal(failed.reason, 'launch_failed');
    assert.equal(readRoutingState().sessions.retry, undefined);
    fs.unlinkSync(jobs);
    for (const id of ['retry', 'another']) {
      const success = execute('--prompt', 'audit', '--session', id, '--readonly');
      assert.equal(success.dispatched, true, success.error);
      const waited = runBraidInHome(['wait', success.job_id, '--timeout', '20s'], opts);
      assert.equal(waited.code, 0, waited.stderr);
      assert.equal(success.job.caller_session_id, id);
      assert.equal(readRoutingState().sessions[id].count, 1);
    }
    assert.equal(execute('--prompt', 'audit').reason, 'session_budget_exhausted');
  });
});

test('Wave 4 depth overflow, fail-closed limit, and caller session fallback', async () => {
  assert.equal(
    resolveEffectiveRoutingDepth(0, { BRAID_ROUTING_DEPTH: '99999999999999999999' }),
    Number.MAX_SAFE_INTEGER
  );
  assert.equal(
    resolveEffectiveRoutingDepth(Number.MAX_SAFE_INTEGER + 10, {}),
    Number.MAX_SAFE_INTEGER
  );
  const overflowLocked = evaluate(
    { cwd: '/work/demo', scenario: 'review', prompt: 'audit', depth: 0 },
    {
      config: makeConfig({
        routing: { mode: 'auto_safe', candidates: ['agy'], autoSafeScenarios: ['review'] },
      }),
      env: { BRAID_ROUTING_DEPTH: '99999999999999999999' },
    }
  );
  assert.equal(overflowLocked.decision, 'keep_local');
  assert.deepEqual(overflowLocked.matched_rules, ['nested_depth_locked']);

  await withTempWorkspace(async ({ repo, home }) => {
    const prevHome = process.env.BRAID_HOME;
    process.env.BRAID_HOME = home;
    try {
      const zeroLimit = reserveSessionAutoDelegate({ sessionKey: 'zero', maxPerSession: 0 });
      assert.equal(zeroLimit.ok, false);
      assert.equal(zeroLimit.reason, 'session_budget_exhausted');
      assert.equal(zeroLimit.limit, 0);

      const negLimit = reserveSessionAutoDelegate({ sessionKey: 'neg', maxPerSession: -2 });
      assert.equal(negLimit.ok, false);
      assert.equal(negLimit.reason, 'session_budget_exhausted');
      assert.equal(negLimit.limit, 0);

      // evaluateRoute & dispatchAutoSafeRoute must also fail closed on 0 or negative limits.
      for (const badLimit of [0, -1]) {
        const cfg = makeConfig({
          routing: {
            mode: 'auto_safe',
            candidates: ['agy'],
            autoSafeScenarios: ['review'],
            maxAutoDelegatesPerSession: badLimit,
          },
        });
        const ev = evaluate({ cwd: repo, scenario: 'review', prompt: 'audit' }, { config: cfg });
        assert.equal(ev.decision, 'suggest');
        assert.deepEqual(ev.session_budget, { used: 0, limit: 0, remaining: 0 });
        assert.ok(ev.matched_rules.includes('session_budget_exhausted'));

        const disp = await dispatchAutoSafeRoute(
          { cwd: repo, scenario: 'review', prompt: 'audit', sessionId: `bad-${badLimit}` },
          {
            config: cfg,
            specs: AGENT_SPECS,
            resolveBinary: () => '/fake/bin',
            isGitRepo: true,
            dispatchSend: async () => {
              throw new Error('must not dispatch when limit <= 0');
            },
          }
        );
        assert.equal(disp.dispatched, false);
        assert.equal(disp.reason, 'session_budget_exhausted');
      }

      reserveSessionAutoDelegate({ sessionKey: 'env-sess-1', maxPerSession: 1 });
    } finally {
      if (prevHome === undefined) delete process.env.BRAID_HOME;
      else process.env.BRAID_HOME = prevHome;
    }

    fs.writeFileSync(
      path.join(home, 'config.json'),
      JSON.stringify({
        routing: {
          mode: 'auto_safe',
          candidates: ['codex'],
          autoSafeScenarios: ['review'],
          maxAutoDelegatesPerSession: 0,
        },
      })
    );
    const zeroCfgRun = runBraidInHome(
      ['route', '--scenario', 'review', '--json', '--prompt', 'audit'],
      { cwd: repo, home, env: { CODEX_BIN: FAKE_FILES.codex } }
    );
    assert.equal(zeroCfgRun.code, 0, zeroCfgRun.stderr);
    const zeroCfgParsed = JSON.parse(zeroCfgRun.stdout);
    assert.equal(zeroCfgParsed.decision, 'suggest');
    assert.deepEqual(zeroCfgParsed.session_budget, { used: 0, limit: 0, remaining: 0 });
    assert.ok(zeroCfgParsed.matched_rules.includes('session_budget_exhausted'));

    fs.writeFileSync(
      path.join(home, 'config.json'),
      JSON.stringify({
        routing: {
          mode: 'auto_safe',
          candidates: ['codex'],
          autoSafeScenarios: ['review'],
          maxAutoDelegatesPerSession: 1,
        },
      })
    );
    const run = runBraidInHome(['route', '--scenario', 'review', '--json', '--prompt', 'audit'], {
      cwd: repo,
      home,
      env: { CODEX_BIN: FAKE_FILES.codex, BRAID_CALLER_SESSION_ID: 'env-sess-1' },
    });
    assert.equal(run.code, 0, run.stderr);
    const parsed = JSON.parse(run.stdout);
    assert.equal(parsed.decision, 'suggest');
    assert.ok(parsed.matched_rules.includes('session_budget_exhausted'));
    assert.deepEqual(parsed.session_budget, { used: 1, limit: 1, remaining: 0 });
  });
});

test('Wave 4 cooldown matches inherit/mapped models and auto_safe keeps readonly', async () => {
  await withTempWorkspace(async ({ repo, home }) => {
    const prevHome = process.env.BRAID_HOME;
    process.env.BRAID_HOME = home;
    try {
      const secretReason = `429 rate_limit token ghp_${'z'.repeat(24)} ${'x'.repeat(300)}`;
      const t = 2_000_000;
      for (let i = 0; i < 25; i += 1) {
        recordChannelOutcome({
          target: 'dsh',
          model: null,
          status: 'error',
          reason: secretReason,
          cooldownConfig: {
            enabled: true,
            failureThreshold: 2,
            windowMs: 999_999_999,
            durationMs: 60_000,
          },
          now: t + i * 10,
        });
      }
      const state = readRoutingState({ now: t + 500 });
      const entry = state.cooldowns['dsh::'];
      assert.ok(entry);
      assert.ok(entry.failures.length <= 16, 'failures list must be bounded');
      assert.equal(entry.last_reason.includes('ghp_'), false, 'reason must be redacted');
      assert.ok(entry.last_reason.length <= 240, 'reason must be length-bounded');

      const rawDisk = fs.readFileSync(path.join(home, 'routing-state.json'), 'utf8');
      assert.equal(rawDisk.includes('ghp_'), false, 'persisted routing-state must be redacted');

      // Neon B3: dsh default 'inherit' and shortcut-mapped codex model must match cooldown.
      const dshEval = evaluateRoute(
        { cwd: repo, prompt: 'review' },
        {
          config: makeConfig({
            defaults: { dsh: { model: 'inherit', effort: 'max' } },
            routing: { candidates: ['dsh', 'agy'] },
          }),
          specs: AGENT_SPECS,
          resolveBinary: () => '/fake/bin',
          isGitRepo: true,
          now: t + 500,
        }
      );
      assert.equal(dshEval.recommended.target, 'agy');
      assert.ok(excludedOf(dshEval, 'dsh').reasons.includes('channel_in_cooldown'));

      recordChannelOutcome({
        target: 'codex',
        model: 'gpt-6.2-sol',
        status: 'error',
        reason: '429',
        cooldownConfig: {
          enabled: true,
          failureThreshold: 1,
          windowMs: 60_000,
          durationMs: 60_000,
        },
        now: t + 600,
      });
      const mappedEval = evaluateRoute(
        { cwd: repo, prompt: 'review' },
        {
          config: makeConfig({
            mappings: { codex: { sol: 'gpt-6.2-sol' } },
            defaults: { codex: { model: 'sol', effort: 'high' } },
            routing: { candidates: ['codex', 'agy'] },
          }),
          specs: AGENT_SPECS,
          resolveBinary: () => '/fake/bin',
          isGitRepo: true,
          now: t + 700,
        }
      );
      assert.equal(mappedEval.recommended.target, 'agy');
      assert.ok(excludedOf(mappedEval, 'codex').reasons.includes('channel_in_cooldown'));

      // Neon B4: auto_safe keeps scenario readonly and passes boolean true instead of 'auto'.
      let capturedOpts = null;
      const dispatched = await dispatchAutoSafeRoute(
        { cwd: repo, scenario: 'review', prompt: 'review code', worktree: true, sessionId: 'b4' },
        {
          config: makeConfig({
            routing: {
              mode: 'auto_safe',
              autoSafeScenarios: ['review'],
              scenarios: { review: { requireIsolation: 'readonly', candidates: ['agy'] } },
            },
          }),
          specs: AGENT_SPECS,
          resolveBinary: () => '/fake/bin',
          isGitRepo: true,
          dispatchSend: async (opts) => {
            capturedOpts = opts;
            return { record: { id: 'job-b4', readonly: opts.readonly, worktree_path: '/wt/1' } };
          },
        }
      );
      assert.equal(dispatched.dispatched, true);
      assert.equal(capturedOpts.readonly, true);
      assert.equal(capturedOpts.worktree, true);
    } finally {
      if (prevHome === undefined) delete process.env.BRAID_HOME;
      else process.env.BRAID_HOME = prevHome;
    }
  });
});

test('routing.profiles switch cleanly, honor master off, and validate via patch', () => {
  const baseProfiles = {
    balanced: {
      label: 'Balanced',
      mode: 'auto_safe',
      candidates: ['dsh', 'codex', 'agy'],
      autoSafeScenarios: ['review', 'implement'],
      maxAutoDelegatesPerSession: 4,
      denyPatterns: ['drop table'],
      scenarios: {
        review: {
          candidates: ['codex', 'agy'],
          requireIsolation: 'readonly',
          effort: 'high',
          autoSafe: true,
        },
        implement: {
          candidates: ['dsh', 'codex'],
          requireIsolation: 'worktree',
          effort: 'high',
          autoSafe: true,
        },
      },
    },
    flagship: {
      label: 'Flagship',
      mode: 'suggest',
      candidates: ['codex', 'agy', 'dsh'],
      autoSafeScenarios: ['review'],
      scenarios: {
        review: {
          mode: 'auto_safe',
          candidates: ['codex', 'agy'],
          requireIsolation: 'readonly',
          effort: 'high',
          autoSafe: true,
        },
        implement: {
          candidates: ['codex', 'agy'],
          requireIsolation: 'worktree',
          autoSafe: false,
        },
      },
    },
  };

  const balancedCfg = makeConfig({
    routing: {
      mode: 'auto_safe',
      activeProfile: 'balanced',
      denyPaths: ['.env'],
      profiles: baseProfiles,
    },
  });
  const balImpl = evaluate(
    { cwd: '/work/demo', scenario: 'implement', prompt: 'build feature' },
    { config: balancedCfg }
  );
  assert.equal(balImpl.decision, 'auto_safe');
  assert.equal(balImpl.recommended.target, 'dsh');
  assert.equal(balImpl.auto_safe_isolation, 'worktree');
  assert.ok(balImpl.matched_rules.includes('profile:balanced'));

  // Top-level denyPaths still apply when a profile is active (union guardrails).
  const envBlocked = evaluate(
    { cwd: '/work/demo', files: ['.env'], scenario: 'review', prompt: 'check env' },
    { config: balancedCfg }
  );
  assert.equal(envBlocked.decision, 'keep_local');
  assert.ok(envBlocked.matched_rules.includes('deny_path:.env'));

  // Flagship profile: global suggest + review scenario overridden to auto_safe.
  const flagshipCfg = makeConfig({
    routing: {
      mode: 'suggest',
      activeProfile: 'flagship',
      profiles: baseProfiles,
    },
  });
  const flagRev = evaluate(
    { cwd: '/work/demo', scenario: 'review', prompt: 'review pr' },
    { config: flagshipCfg }
  );
  assert.equal(flagRev.decision, 'auto_safe');
  assert.equal(flagRev.recommended.target, 'codex');

  const flagImpl = evaluate(
    { cwd: '/work/demo', scenario: 'implement', prompt: 'refactor core' },
    { config: flagshipCfg }
  );
  assert.equal(flagImpl.decision, 'suggest');
  assert.equal(flagImpl.recommended.target, 'codex');

  // Master switch mode: 'off' disables routing even when an activeProfile is set.
  const masterOffCfg = makeConfig({
    routing: {
      mode: 'off',
      activeProfile: 'balanced',
      profiles: baseProfiles,
    },
  });
  assert.equal(resolveEffectiveRouting(masterOffCfg.routing).mode, 'off');
  const offRes = evaluate(
    { cwd: '/work/demo', scenario: 'review', prompt: 'review pr' },
    { config: masterOffCfg }
  );
  assert.equal(offRes.decision, 'keep_local');
  assert.deepEqual(offRes.matched_rules, ['mode:off']);

  // Patching profiles validates fields and clears activeProfile when its profile is deleted.
  const patched = {};
  applyConfigPatch(patched, {
    routing: {
      mode: 'auto_safe',
      activeProfile: 'balanced',
      profiles: baseProfiles,
    },
  });
  assert.equal(patched.routing.activeProfile, 'balanced');
  assert.deepEqual(Object.keys(patched.routing.profiles).sort(), ['balanced', 'flagship']);

  applyConfigPatch(patched, { routing: { profiles: { balanced: null } } });
  assert.equal(patched.routing.activeProfile, undefined);
  assert.equal(patched.routing.profiles.balanced, undefined);
  assert.ok(patched.routing.profiles.flagship);

  // Order-independent dangling activeProfile cleanup & prototype-key rejection.
  const orderPatch = {};
  applyConfigPatch(orderPatch, {
    routing: {
      profiles: { a: null },
      activeProfile: 'a',
    },
  });
  assert.equal(orderPatch.routing?.activeProfile, undefined);

  assert.throws(
    () => applyConfigPatch({}, { routing: { scenarios: { '   ': { effort: 'high' } } } }),
    /invalid routing\.scenarios key/u
  );
  const protoEval = evaluate(
    { cwd: '/work/demo', scenario: 'review', prompt: 'review pr' },
    {
      config: makeConfig({
        routing: { mode: 'suggest', activeProfile: 'constructor', profiles: baseProfiles },
      }),
    }
  );
  assert.equal(protoEval.matched_rules.includes('profile:constructor'), false);
});
