// Compare the JS readers and the Rust integration-test probe on the same fixed facts.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { basename, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { FAKE_FILES, ROOT_DIR } from '../../tests/helpers/paths.mjs';
import { AGENT_SPECS } from '../../src/agent-registry.mjs';
import { BUILTIN_CONFIG, workspaceTrajectoryDir } from '../../src/config.mjs';
import { computeContextWatermark } from '../../src/context-window.mjs';
import { callbackRetryReason, callbackTargetFingerprint } from '../../src/job-callbacks.mjs';
import {
  diagnosticPacket,
  readObservation,
  readTerminalObservation,
} from '../../src/job-diagnostics.mjs';
import { jobStatusOutcome } from '../../src/job-status.mjs';
import { hasCurrentResult, inspectJob } from '../../src/job-store.mjs';
import { boundSnapshot, createActivityTracker, progressHealth } from '../../src/observation.mjs';
import {
  classifyStallSignal,
  derivePendingDecision,
  findWaitEarlyExit,
  parseDecisionBlock,
  resolveStallThresholdMs,
} from '../../src/pending-decision.mjs';
import { recoveryEvidence, recoverySummary } from '../../src/recovery.mjs';
import { evaluateRoute } from '../../src/routing.mjs';
import { createStuckDetector } from '../../src/stuck-detector.mjs';

const tmp = join(ROOT_DIR, 'rust', 'target', 'tmp');
fs.mkdirSync(tmp, { recursive: true });
const dir = fs.mkdtempSync(join(tmp, 'braid-p3-'));
const cwd = join(dir, 'workspace');
const home = join(dir, 'home');
const RealDate = Date;
const at = '2026-12-30T00:00:00.000Z';
const now = Date.parse(at) + 300_000;
const observed = new Date(now).toISOString();
let clock = now;
const cases = [];
const expected = [];
const wire = (value) => JSON.parse(JSON.stringify(value));

function add(op, input, value) {
  cases.push(wire({ op, ...input }));
  expected.push(wire(value));
}

function routes() {
  const specs = Object.fromEntries(
    Object.entries(AGENT_SPECS).map(([id, { defaults, capabilities }]) => [
      id,
      { defaults, capabilities: { ...capabilities, readonly: id !== 'grok' } },
    ])
  );
  const targetOrder = Object.keys(specs);
  const workspaceKey = basename(workspaceTrajectoryDir(cwd)).slice(-16);
  const sessions = { session: { count: 2 }, [`workspace:${workspaceKey}:cli`]: { count: 1 } };
  const auto = { mode: 'auto_safe', autoSafeScenarios: ['default'] };
  function route(routing, params = {}, extra = {}) {
    const request = { cwd, ...params };
    const facts = {
      cwd,
      now,
      workspaceKey,
      targetOrder,
      env: extra.env || {},
      agentSpecs: specs,
      available: extra.available || targetOrder,
      isGitRepo: extra.git ?? true,
      routingState: { sessions, cooldowns: extra.cooldowns || {} },
      config: {
        mappings: BUILTIN_CONFIG.mappings,
        defaults: BUILTIN_CONFIG.defaults,
        ...extra.config,
        routing,
      },
    };
    const before = wire(facts.routingState);
    const result = evaluateRoute(request, {
      ...facts,
      resolveBinary: (id) => facts.available.includes(id),
    });
    assert.deepEqual(facts.routingState, before);
    add('route', { request, facts }, result);
  }
  route({});
  route({ mode: 'off', activeProfile: 'p', profiles: { p: auto } });
  route({ ...auto, scenarios: { default: { mode: 'off' } } });
  route(auto, { sessionId: 'session', callerHost: 'antigravity' });
  route(auto, { depth: 0 }, { env: { BRAID_ROUTING_DEPTH: '1' } });
  route(auto, { depth: '90071992547409999' });
  route(auto, {}, { env: { ANTIGRAVITY_CONVERSATION_ID: 'session' } });
  route({ ...auto, maxAutoDelegatesPerSession: 0 });
  route({ mode: 'auto_safe' }, { worktree: true }, { git: false });
  route({ ...auto, candidates: ['grok', 'codex'] }, {}, { git: false });
  route({ ...auto, candidates: ['grok'] }, { isolation: 'any' }, { git: false });
  route({ ...auto, candidates: ['grok'] }, { requireReadonly: true });
  route(auto, { requireReadonly: true, requireWorktree: true }, { git: false });
  route(auto, { prompt: `sample sk-${'x'.repeat(24)}` });
  route({ denyPaths: ['private'] }, { files: ['a/../private/file'] });
  route({ denyPaths: ['private'] }, { files: ['private-sibling/file'] });
  route({ denyPaths: ['//HOST/path'] }, { files: ['\\\\host\\path\\file'] });
  route(
    {
      activeProfile: 'p',
      profiles: { p: { ...auto, denyPatterns: ['Secret'] } },
      denyPatterns: ['stop'],
    },
    { prompt: 'STOP secret' }
  );
  route({ activeProfile: 'safe', profiles: { safe: { ...auto, candidates: ['DSH', 'dsh'] } } });
  route(
    {
      scenarios: {
        audit: {
          candidates: ['missing', 'claude', 'agy', 'codex', 'grok'],
          allow: ['agy', 'codex', 'grok'],
          deny: ['claude'],
          requireIsolation: 'any',
          useAskModel: true,
          effort: 'high',
          mode: 'auto_safe',
        },
      },
    },
    { scenario: 'audit', callerHost: 'codex-cli', isolation: 'worktree' },
    { available: ['agy', 'grok'], config: { agents: { claude: { enabled: false } } } }
  );
  route(auto, { effort: 'max', model: 'claude-opus-5-5' });
  route(auto, { effort: 'xhigh', model: 'gemini-4-carbon' });
  route(auto, {}, { config: { defaults: { agy: { model: 'gemini-4-neon', effort: 'bad' } } } });
  for (const until of [now, now + 1]) {
    const cooldowns = { 'codex::': { cooled_until: until } };
    for (const mode of ['suggest', 'auto_safe']) {
      route({ ...auto, mode, candidates: ['codex'] }, { model: 'inherit' }, { cooldowns });
    }
  }
  const cooldowns = { 'agy::gemini-4-neon-high': { cooled_until: now + 2000 } };
  const config = { mappings: { agy: { fast: 'gemini-4-neon-medium' } } };
  route(auto, { model: 'fast', effort: 'high' }, { cooldowns, config });
  route(
    { ...auto, cooldown: { enabled: false } },
    { model: 'fast', effort: 'high' },
    {
      cooldowns,
      config,
    }
  );
}

function tracker(events) {
  const t = createActivityTracker();
  const d = createStuckDetector();
  for (const e of events) {
    clock = Date.parse(e.at);
    if (e.op === 'tool') {
      t.upsertActivity(e);
      d.recordToolCompletion({ ...e, inputPreview: e.input, outputPreview: e.output });
    } else if (e.op === 'text') t.updateText(e);
    else if (e.op === 'phase') t.setPhase(e.phase);
    else if (e.op === 'state') t.setLiveState(e.state, e);
    else if (e.op === 'usage') t.setUsage(e.usage);
    else if (e.op === 'reconnect') t.setReconnecting(e.attempt, e.detail);
    else if (e.op === 'file') t.recordTouchedFile(e.path);
    else if (e.op === 'clearStalled') t.clearStalled();
    else t.touch();
  }
  clock = now;
  const snapshot = t.snapshot();
  if (events.every((e) => e.op === 'tool' && e.status !== 'running')) {
    assert.deepEqual(snapshot.stuck_notice, d.snapshot());
  }
  add('activity', { events }, snapshot);
  return snapshot;
}

function signals() {
  const job = { id: 'sample', started_at: at, effort: 'high' };
  for (const state of ['thinking', 'reconnecting', 'tool_running', 'stalled', 'waiting_approval']) {
    for (const ms of [0, 179999, 270000, 600000, 900000, 1200000]) {
      const snapshot = {
        live_state: state,
        last_event_at: observed,
        last_progress_at: new Date(now - ms).toISOString(),
        reconnect_attempt: ms ? 1 : 3,
      };
      const effectiveStallMs = resolveStallThresholdMs({ effort: job.effort });
      const facts = {
        observed_at: observed,
        stall_ms: effectiveStallMs,
        os_probe: { alive: ms !== 179999, cpu_delta_ms: 0 },
      };
      const signal = classifyStallSignal({
        job,
        snapshot,
        effectiveStallMs,
        now,
        osProbe: facts.os_probe,
      });
      const input = { job, snapshot, facts };
      add('signal', input, signal);
      add('health', input, progressHealth(job, snapshot, now));
      for (const ownsWorker of [true, false]) {
        const s = { ...snapshot, stall_signal: signal };
        add(
          'early',
          { job, snapshot: s, facts: { observed_at: observed, owns_worker: ownsWorker } },
          findWaitEarlyExit(job, s, { now, ownsWorker })
        );
      }
    }
  }
  for (const stallTimeout of [null, 'none', 0, '5.5m', '25m', 'bad']) {
    for (const env of [{}, { BRAID_STALL_WARN_MS: '123' }]) {
      const observedStepIntervalsMs = [1, 0, 1000, 200000, 900000];
      add(
        'threshold',
        {
          job: { effort: 'max', stall_timeout: stallTimeout },
          snapshot: { step_intervals_ms: observedStepIntervalsMs },
          facts: { env },
        },
        resolveStallThresholdMs({ stallTimeout, effort: 'max', observedStepIntervalsMs, env })
      );
    }
  }
  for (const inner of [
    'missing',
    '{"kind":"plan|option","summary":"bad"}',
    JSON.stringify({ kind: 'plan', summary: '好'.repeat(350), options: [{ label: 'a' }, 'b'] }),
  ]) {
    const text = `<braid-decision>${inner}</braid-decision>`;
    for (const strict of [true, false]) {
      add('parse', { text, strict }, parseDecisionBlock(text, { strict }));
    }
    const snapshot = { latest_text: { text } };
    add('pending', { job, snapshot }, derivePendingDecision(job, snapshot));
  }
}

function contexts() {
  for (const [target, model] of [
    ['agy', 'gemini'],
    ['agy', 'claude'],
    ['codex', 'gpt-6'],
    ['codex', 'gpt-5.10'],
    ['codex', 'o3'],
    ['codex', 'other'],
    ['claude', 'opus[1m]'],
    ['dsh', 'deepseek-v4'],
    ['dsh', 'other'],
    ['grok', 'test'],
    ['other', 'unknown'],
  ]) {
    for (const usage of [
      null,
      { inputTokens: 400000, cachedTokens: 30 },
      { input_tokens: 23, cached_input_tokens: 50, is_cumulative: true },
      {
        context_usage: {
          input_tokens: 500,
          cache_creation_input_tokens: 5,
          cache_read_input_tokens: 20,
        },
      },
      { context_window_limit: 100, context_usage: { input_tokens: 90, cached_tokens: 40 } },
      { total_tokens: 200, input_tokens: 0 },
    ]) {
      const input = { target, model, usage };
      add('context', input, computeContextWatermark(input));
    }
  }
  const officialContext = {
    used_tokens: 80,
    cached_tokens: 90,
    limit_tokens: 100,
    source: 'probe',
  };
  const input = { target: 'codex', model: 'gpt-6', usage: { input_tokens: 3 }, officialContext };
  add('context', input, computeContextWatermark(input));
}

function bounds() {
  const base = { job_id: 'j', target: 'agy', status: 'running' };
  const check = (snapshot) => add('bound', { snapshot }, boundSnapshot(snapshot));
  const n = 8191 - Buffer.byteLength(JSON.stringify({ ...base, latest_text: '' }));
  for (const size of [n - 1, n, n + 1]) check({ ...base, latest_text: 'a'.repeat(size) });
  const options = Array(6).fill('界'.repeat(160));
  for (const size of [0, 3000, 4500, 5800, 7000, 7800, 8000, 8100, 9000]) {
    const padding = 'p'.repeat(size);
    check({
      ...base,
      padding,
      recent_activities: ['old'.repeat(1600), 'recent'],
      latest_text: '字'.repeat(500),
      active_tool: { name: 'tool', summary: '🎯'.repeat(300) },
    });
    check({
      ...base,
      padding,
      pending_decision: { summary: '好'.repeat(300), options },
      stall_signal: { kind: 'waiting_tool', evidence: 'note'.repeat(100) },
    });
  }
  for (const count of [20, 40, 70, 150]) {
    check({
      ...base,
      warnings: Array(count).fill('🤖'.repeat(200)),
      details: { result: 'x'.repeat(800) },
    });
  }
}

function jobs() {
  const trajectory = workspaceTrajectoryDir(cwd);
  fs.mkdirSync(trajectory, { recursive: true });
  const stateFile = join(trajectory, 'state.json');
  let index = 0;
  const base = {
    id: 'sample',
    target: 'codex',
    status: 'running',
    pid: 42,
    started_at: at,
    cwd,
    readonly: false,
    permissions: 'restricted',
    model: 'gpt-6',
    effort: 'high',
    conversation_id: 's1',
  };
  function sample(fields = {}, evidence = {}, state = 'matched') {
    const path = join(dir, `case-${index++}`);
    const job = {
      ...base,
      result_file: `${path}.out`,
      spec_file: `${path}.spec`,
      progress_file: `${path}.progress`,
      log_file: `${path}.log`,
      ...fields,
    };
    const worker_check = { state, reason: 'fixed', checked_at: observed };
    const facts = { observed_at: observed, worker_check, ...evidence };
    const probe = () => worker_check;
    const input = { job, facts };
    if (facts.progress) fs.writeFileSync(job.progress_file, JSON.stringify(facts.progress));
    if (facts.result_exists) fs.writeFileSync(job.result_file, facts.result_tail || '');
    if (facts.log_bytes != null) fs.writeFileSync(job.log_file, Buffer.alloc(facts.log_bytes));
    if ('final' in facts)
      fs.writeFileSync(
        `${job.result_file}.status.json`,
        facts.final ? JSON.stringify(facts.final) : '{'
      );
    if (facts.cancel_marker) fs.writeFileSync(`${job.spec_file}.cancel`, facts.cancel_marker);
    const original = JSON.stringify({ jobs: [job] });
    fs.writeFileSync(stateFile, original);
    const view = inspectJob(job, probe);
    const record = { ...job, ...view };
    add('view', input, view);
    add('result', input, hasCurrentResult(record));
    for (const compact of [true, false]) {
      const result = jobStatusOutcome(cwd, job.id, compact ? 'compact' : 'cli', probe);
      add('status', { ...input, compact }, JSON.parse(result.text));
    }
    add('diagnostics', input, diagnosticPacket(job, view));
    const snapshot =
      view.status === 'running'
        ? readObservation(job, view)
        : readTerminalObservation(record, view.status);
    add('observe', input, snapshot);
    const item = {
      ...record,
      worker_state: record.worker_check?.state,
      workflow_phase: job.workflow?.phase,
    };
    item.recovery = recoverySummary(job, item);
    const evidenceView = recoveryEvidence(job, item, undefined, [], probe, null, null);
    add('recovery', input, evidenceView);
    assert.equal(fs.readFileSync(stateFile, 'utf8'), original);
  }
  for (const state of ['matched', 'unknown', 'reused', 'exited']) sample({}, {}, state);
  sample({ pid: null, spec_file: null }, { result_exists: true }, 'unknown');
  sample({}, { cancel_marker: observed }, 'exited');
  sample({}, { final: { status: 'error', reason: 'launch_error', finished_at: observed } });
  sample(
    { status: 'error', target_pid: 43, reason: 'hard_timeout', timeout: '30m' },
    { log_bytes: 33 }
  );
  sample({ status: 'attention', reason: 'response_timeout', timeout: 'none' }, { log_bytes: 0 });
  sample({ status: 'canceled', reason: 'canceled', workspace_delta: ['file'] });
  sample({ status: 'crashed', readonly: true, target_pid: 44 });
  const block = '<braid-decision>{"kind":"option","summary":"Choose"}</braid-decision>';
  sample({ status: 'done' }, { result_exists: true, result_tail: block });
  const flow = {
    target: 'flow',
    workflow: { execution_seq: 2, phase: 'waiting_approval', waiting_stage: 'gate' },
    execution_started_at: observed,
  };
  for (const state of ['matched', 'exited']) {
    for (const execution_seq of [1, 2]) {
      sample(
        flow,
        {
          final: { status: 'done', execution_seq },
          result_exists: true,
          progress: { live_state: 'thinking', execution_seq },
          cancel_marker: at,
        },
        state
      );
    }
  }
  for (const final of [
    undefined,
    null,
    { status: 'error' },
    { status: 'done', execution_seq: 2 },
  ]) {
    sample(
      { target: 'flow', status: 'done', workflow: { phase: 'done' } },
      { result_exists: true, ...(final === undefined ? {} : { final }) }
    );
  }
  sample(
    { ...flow, status: 'done', workflow: { execution_seq: 2, phase: 'done' } },
    { result_exists: true, result_tail: block }
  );
  sample({
    ...flow,
    status: 'attention',
    reason: 'blocked',
    workflow: { gate_blocked: { reason: 'missing' } },
  });
  sample({
    ...flow,
    status: 'error',
    reason: 'hard_timeout',
    flow_specifier: 'two words',
    timeout: '120m',
  });
  const callback_receipts = [
    { kind: 'command', status: 'failed' },
    { kind: 'webhook', status: 'failed', execution_seq: 2, outcome_unknown: true },
  ];
  sample({ ...flow, status: 'attention', reason: 'waiting_approval', callback_receipts });
  sample(
    {},
    {
      progress: {
        live_state: 'waiting_approval',
        latest_text: { text: 'Confirm?' },
        recent_activities: [{ input_preview: '--password example' }],
        active_tool: { summary: 'secret=demo' },
      },
    }
  );
  sample(
    {},
    {
      progress: {
        live_state: 'thinking',
        last_progress_at: at,
        last_event_at: observed,
        warnings: Array(140).fill('水'.repeat(100)),
        latest_text: { text: '🎯'.repeat(3000) },
      },
    }
  );
  const events = [
    { op: 'phase', phase: 'thinking', at },
    { op: 'usage', usage: { inputTokens: 1200, outputTokens: 25, cachedTokens: 300 }, at },
    { op: 'tool', tool: 'shell', status: 'running', input: 'cargo test', key: 't', at },
    { op: 'state', state: 'stalled', at: observed },
    { op: 'clearStalled', at: observed },
    { op: 'reconnect', attempt: 3, detail: 'retry', at: observed },
  ];
  sample({}, { progress: tracker(events) });
  sample(
    {},
    {
      progress: tracker([
        ...events,
        { op: 'file', path: 'one', at: observed },
        { op: 'text', text: block.slice(0, 8), key: 2, at: observed },
        { op: 'text', delta: true, status: 'done', text: block.slice(8), key: 2, at: observed },
      ]),
    }
  );
  for (const mode of ['error', 'repeat', 'ping', 'unique', 'duplicate', 'missing']) {
    const calls = Array.from({ length: 7 }, (_, i) => ({
      op: 'tool',
      at,
      tool: 'read',
      status: mode === 'error' ? 'error' : 'done',
      key: mode === 'duplicate' ? 0 : i,
      input: mode === 'ping' ? i % 2 : mode === 'unique' ? 'a'.repeat(240) + i : 'path',
      output: mode === 'missing' ? undefined : 'same',
    }));
    const progress = tracker(calls);
    progress.stall_signal = classifyStallSignal({ job: base, snapshot: progress, now });
    add(
      'signal',
      { job: base, snapshot: progress, facts: { observed_at: observed } },
      progress.stall_signal
    );
    sample({}, { progress });
  }
}

function retries() {
  const command = 'demo';
  const target_fingerprint = callbackTargetFingerprint('command', command);
  const config = { callbacks: { command } };
  const facts = { callbacks: { fingerprints: { command: target_fingerprint } } };
  for (const patch of [
    {},
    { status: 'unknown' },
    { status: 'pending' },
    { status: 'delivered' },
    { outcome_unknown: true },
    { event: 'error' },
    { execution_seq: 1 },
    { target_fingerprint: null },
  ]) {
    const receipt = {
      kind: 'command',
      execution_seq: 2,
      status: 'failed',
      attempt_id: 'a',
      target_fingerprint,
      ...patch,
    };
    const job = {
      id: 'j',
      status: 'done',
      workflow: { execution_seq: 2 },
      callback_receipts: [receipt],
    };
    for (const attempt of ['a', 'b']) {
      add(
        'retry',
        { job, facts, kind: 'command', attempt },
        callbackRetryReason(job, config, 'command', { expectedAttemptId: attempt })
      );
    }
  }
}

function compare() {
  fs.writeFileSync(join(dir, 'cases.json'), JSON.stringify(cases));
  const args = [
    'test',
    '--manifest-path',
    'rust/Cargo.toml',
    '--locked',
    '-p',
    'braid-core',
    '--test',
    'observation',
    '--',
    '--ignored',
    '--exact',
    'parity',
    '--nocapture',
  ];
  const output = execFileSync('cargo', args, {
    cwd: ROOT_DIR,
    encoding: 'utf8',
    windowsHide: true,
    env: { ...process.env, P3_OBSERVATION_DIR: basename(dir) },
    maxBuffer: 32 * 1024 * 1024,
  });
  const actual = output
    .split(/\r?\n/)
    .filter((line) => line.startsWith('P3 '))
    .map((line) => JSON.parse(line.slice(3)));
  assert.equal(actual.length, cases.length);
  let maxBytes = 0;
  const counts = {};
  for (const [i, { op }] of cases.entries()) {
    counts[op] = (counts[op] || 0) + 1;
    if (op === 'observe' || op === 'bound') {
      for (const v of [expected[i], actual[i]]) {
        const size = Buffer.byteLength(JSON.stringify(v) + '\n');
        maxBytes = Math.max(maxBytes, size);
        assert.ok(size <= 8192);
      }
    }
    if (!isDeepStrictEqual(actual[i], expected[i])) {
      const keys = Object.keys({ ...expected[i], ...actual[i] }).filter(
        (k) => !isDeepStrictEqual(actual[i]?.[k], expected[i]?.[k])
      );
      throw new Error(`case ${i} ${op} #${counts[op]} differs: ${keys.join(', ')}`);
    }
  }
  console.log(
    JSON.stringify({ cases: cases.length, counts, differences: 0, maxBytesWithLF: maxBytes })
  );
}

try {
  process.env.BRAID_HOME = home;
  process.env.BRAID_CONFIG_DIR = home;
  delete process.env.BRAID_STALL_WARN_MS;
  delete process.env.BRAID_TOOL_STALL_WARN_MS;
  for (const [id, file] of Object.entries(FAKE_FILES))
    process.env[`${id.toUpperCase()}_BIN`] = file;
  fs.mkdirSync(join(cwd, '.git'), { recursive: true });
  globalThis.Date = class extends RealDate {
    constructor(...args) {
      super(...(args.length ? args : [clock]));
    }
    static now() {
      return clock;
    }
  };
  routes();
  signals();
  contexts();
  bounds();
  jobs();
  retries();
  globalThis.Date = RealDate;
  compare();
} finally {
  globalThis.Date = RealDate;
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
}
