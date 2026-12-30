import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AGENT_IDS, AGENT_SPECS } from '../../src/agent-registry.mjs';
import {
  BUILTIN_CONFIG,
  isAgentEnabled,
  loadEffectiveConfig,
  resolveEffectivePermissions,
  resolveJobModelAndEffort,
  workspaceTrajectoryDir,
} from '../../src/config.mjs';
import { decodeState } from '../../src/core-contract.mjs';
import { agyDriver } from '../../src/drivers/agy.mjs';
import { claudeDriver } from '../../src/drivers/claude.mjs';
import { codexDriver } from '../../src/drivers/codex.mjs';
import { resolveDshSessionIsolation } from '../../src/drivers/dsh-protocol.mjs';
import { dshDriver } from '../../src/drivers/dsh.mjs';
import { grokDriver } from '../../src/drivers/grok.mjs';
import { HOST_SPECS } from '../../src/host-registry.mjs';
import {
  hasCurrentResult,
  inspectJob,
  loadState,
  lookupJob,
  repoRoot,
} from '../../src/job-store.mjs';
import {
  discoverTargetModelsAsync,
  parseAgyModels,
  parseCodexModelsCache,
  parseDshProfileModels,
  parseGrokConfigToml,
  parseGrokModelsOutput,
} from '../../src/model-catalog.mjs';
import {
  clearRepoFamilyCaches,
  gitCommonDir,
  repoIndexFilePath,
  resolveFamilyTrajectories,
} from '../../src/repo-family.mjs';
import { discoverAllTargets } from '../../src/targets.mjs';
import { FAKE_FILES, ROOT_DIR } from '../../tests/helpers/paths.mjs';

const tmp = path.join(ROOT_DIR, 'rust', 'target', 'tmp');
fs.mkdirSync(tmp, { recursive: true });
const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(tmp, 'p3-01-')));
const original = { ...process.env };
const user = path.join(dir, 'user');
const home = path.join(user, '.braid');
const root = path.join(dir, '--例子 Reader.v1--');
const explicit = path.join(dir, 'explicit.json');
const cases = [];
const expected = [];
const drivers = {
  agy: agyDriver,
  codex: codexDriver,
  claude: claudeDriver,
  dsh: dshDriver,
  grok: grokDriver,
};

function put(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value));
}

function git(cwd, ...args) {
  const result = spawnSync('git', ['-c', 'core.fsmonitor=false', ...args], {
    cwd,
    windowsHide: true,
    stdio: 'ignore',
  });
  assert.equal(result.status, 0, `fixture git ${args[0]}`);
}

function check(op, input, value) {
  cases.push({ op, home, root, ...input });
  expected.push(JSON.parse(JSON.stringify(value)));
}

function snapshot() {
  const files = fs.readdirSync(dir, { recursive: true }).sort();
  return files.map((file) => {
    const full = path.join(dir, file);
    const stat = fs.statSync(full);
    const digest =
      stat.isFile() && createHash('sha256').update(fs.readFileSync(full)).digest('hex');
    return [file, stat.mtimeMs, digest];
  });
}

function workspaceCases() {
  const empty = path.join(dir, 'empty');
  const bareHome = path.join(dir, 'empty-home');
  process.env.BRAID_HOME = bareHome;
  fs.mkdirSync(empty);
  git(empty, 'init', '-q');
  check('state', { root: empty, home: bareHome }, loadState(empty));
  for (const id of [null, 'missing']) {
    assert.equal(lookupJob(id, empty), null);
    check('lookup', { root: empty, home: bareHome, id }, { category: 'not_found' });
  }
  assert.ok(!fs.existsSync(bareHome));
  process.env.BRAID_HOME = home;
  clearRepoFamilyCaches();
  const nested = path.join(root, 'apps', 'nested');
  const side = path.join(dir, 'sibling');
  const cwd = path.join(root, 'src');
  fs.mkdirSync(cwd, { recursive: true });
  fs.mkdirSync(nested, { recursive: true });
  git(root, 'init', '-q');
  git(root, 'worktree', 'add', '--orphan', '-b', 'fixture', side);
  git(nested, 'init', '-q');
  const jobs = [
    { id: 'first', status: 'done', target: 'agy', custom: 0 },
    {
      id: 'last',
      status: 'running',
      target: 'flow',
      workflow: {
        phase: 'waiting_approval',
        extension: 42,
        waiting_stage: 'stale',
        stages: [{ key: 'review', phase: 'waiting_approval', extra: true }],
        tasks: { build: { phase: 'done', extra: 'future' } },
      },
      callback_receipts: [{ kind: 'webhook', status: 'pending', extra: false }],
    },
  ];
  for (const repo of [root, side, nested]) {
    const common = gitCommonDir(repo);
    const trajectory = workspaceTrajectoryDir(repo);
    const entries = repo === root ? jobs : [{ ...jobs[0], id: repo === side ? 'side' : 'nested' }];
    put(path.join(trajectory, 'state.json'), { workspace_root: repo, jobs: entries, ext: [1] });
    if (repo !== root) {
      put(repoIndexFilePath(common), {
        common_git_dir: common,
        trajectories: [{ workspace_root: repo, trajectory_dir: trajectory }],
      });
    }
    check('common', { root: repo }, common);
    check('state', { root: repo }, decodeState(JSON.stringify(loadState(repo))));
  }
  clearRepoFamilyCaches();
  for (const start of [cwd, nested, side, path.join(dir, 'missing')]) {
    const repo = repoRoot(start);
    check('identity', { cwd: start }, { root: repo, trajectory: workspaceTrajectoryDir(repo) });
  }
  process.env.GIT_DIR = path.join(root, '.git');
  process.env.GIT_WORK_TREE = root;
  const overridden = repoRoot(empty);
  assert.equal(overridden, root);
  check(
    'identity',
    { cwd: empty, git: { toplevel: root, worktrees: [] } },
    { root: overridden, trajectory: workspaceTrajectoryDir(overridden) }
  );
  delete process.env.GIT_DIR;
  delete process.env.GIT_WORK_TREE;
  clearRepoFamilyCaches();
  check('family', {}, resolveFamilyTrajectories(root));
  for (const id of [null, 'first', 'side', 'nested', 'unknown']) {
    const match = lookupJob(id, root);
    if (match) match.job = decodeState(JSON.stringify({ jobs: [match.job] })).jobs[0];
    check('lookup', { id }, match ?? { category: 'not_found' });
  }
  for (const [i, bad] of ['{', '[]', '{"jobs":[{}]}', '{"sessions":false}'].entries()) {
    const repo = path.join(dir, `bad-${i}`);
    fs.mkdirSync(repo);
    put(path.join(workspaceTrajectoryDir(repo), 'state.json'), bad);
    assert.throws(() => decodeState(bad), { category: 'corrupt_state' });
    check('state', { root: repo }, { category: 'corrupt_state' });
  }
}

function inspectionCases() {
  for (const [i, meta] of [
    null,
    '{',
    { status: 'done' },
    { status: 'done', execution_seq: 2, reason: 'published', finished_at: null },
  ].entries()) {
    const result = path.join(dir, `result-${i}`);
    const spec = path.join(dir, `spec-${i}`);
    put(result, 'body');
    if (meta) put(`${result}.status.json`, meta);
    put(`${spec}.cancel`, '2026-10-05T00:00:00.000Z');
    for (const seq of [0, 1, 2]) {
      for (const status of ['running', 'done', 'attention']) {
        const job = {
          id: 'x',
          target: seq ? 'flow' : 'agy',
          pid: 42,
          result_file: result,
          spec_file: spec,
          status,
          started_at: '2026-10-04T00:00:00Z',
          execution_started_at: '2026-10-06T00:00:00Z',
          ...(seq && { workflow: { phase: 'waiting_approval', execution_seq: seq } }),
        };
        for (const state of ['exited', 'reused', 'matched', 'unknown']) {
          const probe = { state };
          check(
            'inspect',
            { job, check: probe },
            {
              view: inspectJob(job, () => probe),
              available: hasCurrentResult(job),
            }
          );
        }
      }
    }
  }
}

function configCases() {
  const agents = {};
  for (const [id, spec] of Object.entries(AGENT_SPECS)) {
    const {
      displayName,
      capabilities,
      usageAccounting,
      pricingFamily,
      helpProbeTimeoutMs,
      shortcuts,
      defaults,
      mappings,
      binary: { envVar, binName, phase },
    } = spec;
    agents[id] = {
      id,
      displayName,
      capabilities,
      usageAccounting,
      pricingFamily,
      helpProbeTimeoutMs,
      shortcuts,
      defaults,
      mappings,
      binary: { envVar, binName, phase },
    };
  }
  check(
    'registry',
    {},
    { data: { agents, hosts: HOST_SPECS, builtin: BUILTIN_CONFIG }, ids: AGENT_IDS }
  );
  put(path.join(user, '.config/braid/config.json'), {
    defaultReadonly: true,
    maxRetainedDays: 0,
    ui: { scenarioOrder: { old: ['legacy'] } },
  });
  put(path.join(home, 'config.json'), {
    permissions: 'restricted',
    agents: { grok: { enabled: false }, flow: { enabled: false } },
    defaults: {
      codex: { sendModel: 'terra', sendEffort: 'low', permissions: 'unrestricted' },
      agy: { effort: 'high' },
      dsh: { provider: 'custom' },
    },
    callbacks: { webhookUrl: 'https://example.invalid/old', webhookIdempotent: true },
    ui: {
      profileOrder: [' b ', 'a'],
      scenarioOrder: { top: [' review ', 'test'] },
      agentOrder: ['agy', 'dsh', 'agy'],
    },
    routing: {
      mode: 'auto_safe',
      activeProfile: 'b',
      profiles: { b: { mode: 'off' }, a: {} },
      denyPaths: ['keep'],
      candidates: ['agy', 'codex'],
    },
  });
  put(path.join(workspaceTrajectoryDir(root), 'config.json'), {
    mappings: { agy: { fast: 'gemini-4-neon-low' } },
    timeouts: { stall: '5m', ask: '1m' },
    ui: { modelOrder: { agy: ['neon', 'inherit', 'hydrogen'] } },
  });
  put(path.join(root, '.braid/config.json'), {
    routing: {
      mode: 'suggest',
      maxAutoDelegatesPerSession: -1,
      cooldown: { enabled: false, failureThreshold: 12 },
      denyPaths: ['keep', 'new'],
      scenarios: { review: { effort: ' low ', requireIsolation: 'readonly', deny: [' a ', 'a'] } },
    },
    callbacks: { webhookUrl: null, events: ['done', 'error', 'done'] },
  });
  put(path.join(root, 'braid.config.json'), { updateCheck: false });
  put(explicit, { defaults: { codex: { effort: 'medium' } }, maxRetainedJobs: 70 });
  for (const custom of [null, home]) {
    if (custom) process.env.BRAID_HOME = custom;
    else delete process.env.BRAID_HOME;
    const view = loadEffectiveConfig({
      workspaceRoot: root,
      explicitConfigPath: explicit,
      includeRoutingLayers: true,
    });
    const raw = view.loadedFiles.map((p) => JSON.parse(fs.readFileSync(p, 'utf8')));
    assert.equal(raw.length, custom ? 4 : 5);
    check('config', { user, custom, explicit }, { view, raw });
    const routingDraft = {
      profiles: { b: null, c: { label: ' test ', scenarios: { check: { allow: ['agy'] } } } },
      candidates: [' codex ', 'codex'],
      cooldown: { enabled: false },
      scenarios: { check: { effort: ' high ', autoSafe: false } },
    };
    const preview = loadEffectiveConfig({
      workspaceRoot: root,
      explicitConfigPath: explicit,
      includeRoutingLayers: true,
      routingDraft,
    });
    const draft = JSON.stringify(routingDraft);
    check('config', { user, custom, explicit, draft }, { view: preview, raw });
    const { config } = view;
    for (const target of AGENT_IDS) {
      const driver = drivers[target];
      const alias = AGENT_SPECS[target].shortcuts[0];
      const prior = { model: alias, effort: 'low', readonly: true };
      const inputs = [
        {},
        { kind: 'ask' },
        { model: alias },
        { prior },
        { prior, model: alias },
        { prior, effort: 'high', readonly: false },
        { prior: { model: null }, effort: 'low' },
        { model: 'inherit', effort: 'inherit', restricted: true, unrestricted: true },
        { prior, model: 'literal', effort: 'high', unrestricted: true },
      ];
      if (target === 'agy') inputs.push({ model: 'fast' }, { prior, model: 'gemini-4-neon-high' });
      if (target === 'claude') inputs.push({ model: 'sonnet5.5[1m]' });
      for (const request of inputs) {
        const model =
          request.kind === 'ask'
            ? driver.resolveConfig({ config, ...request })
            : resolveJobModelAndEffort({ config, driver, ...request });
        check(
          'choices',
          { user, custom, explicit, target, request },
          {
            model,
            permissions: resolveEffectivePermissions(config, target, request),
            enabled: isAgentEnabled(config, target),
            readonly:
              request.readonly ??
              (request.prior ? (request.prior.readonly ?? false) : config.defaultReadonly),
          }
        );
      }
    }
  }
  for (const isolated of [true, false]) {
    for (const legacy of [true, false]) {
      const conversationId = `session-${isolated}-${legacy}`;
      const file = `${conversationId}.jsonl`;
      if (isolated) put(path.join(home, 'dsh-sessions/sessions', file), '');
      if (legacy) put(path.join(process.env.DSH_HOME, 'sessions', file), '');
      for (const pin of [undefined, false]) {
        const run = () =>
          resolveDshSessionIsolation({ workspace: root, conversationId, isolateSessions: pin });
        const ambiguous = isolated && legacy && pin === undefined;
        if (ambiguous) assert.throws(run, /ambiguous/u);
        check(
          'isolation',
          { pin, isolated, legacy },
          ambiguous ? { category: 'invalid_input' } : run()
        );
      }
    }
  }
}

async function modelCases() {
  const discovery = discoverAllTargets();
  for (const target of AGENT_IDS) {
    const env = FAKE_FILES[target];
    check(
      'target',
      { target, facts: { env, executable: [env], version: discovery[target].version } },
      discovery[target]
    );
  }
  const cachePath = path.join(home, 'models-cache.json');
  const catalog = path.join(user, '.codex/models_cache.json');
  const profile = path.join(process.env.DSH_HOME, 'cordis.patch.yml');
  const cli = {
    agy: 'gemini-4-neon-high  Neon (high)\ngemini-4-neon-low  Neon (low)',
    grok: 'Default model: b\nAvailable models:\n- a\n- b\n',
  };
  const toml = '[models]\ndefault="local"\n[models.local]\nname="Local"';
  const yaml = 'models:\n  - id: group/fast\n    name: Fast\n';
  const codex = { models: [{ slug: 'test' }, { slug: 'hidden', visibility: 'hide' }] };
  put(catalog, codex);
  put(path.join(user, '.codex/config.toml'), 'model="local"');
  put(profile, yaml);
  put(path.join(user, '.grok/config.toml'), toml);
  const probes = {
    agy: { models: parseAgyModels(cli.agy) },
    grok: { ...parseGrokModelsOutput(cli.grok), files: [parseGrokConfigToml(toml)] },
    codex: {
      configured: 'local',
      files: [{ source: catalog, models: parseCodexModelsCache(codex) }],
    },
    dsh: { files: [{ source: profile, models: parseDshProfileModels(yaml).models }] },
    claude: {},
  };
  const now = 50000000;
  for (const target of AGENT_IDS) {
    const remote = target in cli;
    const hits = [{}, { failed: true }, { missing: true }, { fast: true }, { deferProbe: true }];
    for (const warning of [null, 'degraded']) {
      const ttl = warning ? 60000 : 21600000;
      for (const age of [ttl - 1, ttl]) hits.push({ age, warning });
    }
    hits.push({ age: 1, refresh: true }, { age: 1, version: 2 });
    for (const opts of remote ? hits : [{ age: 1 }]) {
      const { failed, missing, age, warning, version, ...flags } = opts;
      const cache = {
        version: version ?? 3,
        targets: {
          [target]: {
            source: `${target} models`,
            models: [{ id: 'cached', label: 'cached', efforts: [] }],
            fetched_at: now - (age ?? now),
            ...(warning && { warning }),
          },
        },
      };
      const facts = { ...probes[target], ...flags, binary: !missing };
      if (missing || failed) facts.models = [];
      const deps = {
        home: user,
        resolveBinary: () => (missing ? null : target),
        run: () => ({ status: failed ? 1 : 0, stdout: cli[target] }),
        readFile: (p) => {
          if (p === cachePath) return JSON.stringify(cache);
          assert.ok(p.startsWith(user + path.sep));
          return fs.readFileSync(p, 'utf8');
        },
      };
      const result = await discoverTargetModelsAsync(target, {
        ...flags,
        deps,
        now,
        cachePath,
        writeCache: false,
      });
      check('models', { target, facts, cache, now }, result);
    }
  }
}

function compareFields(actual, wanted, field) {
  if (actual === wanted) return;
  if (actual && wanted && typeof actual === 'object' && typeof wanted === 'object') {
    assert.equal(Array.isArray(actual), Array.isArray(wanted), field);
    assert.deepEqual(Object.keys(actual).sort(), Object.keys(wanted).sort(), field);
    for (const key of Object.keys(wanted)) {
      compareFields(actual[key], wanted[key], `${field}.${key}`);
    }
    return;
  }
  assert.fail(`mismatch: ${field}`);
}

function compare() {
  put(path.join(dir, 'cases.json'), cases);
  clearRepoFamilyCaches();
  const before = snapshot();
  const run = spawnSync(
    'cargo',
    [
      'test',
      '--manifest-path',
      'rust/Cargo.toml',
      '--locked',
      '-p',
      'braid-core',
      '--test',
      'reader',
      '--',
      '--ignored',
      '--exact',
      'parity',
      '--nocapture',
    ],
    {
      cwd: ROOT_DIR,
      env: { ...original, P3_READER_FIXTURE: path.basename(dir) },
      encoding: 'utf8',
      windowsHide: true,
      timeout: 120000,
      maxBuffer: 8388608,
    }
  );
  if (run.status !== 0) throw new Error(`Rust probe failed: ${run.stderr}`);
  const actual = run.stdout
    .split(/\r?\n/u)
    .filter((l) => l.startsWith('P3 '))
    .map((l) => JSON.parse(l.slice(3)));
  assert.equal(actual.length, cases.length);
  for (const [i, value] of actual.entries()) {
    compareFields(value, expected[i], `case ${i}: ${cases[i].op} ${cases[i].target ?? ''}`);
  }
  assert.deepEqual(snapshot(), before, 'the reader must not modify any fixture');
  assert.ok(!fs.existsSync(path.join(dir, 'empty-home')));
  console.log(`P3-01: ${actual.length} cases, 0 differences, 0 writes, 0 empty trajectories`);
}

try {
  for (const name of [
    'GIT_DIR',
    'GIT_WORK_TREE',
    'GIT_COMMON_DIR',
    'GIT_CEILING_DIRECTORIES',
    'BRAID_CONFIG',
    'BRAID_CONFIG_DIR',
    'BRAID_DSH_ISOLATE_SESSIONS',
    'GROK_HOME',
    'CLAUDE_CONFIG_DIR',
  ]) {
    delete process.env[name];
  }
  Object.assign(process.env, {
    USERPROFILE: user,
    HOME: user,
    BRAID_HOME: home,
    DSH_HOME: path.join(user, '.dsh'),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
  });
  assert.equal(os.homedir(), user);
  for (const id of AGENT_IDS) process.env[AGENT_SPECS[id].binary.envVar] = FAKE_FILES[id];
  workspaceCases();
  inspectionCases();
  configCases();
  await modelCases();
  compare();
} finally {
  clearRepoFamilyCaches();
  assert.equal(path.dirname(dir), fs.realpathSync.native(tmp));
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
