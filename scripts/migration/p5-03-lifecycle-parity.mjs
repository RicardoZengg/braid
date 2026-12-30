import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as cli from '../../src/cli-args.mjs';
import { encodeDuration } from '../../src/core-contract.mjs';
import {
  buildBatchEarlyExitSummary,
  buildBatchRunningSummary,
  collectUniqueWaitIds,
  computeBatchExitCode,
  findEarlyExitTrigger,
} from '../../src/batch-wait.mjs';
import {
  cancelAndWait,
  selectDescendants,
  terminateVerifiedWorker,
} from '../../src/commands/cancel-tree.mjs';
import { createWorkerProbe } from '../../src/process-tree.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const target = path.join(root, 'rust', 'target');
const base = path.join(target, 'tmp');
mkdirSync(base, { recursive: true });
const dir = mkdtempSync(path.join(base, 'p503-'));
const file = path.join(dir, 'cases.json');
const state = path.join(dir, 'state.json');
const inputs = [
  null,
  '',
  '  ',
  'none',
  '  NoNe ',
  '0',
  '0s',
  '0ms',
  '1',
  '001.250',
  '0.0005s',
  '0.49ms',
  '0.5ms',
  '1.5 MS',
  '250ms',
  ' 100s ',
  '2m',
  '20m',
  '120m',
  '2H',
  '7200001ms',
  '121m',
  '4h',
  '1.25\tM',
  '\uFEFF1s',
  '.5',
  '1.',
  '1.2.3',
  '1e3',
  '-1s',
  '+5',
  '∞',
  'Infinity',
  'NaN',
  'never',
  '10d',
  '９s',
  '9007199254740992ms',
  0,
  1,
  0.5,
  250,
  7200000,
  7200001,
  -1,
];

function attempt(fn) {
  try {
    return fn();
  } catch {
    return null;
  }
}

function matrix(raw) {
  const duration = cli.durationToMs(raw);
  const encode = (value) => attempt(() => encodeDuration(value));
  const worker = (value) => encode(cli.resolveSendBudgetMs(value) ?? Infinity);
  const finite = (fallback) =>
    attempt(() => encode(cli.durationToMs(cli.parseFiniteTimeout(raw, fallback))));
  const wait = (fallback) => encode(cli.durationToMs(raw === '' ? fallback : (raw ?? fallback)));
  return {
    duration: Number.isFinite(duration) ? duration : null,
    unlimited: cli.isUnlimitedTimeout(raw),
    finite: attempt(() => cli.parseFiniteTimeout(raw, '2m')),
    send: attempt(() => cli.parseValidSendTimeout(raw)),
    stall: attempt(() => cli.parseOptionalStallTimeout(raw)),
    override: attempt(() => encodeDuration(cli.parseWaitTimeoutOverride(raw))),
    worker: worker(raw),
    collection: encode(cli.resolveWaitBudgetMs(raw)),
    custom: encode(cli.resolveWaitBudgetMs(raw, 5000)),
    composite: encode(cli.resolveCompositeWaitBudgetMs(raw)),
    explicit: encode(cli.resolveCompositeWaitBudgetMs(raw, 250)),
    infinite: encode(cli.resolveCompositeWaitBudgetMs(raw, Infinity)),
    scenarios: [
      finite(cli.DEFAULT_ASK_TIMEOUT),
      finite(cli.DEFAULT_FLOW_TIMEOUT),
      attempt(() => worker(cli.parseValidSendTimeout(raw))),
      wait(cli.DEFAULT_WAIT_TIMEOUT),
      wait('20m'),
    ],
  };
}

function fixtures() {
  const rows = new Map();
  function add(id, status, snapshot, extra) {
    const job = { id, target: 'fake', status, ...extra };
    if (status === 'running') job.pid = process.pid;
    if (snapshot) {
      job.progress_file = path.join(dir, `progress-${rows.size}.json`);
      writeFileSync(job.progress_file, JSON.stringify(snapshot));
    }
    rows.set(id, { job, status, snapshot });
  }
  const statuses = Object.keys(cli.JOB_EXIT_CODES);
  for (const status of statuses) add(status, status);
  add('approval', 'running', null, { workflow: { phase: 'waiting_approval' } });
  add('stalled', 'running', {
    live_state: 'stalled',
    stall_signal: { kind: 'slow_thinking', severity: 'warning' },
  });
  add('loop', 'running', { stuck_notice: { pattern: 'repeat' } });
  add('slow', 'running', {
    live_state: 'stalled',
    stall_signal: { kind: 'waiting_tool', severity: 'advisory' },
  });
  const decisions = ['one', 'two', 'three', 'four'];
  for (const id of decisions) {
    add(id, 'running', {
      phase: 'active',
      pending_decision: { kind: 'plan', summary: '选'.repeat(200), options: ['甲'.repeat(90)] },
    });
  }
  add('delivery', 'done', null, {
    started_at: '2026-01-01T00:00:00.000Z',
    finished_at: '2026-01-01T00:00:02.500Z',
    callback_receipts: [{ kind: 'command', status: 'failed' }],
  });
  const batches = statuses.flatMap((a) => statuses.map((b) => ({ ids: [a, b] })));
  for (const fast of [true, false]) {
    for (const ids of [
      [' delivery ', '', 'running', 'delivery', 'running'],
      ['running', 'crashed', 'canceled', 'error'],
      ['attention', 'error', 'approval', 'running'],
      ['running', 'one', 'error'],
      ['one', 'running'],
      ['loop', 'stalled', ...decisions],
      ['stalled', 'slow'],
      ['slow', 'done'],
      decisions,
    ])
      batches.push({ ids, fast });
  }
  for (const [count, prefix] of [
    [60, 'a'],
    [130, 'b'],
    [100, '汉"'.repeat(40)],
  ]) {
    const ids = Array.from({ length: count }, (_, i) => `${prefix}-${i}`);
    for (const id of ids) add(id, 'done');
    batches.push({ ids: ['running', ...ids] });
  }
  writeFileSync(state, JSON.stringify({ jobs: [...rows.values()].map((e) => e.job) }));
  writeFileSync(file, JSON.stringify({ inputs, batches }));
  return { rows, batches };
}

function checkBatch(actual, { ids: raw, fast = false }, rows) {
  const ids = collectUniqueWaitIds({ id: raw[0], _: raw.slice(1) });
  const entries = ids.map((id) => rows.get(id));
  const code = computeBatchExitCode(entries.map((e) => e.status));
  const early = findEarlyExitTrigger(entries, fast);
  const running = entries.some((e) => e.status === 'running');
  const exit = early?.exitCode ?? (running ? 2 : code);
  let summary = null;
  if (running) {
    summary = early
      ? buildBatchEarlyExitSummary(entries, early)
      : buildBatchRunningSummary(entries);
    assert.ok(Buffer.byteLength(JSON.stringify(actual.summary)) + 1 <= 8192);
    // Only wall-clock instants differ. All elapsed fixtures are deterministic.
    summary.observed_at = new Date(actual.summary.observed_at).toISOString();
  }
  assert.deepEqual(actual, { ids, code, exit, early, summary });
}

function runRust() {
  const env = {
    ...process.env,
    TEMP: dir,
    TMP: dir,
    TMPDIR: dir,
    BRAID_HOME: dir,
    BRAID_CONFIG_DIR: dir,
    CARGO_TARGET_DIR: target,
    P503_CASES: file,
  };
  delete env.P503_SLEEPER;
  const result = spawnSync(
    'cargo',
    [
      'test',
      '--manifest-path',
      'rust/Cargo.toml',
      '--locked',
      '-p',
      'braid-core',
      '--test',
      'wait_cancel',
      '--',
      '--test-threads=1',
      '--nocapture',
    ],
    { cwd: root, windowsHide: true, encoding: 'utf8', timeout: 120_000, env }
  );
  if (result.error) throw result.error;
  assert.equal(result.status, 0, result.stderr + result.stdout.replace(/P503_PARITY=.*/gu, ''));
  const required = ['wakes_on_events', 'deadline_leaves', 'signal_is_opt_in', 'repeated_signal'];
  if (process.platform === 'win32') required.push('owner_query_failure');
  for (const name of required) {
    assert.match(result.stdout, new RegExp(`test ${name}\\w* \\.\\.\\. ok`, 'u'));
  }
  return (key) =>
    [...result.stdout.matchAll(new RegExp(`P503_${key}=(.+)`, 'gu'))].map((match) =>
      JSON.parse(match[1])
    );
}

async function checkCancellation(read) {
  const jobs = [
    { id: 'parent' },
    { id: 'leaf', parent_job_id: 'middle' },
    { id: 'middle', flow_id: 'parent' },
    { id: 'unrelated' },
  ];
  const children = selectDescendants(
    'parent',
    jobs.map((job) => ({ job }))
  );
  assert.deepEqual(read('TREE'), [['parent', ...children.map(({ job }) => job.id)]]);
  const pid = 12345;
  const signals = [];
  const probe = {
    platform: 'linux',
    kill: (_, signal) => {
      if (signal !== 0) signals.push(signal);
    },
    getProcessIdentity: () => ({ pid, born: '2026-01-01T00:00:00.000Z' }),
  };
  const rejected = ['2001-01-01T00:00:00.000Z', null].map((born) => {
    const job = { pid, worker_started_at: '2026-01-02T00:00:00Z', worker_identity: { pid, born } };
    terminateVerifiedWorker(job, probe);
    return `identity_${createWorkerProbe(probe)(job).state}`;
  });
  assert.deepEqual(signals, []);
  assert.deepEqual(read('REFUSED'), rejected);
  const tree = { confirmed: false, reason: 'job_exit_unconfirmed' };
  const bad = { id: 'bad', target: 'fake', status: 'canceled', tree_cleanup: tree };
  writeFileSync(state, JSON.stringify({ jobs: [bad] }));
  const response = await cancelAndWait('bad', null, {
    trajectoryDir: dir,
    expected: bad,
    probe: () => ({ state: 'exited' }),
    waitMs: 0,
  });
  assert.deepEqual(read('CLEANUP'), [{ ok: response.ok, reason: response.remaining[0].reason }]);
}

try {
  const { rows, batches } = fixtures();
  const before = readFileSync(state);
  const read = runRust();
  assert.deepEqual(readFileSync(state), before);
  const [actual] = read('PARITY');
  assert.equal(actual.grace, cli.DEFAULT_CANCEL_GRACE_MS);
  assert.equal(actual.budgets.length, inputs.length);
  inputs.forEach((raw, i) => assert.deepEqual(actual.budgets[i], matrix(raw), JSON.stringify(raw)));
  assert.equal(actual.batches.length, batches.length);
  batches.forEach((batch, i) => checkBatch(actual.batches[i], batch, rows));
  await checkCancellation(read);
  console.log(`P5-03: ${inputs.length} budgets, ${batches.length} batches, wait/cancel parity OK`);
} finally {
  rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
}
