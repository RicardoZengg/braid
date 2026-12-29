import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  DEFAULT_SEND_TIMEOUT,
  DEFAULT_SEND_WAIT_TIMEOUT,
  DEFAULT_WAIT_TIMEOUT,
  durationToMs,
  isUnlimitedTimeout,
  parseFiniteTimeout,
  parseValidSendTimeout,
  parseWaitTimeoutOverride,
  resolveCompositeWaitBudgetMs,
  resolveSendBudgetMs,
  resolveWaitBudgetMs,
} from '../../src/cli-args.mjs';
import { applyConfigPatch } from '../../src/config-patch.mjs';
import { BUILTIN_CONFIG } from '../../src/config-defaults.mjs';
import { waitForSingleJob } from '../../src/commands/lifecycle.mjs';
import { agyDriver } from '../../src/drivers/agy.mjs';
import { dshDriver } from '../../src/drivers/dsh.mjs';
import { timeoutRecovery } from '../../src/job-diagnostics.mjs';
import { loadState, updateJob, updateState, workspaceStateDir } from '../../src/job-store.mjs';
import { runStreaming } from '../../src/stream-worker.mjs';
import { runProbeCommand } from '../../src/process-tree.mjs';
import { FAKE_FILES } from '../helpers/paths.mjs';
import { runBraidInHome, withTempWorkspace } from '../helpers/sidebar.mjs';
import { rmTree } from '../helpers/windows.mjs';

const FAKE_DSH = FAKE_FILES.dsh;

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeJob(tmp, name) {
  return {
    id: name,
    events_file: path.join(tmp, `${name}.events.jsonl`),
    progress_file: path.join(tmp, `${name}.progress.json`),
  };
}

function streamOptions(tmp, name, extra = {}) {
  return {
    driver: dshDriver,
    binary: process.execPath,
    args: [],
    cwd: tmp,
    job: makeJob(tmp, name),
    budget: null,
    signal: new AbortController().signal,
    update() {},
    conversation() {},
    ...extra,
  };
}

const readJob = (repo, id) => (loadState(repo).jobs || []).find((job) => job.id === id);

test('timeout policy: none is not a duration, and send/wait budgets stay decoupled', () => {
  assert.ok(Number.isNaN(durationToMs('none')));
  assert.equal(isUnlimitedTimeout('  NONE '), true);
  assert.equal(isUnlimitedTimeout('30m'), false);
  assert.equal(isUnlimitedTimeout(undefined), false);

  assert.equal(DEFAULT_SEND_TIMEOUT, 'none');
  assert.equal(DEFAULT_SEND_WAIT_TIMEOUT, '20m');
  assert.equal(DEFAULT_WAIT_TIMEOUT, '100s');

  assert.equal(resolveSendBudgetMs('none'), null);
  assert.equal(resolveSendBudgetMs('30m'), durationToMs('30m'));
  assert.ok(Number.isNaN(resolveSendBudgetMs('bogus')));

  // `none` waits one fixed collection window; a finite worker keeps timeout + teardown grace.
  assert.equal(resolveWaitBudgetMs('none'), durationToMs('20m'));
  assert.equal(resolveWaitBudgetMs('none', 5_000), durationToMs('20m'));
  assert.equal(resolveWaitBudgetMs('30m', 30_000), durationToMs('30m') + 30_000);

  assert.equal(parseFiniteTimeout('30m', '2m'), '30m');
  assert.equal(parseFiniteTimeout(undefined, '2m'), '2m');
  for (const bad of ['none', 'NONE', '0', '-5s', '4h', 'bogus']) {
    assert.throws(() => parseFiniteTimeout(bad, '2m'), /timeout/u, `${bad} must be rejected`);
  }
  assert.throws(() => parseFiniteTimeout('none', '2m'), /not allowed here/u);
  assert.throws(() => parseFiniteTimeout('4h', '2m'), /exceeds maximum/u);
});

test('parseValidSendTimeout accepts none and rejects pseudo-unlimited values', () => {
  assert.equal(parseValidSendTimeout('none'), 'none');
  assert.equal(parseValidSendTimeout('NONE'), 'none');
  assert.equal(parseValidSendTimeout('  None  '), 'none');
  assert.equal(parseValidSendTimeout('30m'), '30m');
  assert.equal(parseValidSendTimeout('120m'), '120m');
  assert.equal(parseValidSendTimeout(undefined), 'none');

  for (const bad of ['0', 'unlimited', '-5s', 'bogus']) {
    assert.throws(() => parseValidSendTimeout(bad), /invalid timeout/u, `${bad} must be rejected`);
  }
  assert.throws(() => parseValidSendTimeout('121m'), /exceeds maximum/u);
  assert.throws(
    () => parseValidSendTimeout('0'),
    /invalid timeout "0" \(examples: none, 10m, 60m, 300s\)/u
  );
});

test('config patch validates send and ask timeouts separately and normalizes none', () => {
  assert.equal(BUILTIN_CONFIG.timeouts.send, 'none');
  assert.equal(BUILTIN_CONFIG.timeouts.ask, '2m');

  assert.equal(applyConfigPatch({}, { timeouts: { send: 'none' } }).timeouts.send, 'none');
  assert.equal(applyConfigPatch({}, { timeouts: { send: 'NONE' } }).timeouts.send, 'none');
  assert.equal(applyConfigPatch({}, { timeouts: { send: '30m' } }).timeouts.send, '30m');
  assert.equal(applyConfigPatch({}, { timeouts: { ask: '45s' } }).timeouts.ask, '45s');

  for (const bad of ['0', '4h', 'unlimited']) {
    assert.throws(
      () => applyConfigPatch({}, { timeouts: { send: bad } }),
      /invalid timeouts\.send/u,
      `send ${bad} must be rejected`
    );
  }
  for (const bad of ['none', 'NONE', '0', '4h']) {
    assert.throws(
      () => applyConfigPatch({}, { timeouts: { ask: bad } }),
      /invalid timeouts\.ask/u,
      `ask ${bad} must be rejected`
    );
  }
});

test('agy omits --print-timeout for none and keeps it for finite durations', () => {
  const base = { kind: 'send', prompt: 'go', model: 'gemini-4-neon-medium', workspace: '/repo' };
  const unlimited = agyDriver.buildInvocation({ ...base, timeout: 'none' });
  assert.equal(unlimited.args.includes('--print-timeout'), false);
  assert.equal(unlimited.args.includes('none'), false);

  const upper = agyDriver.buildInvocation({ ...base, timeout: 'NONE' });
  assert.equal(upper.args.includes('--print-timeout'), false);

  const omitted = agyDriver.buildInvocation(base);
  assert.equal(omitted.args.includes('--print-timeout'), false);

  const finite = agyDriver.buildInvocation({ ...base, timeout: '5m' });
  assert.equal(finite.args[finite.args.indexOf('--print-timeout') + 1], '5m');
});

test('ask, flow and wait reject --timeout none while send accepts it', async () => {
  await withTempWorkspace(async ({ repo, home }) => {
    const flowFile = path.join(repo, 'noop-flow.mjs');
    fs.writeFileSync(flowFile, 'export default async () => ({ ok: true });\n');
    const env = { DSH_BIN: FAKE_DSH };

    const askRes = runBraidInHome(['ask', '--to', 'dsh', '--timeout', 'none', '--prompt', 'ping'], {
      cwd: repo,
      home,
      env,
    });
    assert.equal(askRes.code, 1, askRes.stdout);
    assert.match(askRes.stderr, /--timeout "none"/u);

    const flowRes = runBraidInHome(['flow', flowFile, '--timeout', 'none', '--prompt', 'go'], {
      cwd: repo,
      home,
      env,
    });
    assert.equal(flowRes.code, 1, flowRes.stdout);
    assert.match(flowRes.stderr, /--timeout "none"/u);

    const waitRes = runBraidInHome(['wait', '--timeout', 'none'], { cwd: repo, home, env });
    assert.equal(waitRes.code, 1, waitRes.stdout);
    assert.match(waitRes.stderr, /--timeout "none"/u);
  });
});

test('timeoutRecovery doubles a finite wall clock and stops at the ceiling', () => {
  const finite = timeoutRecovery({
    id: 'job-finite',
    target: 'codex',
    reason: 'hard_timeout',
    timeout: '20m',
    conversation_id: 'conv-finite',
  });
  assert.equal(finite.suggested_timeout, '40m');
  assert.equal(finite.at_timeout_ceiling, false);
  assert.match(finite.continue, /--timeout 40m/u);
  assert.match(finite.restart, /--timeout 40m/u);
  assert.doesNotMatch(finite.note, /--timeout none/u);

  const ceiling = timeoutRecovery({
    id: 'job-ceiling',
    target: 'codex',
    reason: 'hard_timeout',
    timeout: '120m',
    conversation_id: 'conv-ceiling',
  });
  assert.equal(ceiling.suggested_timeout, '120m');
  assert.equal(ceiling.at_timeout_ceiling, true);
  assert.match(ceiling.note, /--timeout none/u);
});

test('timeoutRecovery never doubles an unlimited worker or a native response timeout', () => {
  const unlimited = timeoutRecovery({
    id: 'job-none',
    target: 'agy',
    reason: 'hard_timeout',
    timeout: 'none',
    conversation_id: 'conv-none',
  });
  assert.equal(unlimited.suggested_timeout, null);
  assert.equal(unlimited.at_timeout_ceiling, false);
  assert.doesNotMatch(unlimited.continue, /--timeout/u);
  assert.doesNotMatch(unlimited.restart, /--timeout/u);
  assert.match(unlimited.note, /driver/u);

  const native = timeoutRecovery({
    id: 'job-native',
    target: 'agy',
    reason: 'response_timeout',
    timeout: 'none',
  });
  assert.equal(native.suggested_timeout, null);
  assert.equal(native.at_timeout_ceiling, false);
  assert.equal(native.continue, null);
  assert.doesNotMatch(native.restart, /NaN|null/u);
  assert.match(native.note, /native|driver/u);
});

test('timeoutRecovery keeps a finite flow budget and falls back to the ceiling', () => {
  const flow = timeoutRecovery({
    id: 'flow-finite',
    target: 'flow',
    reason: 'hard_timeout',
    timeout: '30m',
    flow_specifier: 'review',
  });
  assert.equal(flow.suggested_timeout, '60m');
  assert.equal(flow.continue, null);
  assert.match(flow.rerun, /braid flow review --timeout 60m/u);

  const fallback = timeoutRecovery({
    id: 'flow-no-timeout',
    target: 'flow',
    reason: 'hard_timeout',
    flow_specifier: 'review',
  });
  assert.equal(fallback.suggested_timeout, '120m');
  assert.equal(fallback.at_timeout_ceiling, true);
  assert.doesNotMatch(fallback.rerun, /NaN|null/u);
});

test('agy treats a native terminal error as a completed turn and keeps the error', () => {
  const session = agyDriver.createStreamSession();
  assert.equal(session.isTurnCompleted(), false);
  session.acceptEvent({ event: 'result', result: { status: 'ERROR', error: 'native boom' } });
  assert.equal(session.isTurnCompleted(), true);
  const finalized = session.finalize(0);
  assert.equal(finalized.payload, null);
  assert.match(finalized.streamFailure, /native boom/u);
});

test(
  'none worker streams past a short wall-clock window and records no hard deadline',
  { timeout: 60_000 },
  async () => {
    await withTempWorkspace(async ({ repo, home }) => {
      const env = { DSH_BIN: FAKE_DSH, FAKE_DSH_DELAY_MS: '600' };
      const sent = runBraidInHome(['send', '--to', 'dsh', '--json', '--prompt', 'none run'], {
        cwd: repo,
        home,
        env,
      });
      assert.equal(sent.code, 0, sent.stderr);
      const info = JSON.parse(sent.stdout);
      assert.equal(info.timeout, 'none');

      const waited = runBraidInHome(['wait', info.job_id, '--timeout', '30s'], {
        cwd: repo,
        home,
        env,
      });
      assert.equal(waited.code, 0, waited.stdout);

      const job = readJob(repo, info.job_id);
      assert.equal(job.status, 'done');
      assert.equal(job.hard_deadline_at, null);
      assert.equal(Number.isNaN(Date.parse(job.started_at)), false);
    });
  }
);

test(
  'post-completion grace cleans up a lingering target and still delivers the answer',
  { timeout: 30_000 },
  async () => {
    const tmp = makeTempDir('braid-none-grace-');
    try {
      const options = streamOptions(tmp, 'grace-done', {
        args: [
          '-e',
          'process.stdout.write(JSON.stringify({type:"final",sessionId:"s-grace",' +
            'text:"delivered answer"})+"\\n"); setInterval(()=>{}, 10000);',
        ],
        postCompletionGraceMs: 150,
      });
      const result = await runStreaming(options);
      assert.equal(result.payload.response, 'delivered answer');
      assert.match(result.stderr, /lingered after delivering its final response/u);
      assert.ok(
        result.observationWarnings.some((w) => /lingered after delivering/u.test(w)),
        'the cleanup warning must be surfaced on the job'
      );
    } finally {
      rmTree(tmp);
    }
  }
);

test(
  'post-completion grace never rewrites a native terminal error into done',
  { timeout: 30_000 },
  async () => {
    const tmp = makeTempDir('braid-none-grace-err-');
    try {
      const options = streamOptions(tmp, 'grace-error', {
        args: [
          '-e',
          'process.stdout.write(JSON.stringify({type:"final",sessionId:"s-err",' +
            'reason:{kind:"error",error:{message:"native boom"}}})+"\\n");' +
            ' setInterval(()=>{}, 10000);',
        ],
        postCompletionGraceMs: 150,
      });
      await assert.rejects(
        () => runStreaming(options),
        (err) => err?.reason === 'target_error' && /native boom/u.test(err.message)
      );
    } finally {
      rmTree(tmp);
    }
  }
);

test(
  'post-completion grace without a complete response still fails as missing_result',
  { timeout: 30_000 },
  async () => {
    const tmp = makeTempDir('braid-none-grace-empty-');
    try {
      const options = streamOptions(tmp, 'grace-empty', {
        args: [
          '-e',
          'process.stdout.write(JSON.stringify({type:"final",sessionId:"s-empty"})+"\\n");' +
            ' setInterval(()=>{}, 10000);',
        ],
        postCompletionGraceMs: 150,
      });
      await assert.rejects(
        () => runStreaming(options),
        (err) => err?.reason === 'missing_result'
      );
    } finally {
      rmTree(tmp);
    }
  }
);

test(
  '07-2 P01: a slow probe never blocks streaming, timers or cancellation',
  {
    timeout: 30_000,
  },
  async (t) => {
    const tmp = makeTempDir('braid-probe-lag-');
    const controller = new AbortController();
    const started = performance.now();
    const times = {};
    const stamp = (key) => {
      times[key] = Math.round(performance.now() - started);
    };
    const updates = [];
    const samples = [];
    let stopped;
    let timer;
    let cancel;
    try {
      const options = streamOptions(tmp, 'slow-probe', {
        args: [
          '-e',
          'console.log(JSON.stringify({type:"text",sessionId:"s-slow",text:"working"}));' +
            'setInterval(()=>{}, 10000);',
        ],
        budget: 15_000,
        signal: controller.signal,
        conversation: () => stamp('event'),
        update: (fields) => updates.push(fields),
        async processProbe(options) {
          samples.push(options.priority);
          if (options.priority === 'cleanup') {
            stamp('cleanup');
            return [];
          }
          stamp('start');
          timer = setTimeout(() => stamp('timer'), 100);
          cancel = setTimeout(() => {
            stamp('cancel');
            controller.abort();
          }, 5_200);
          stopped = await runProbeCommand(
            process.execPath,
            ['-e', 'setTimeout(()=>console.log("late"), 12000)'],
            options
          );
          stamp('exit');
          // Simulate a late successful read from a provider that ignored the abort.
          return [
            {
              pid: updates[0].target_pid,
              parent: process.pid,
              born: updates[0].execution_started_at,
            },
          ];
        },
      });
      await assert.rejects(runStreaming(options), (error) => error.reason === 'canceled');
      stamp('done');
      t.diagnostic(JSON.stringify(times));
      assert.ok(times.cancel - times.start >= 5000);
      assert.ok(times.event < times.cancel && times.timer < times.cancel);
      assert.ok(times.cancel <= times.exit && times.exit <= times.cleanup);
      assert.deepEqual(samples, ['normal', 'cleanup']);
      assert.equal(stopped.status, 'canceled');
      assert.equal(stopped.exit_confirmed, true);
      assert.ok(updates.every((fields) => !fields.target_identity));
      assert.equal(updates[0].target_identity, null);
    } finally {
      clearTimeout(timer);
      clearTimeout(cancel);
      rmTree(tmp);
    }
  }
);

test('07-2 P06: cleanup must recheck even when a normal snapshot is available', async () => {
  const tmp = makeTempDir('braid-probe-fresh-');
  const controller = new AbortController();
  const priorities = [];
  let pid;
  let born;
  let cleanupDeadline;
  try {
    const options = streamOptions(tmp, 'fresh-probe', {
      args: ['-e', 'setInterval(()=>{}, 10000);'],
      budget: 10_000,
      signal: controller.signal,
      update(fields) {
        pid = fields.target_pid;
        born = fields.execution_started_at;
        if (fields.target_identity) controller.abort();
      },
      processProbe({ priority, deadlineAt }) {
        priorities.push(priority);
        if (priority === 'cleanup') {
          cleanupDeadline = deadlineAt;
          return { status: 'failure', reason: 'access_denied', source: 'cim', rows: [] };
        }
        return [{ pid, parent: process.pid, born }];
      },
    });
    await assert.rejects(runStreaming(options), (error) => error.reason === 'canceled');
    assert.deepEqual(priorities, ['normal', 'cleanup']);
    assert.ok(Number.isFinite(cleanupDeadline));
    const progress = JSON.parse(fs.readFileSync(options.job.progress_file, 'utf8'));
    assert.equal(progress.warnings.filter((w) => w.includes('access_denied')).length, 1);
  } finally {
    rmTree(tmp);
  }
});

function lifecycleFixture(t) {
  const tmp = makeTempDir('braid-lifecycle-');
  t.after(() => rmTree(tmp));
  const updates = [];
  const signals = [];
  const controller = new AbortController();
  const child = Object.assign(new EventEmitter(), {
    pid: 90127,
    exitCode: null,
    signalCode: null,
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    unref() {},
    kill(signal) {
      signals.push(signal);
      return true;
    },
    exit(close = true) {
      child.exitCode = 0;
      child.emit('exit', 0, null);
      if (close) child.emit('close', 0, null);
    },
  });
  const row = () => ({
    pid: child.pid,
    parent: process.pid,
    born: updates[0].execution_started_at,
  });
  const options = streamOptions(tmp, 'controlled', {
    budget: 2000,
    cleanupTimeoutMs: 150,
    signal: controller.signal,
    spawnChild: () => child,
    update: (fields) => updates.push(fields),
    processProbe: () => [row()],
  });
  const final = () => child.stdout.write('{"type":"final","text":"delivered","sessionId":"s"}\n');
  return { options, child, controller, updates, signals, row, final };
}

test('07-3: retry identity after a failed sample, exit and abort share cleanup', async (t) => {
  const { options, child, controller, updates, signals, row, final } = lifecycleFixture(t);
  options.platform = 'win32';
  const samples = [];
  const observed = [];
  options.observeOwner = (rows) => observed.push(rows);
  options.processProbe = ({ priority }) => {
    samples.push(priority);
    if (samples.length === 1) throw new Error('transient');
    return [row()];
  };
  const run = runStreaming(options);
  setImmediate(() => {
    final();
    setImmediate(() => {
      child.exit();
      controller.abort();
    });
  });
  await assert.rejects(run, { reason: 'canceled' });
  assert.deepEqual(samples, ['normal', 'normal', 'cleanup']);
  assert.deepEqual(observed, [[row()]], 'only successful tracking samples reach the owner guard');
  assert.deepEqual(signals, []);
  assert.deepEqual(
    updates.filter((u) => u.target_identity).map((u) => u.target_identity),
    [row()]
  );
  assert.equal(updates.at(-1).tree_cleanup.confirmed, true);
  const { execution_started_at, hard_deadline_at } = updates[0];
  assert.equal(Date.parse(hard_deadline_at) - Date.parse(execution_started_at), options.budget);
});

test('07-3: an already canceled signal uses the handle without a normal probe', async (t) => {
  const { options, controller, updates, signals, row, child } = lifecycleFixture(t);
  controller.abort();
  const probes = [];
  options.processProbe = ({ priority }) => {
    probes.push(priority);
    return [row()];
  };
  child.kill = (signal) => {
    signals.push(signal);
    child.exit();
  };
  await assert.rejects(runStreaming(options), { reason: 'canceled' });
  assert.deepEqual(probes, ['cleanup']);
  assert.deepEqual(signals, ['SIGTERM']);
  assert.ok(updates.every((u) => !u.target_identity));
  assert.equal(updates.at(-1).tree_cleanup.confirmed, true);
});

test('07-3: pipe errors survive a failed cleanup write and stop only once', async (t) => {
  const { options, child, signals, updates } = lifecycleFixture(t);
  const original = new Error('original pipe error');
  options.update = (fields) => {
    if (fields.tree_cleanup?.confirmed) throw new Error('cleanup write failed');
    updates.push(fields);
  };
  child.kill = (signal) => {
    signals.push(signal);
    child.exit();
  };
  const run = runStreaming(options);
  child.stdout.emit('error', original);
  await assert.rejects(run, (error) => error === original && error.reason === 'stream_error');
  assert.deepEqual(signals, ['SIGTERM']);
});

test('07-3: a stuck probe and non-exiting handle share one finite budget', async (t) => {
  const { options, controller, updates, signals, row, child } = lifecycleFixture(t);
  let release;
  let probes = 0;
  options.processProbe = () => {
    probes++;
    return new Promise((resolve) => {
      release = resolve;
    });
  };
  const started = performance.now();
  const run = runStreaming(options);
  controller.abort();
  await assert.rejects(run, { reason: 'canceled' });
  assert.ok(performance.now() - started < 1500);
  assert.deepEqual(signals, ['SIGKILL']);
  assert.equal(probes, 1);
  assert.equal(child.stdout.destroyed, true);
  assert.equal(updates.at(-1).tree_cleanup.reason, 'cleanup_timeout');
  release([row()]);
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(updates.every((fields) => !fields.target_identity));
});

test('07-3: early exit cannot adopt a replacement or its inherited pipes', async (t) => {
  const { options, child, signals, updates, final, row } = lifecycleFixture(t);
  options.processProbe = ({ priority }) => {
    if (priority === 'normal') {
      final();
      child.exit(false);
    }
    return [row()];
  };
  const result = await runStreaming(options);
  assert.equal(result.payload.response, 'delivered');
  assert.ok(updates.every((fields) => !fields.target_identity));
  assert.equal(updates.at(-1).tree_cleanup.reason, 'inherited_pipes');
  assert.equal(child.stderr.destroyed, true);
  assert.deepEqual(signals, []);
});

test('07-3: failed cleanup preserves a completed answer without claiming success', async (t) => {
  const { options, child, signals, updates, final, row } = lifecycleFixture(t);
  options.postCompletionGraceMs = 0;
  options.processProbe = ({ priority }) => {
    if (priority === 'cleanup') throw new Error('denied');
    return [row()];
  };
  child.kill = (signal) => {
    signals.push(signal);
    child.exit();
  };
  const run = runStreaming(options);
  final();
  const result = await run;
  assert.deepEqual(signals, ['SIGKILL']);
  assert.equal(result.payload.response, 'delivered');
  assert.match(result.stderr, /cleanup unconfirmed/u);
  assert.doesNotMatch(result.stderr, /cleaned up process tree/u);
  assert.equal(updates.at(-1).tree_cleanup.reason, 'probe_failed');
});

test('mid-turn narration never arms the post-completion grace', { timeout: 30_000 }, async () => {
  const tmp = makeTempDir('braid-none-narration-');
  try {
    const options = streamOptions(tmp, 'narration', {
      args: [
        '-e',
        'process.stdout.write(JSON.stringify({type:"text",sessionId:"s-narr",' +
          'text:"Working..."})+"\\n");' +
          ' setTimeout(()=>process.stdout.write(JSON.stringify({type:"final",' +
          'sessionId:"s-narr",text:"late final"})+"\\n"), 1200);',
      ],
      postCompletionGraceMs: 600,
    });
    const result = await runStreaming(options);
    assert.equal(result.payload.response, 'late final');
    assert.doesNotMatch(result.stderr, /lingered/u);
  } finally {
    rmTree(tmp);
  }
});

test(
  'explicit finite --timeout still fires hard_timeout (attention 5 / error 3)',
  { timeout: 90_000 },
  async () => {
    await withTempWorkspace(async ({ repo, home }) => {
      const env = { DSH_BIN: FAKE_DSH, FAKE_DSH_DELAY_MS: '8000' };
      const sent = runBraidInHome(
        ['send', '--to', 'dsh', '--timeout', '400ms', '--json', '--prompt', 'slow task'],
        { cwd: repo, home, env }
      );
      assert.equal(sent.code, 0, sent.stderr);
      const withConv = JSON.parse(sent.stdout);
      assert.equal(withConv.timeout, '400ms');
      const waited = runBraidInHome(['wait', withConv.job_id, '--timeout', '30s'], {
        cwd: repo,
        home,
        env,
      });
      assert.equal(waited.code, 5, waited.stdout);

      // A target that never reports a conversation id cannot be resumed: exit 3, not 5.
      const silent = path.join(repo, 'silent-hang.mjs');
      fs.writeFileSync(silent, 'setInterval(() => {}, 10_000);\n');
      const silentEnv = { DSH_BIN: silent };
      const sent2 = runBraidInHome(
        ['send', '--to', 'dsh', '--timeout', '400ms', '--json', '--prompt', 'silent task'],
        { cwd: repo, home, env: silentEnv }
      );
      assert.equal(sent2.code, 0, sent2.stderr);
      const waited2 = runBraidInHome(
        ['wait', JSON.parse(sent2.stdout).job_id, '--timeout', '30s'],
        { cwd: repo, home, env: silentEnv }
      );
      assert.equal(waited2.code, 3, waited2.stdout);
    });
  }
);

test(
  'an expired wait budget leaves the background none worker alive for a later wait',
  { timeout: 60_000 },
  async () => {
    await withTempWorkspace(async ({ repo, home }) => {
      const env = { DSH_BIN: FAKE_DSH, FAKE_DSH_DELAY_MS: '1500' };
      const sent = runBraidInHome(['send', '--to', 'dsh', '--json', '--prompt', 'long run'], {
        cwd: repo,
        home,
        env,
      });
      assert.equal(sent.code, 0, sent.stderr);
      const { job_id: jobId } = JSON.parse(sent.stdout);

      const expired = runBraidInHome(['wait', jobId, '--timeout', '250ms'], {
        cwd: repo,
        home,
        env,
      });
      assert.equal(expired.code, 2, expired.stdout);
      assert.equal(readJob(repo, jobId).status, 'running');

      const collected = runBraidInHome(['wait', jobId, '--timeout', '30s'], {
        cwd: repo,
        home,
        env,
      });
      assert.equal(collected.code, 0, collected.stdout);
      assert.equal(readJob(repo, jobId).status, 'done');
    });
  }
);

test('composite --wait has no fixed ceiling for a timeout=none worker', () => {
  assert.equal(resolveCompositeWaitBudgetMs('none'), Infinity);
  assert.equal(resolveCompositeWaitBudgetMs('NONE', null), Infinity);
  assert.equal(resolveCompositeWaitBudgetMs('30m'), durationToMs('30m') + 30_000);
  assert.equal(resolveCompositeWaitBudgetMs('30m', 5_000, 30_000), 5_000);

  assert.equal(parseWaitTimeoutOverride('none'), Infinity);
  assert.equal(parseWaitTimeoutOverride('250ms'), 250);
  assert.throws(() => parseWaitTimeoutOverride('bogus'), /invalid --wait-timeout/u);
  assert.throws(() => parseWaitTimeoutOverride('0'), /invalid --wait-timeout/u);

  // Standalone wait and MCP wait keep the fixed 20m collection window.
  assert.equal(resolveWaitBudgetMs('none'), durationToMs(DEFAULT_SEND_WAIT_TIMEOUT));
});

test(
  'send --wait --timeout none waits to the terminal state instead of truncating',
  { timeout: 60_000 },
  async () => {
    await withTempWorkspace(async ({ repo, home }) => {
      const env = { DSH_BIN: FAKE_DSH, FAKE_DSH_DELAY_MS: '600' };
      const sent = runBraidInHome(
        ['send', '--to', 'dsh', '--wait', '--timeout', 'none', '--prompt', 'wait to done'],
        { cwd: repo, home, env }
      );
      assert.equal(sent.code, 0, sent.stdout + sent.stderr);
      const jobs = loadState(repo).jobs || [];
      assert.equal(jobs.length, 1);
      assert.equal(jobs[0].status, 'done');
    });
  }
);

test(
  '--wait-timeout caps the composite wait while the worker keeps running',
  { timeout: 90_000 },
  async () => {
    await withTempWorkspace(async ({ repo, home }) => {
      const env = { DSH_BIN: FAKE_DSH, FAKE_DSH_DELAY_MS: '2500' };
      const sent = runBraidInHome(
        [
          'send',
          '--to',
          'dsh',
          '--wait',
          '--timeout',
          'none',
          '--wait-timeout',
          '250ms',
          '--prompt',
          'capped wait',
        ],
        { cwd: repo, home, env }
      );
      assert.equal(sent.code, 2, sent.stdout + sent.stderr);
      const jobs = loadState(repo).jobs || [];
      assert.equal(jobs.length, 1);
      const jobId = jobs[0].id;
      assert.equal(readJob(repo, jobId).status, 'running');

      // The standalone wait window is unchanged: it still collects the abandoned worker.
      const collected = runBraidInHome(['wait', jobId, '--timeout', '30s'], {
        cwd: repo,
        home,
        env,
      });
      assert.equal(collected.code, 0, collected.stdout);
      assert.equal(readJob(repo, jobId).status, 'done');
    });
  }
);

test(
  'invalid --wait-timeout is rejected before launching any job',
  { timeout: 30_000 },
  async () => {
    await withTempWorkspace(async ({ repo, home }) => {
      const sent = runBraidInHome(
        ['send', '--to', 'dsh', '--wait', '--wait-timeout', 'bogus', '--prompt', 'bad wait'],
        { cwd: repo, home, env: { DSH_BIN: FAKE_DSH } }
      );
      assert.equal(sent.code, 1, sent.stdout + sent.stderr);
      assert.match(sent.stdout + sent.stderr, /invalid --wait-timeout/u);
      assert.equal((loadState(repo).jobs || []).length, 0);
    });
  }
);

const flushStream = () => new Promise((resolve) => setImmediate(resolve));

function trackingFixture(t, overrides = {}) {
  const fixture = lifecycleFixture(t);
  const { child, options, row, signals } = fixture;
  const { timers } = t.mock;
  // Node 20.6 的 MockTimers 只接受 API 数组，尚不能替换 Date。
  const apis = ['setTimeout', 'setInterval'];
  let now = Date.now();
  if (timers.setTime) timers.enable({ apis: [...apis, 'Date'], now });
  else {
    timers.enable(apis);
    t.mock.method(Date, 'now', () => now);
  }
  const tick = async (ms) => {
    now += ms;
    timers.tick(ms);
    await flushStream();
  };
  const samples = [];
  let watcher;
  child.kill = (signal) => {
    signals.push(signal);
    child.exit();
  };
  Object.assign(options, {
    platform: 'win32',
    budget: null,
    processProbe({ priority }) {
      samples.push(priority);
      return [row()];
    },
    watchProcessStarts(callbacks) {
      watcher = callbacks;
      callbacks.onReady();
    },
    ...overrides,
  });
  return {
    ...fixture,
    samples,
    tick,
    watcher: () => watcher,
    send: (event) => child.stdout.write(JSON.stringify(event) + '\n'),
    progress: () => JSON.parse(fs.readFileSync(options.job.progress_file, 'utf8')),
  };
}

for (const kind of ['silent', 'thinking', 'text', 'reconnect']) {
  test(`07-4 P01: 30s ${kind} keeps progress checks without steady tree probes`, async (t) => {
    const { options, samples, tick, watcher, send, progress, updates, controller } =
      trackingFixture(t, { stallTimeout: 10_000 });
    const run = runStreaming(options);
    await tick(0);
    assert.equal(updates[0].hard_deadline_at, null);
    for (let n = 0; n < 6; n++) {
      if (kind !== 'silent') send({ type: kind, text: 'working' });
      await tick(5000);
    }
    assert.deepEqual(samples, ['normal']);
    const snapshot = progress();
    if (kind === 'text') assert.equal(snapshot.latest_text.text.includes('working'), true);
    else {
      assert.equal(snapshot.live_state, 'stalled');
      assert.equal(snapshot.last_progress_at, null);
      assert.equal(snapshot.warnings.filter((w) => w.includes('advisory stall')).length, 1);
    }
    controller.abort();
    await assert.rejects(run, { reason: 'canceled' });
    assert.deepEqual(samples, ['normal', 'cleanup']);
    assert.equal(watcher().signal.aborted, true);
  });
}

for (const textCount of [1, 500]) {
  test(`07-4 P02: one delayed tool batch with ${textCount} text events`, async (t) => {
    const { options, send, samples, tick, watcher, controller } = trackingFixture(t);
    const run = runStreaming(options);
    send({ type: 'tool_result', id: 'result-only', output: 'ok' });
    await tick(500);
    assert.deepEqual(samples, ['normal']);
    const call = (id) => send({ type: 'tool_call', id, name: 'shell' });
    call('one');
    await tick(150);
    for (let i = 0; i < textCount; i++) send({ type: 'text', text: '.' });
    call('two');
    watcher().onStart();
    assert.deepEqual(samples, ['normal']);
    await tick(100);
    assert.deepEqual(samples, ['normal', 'normal']);
    call('two');
    await tick(500);
    assert.equal(samples.length, 2);
    call('three');
    controller.abort();
    await assert.rejects(run, { reason: 'canceled' });
    watcher().onStart();
    await tick(5000);
    assert.deepEqual(samples, ['normal', 'normal', 'cleanup']);
  });
}

test('07-4 P01: long tool retains its own stall threshold and finite hard deadline', async (t) => {
  const { options, tick, send, samples, progress } = trackingFixture(t, {
    stallTimeout: 1000,
    budget: 31_000,
  });
  const run = runStreaming(options);
  send({ type: 'tool_call', id: 'build', name: 'shell' });
  await tick(250);
  await tick(29_750);
  assert.equal(progress().live_state, 'tool_running');
  assert.deepEqual(samples, ['normal', 'normal']);
  const done = assert.rejects(run, { reason: 'hard_timeout' });
  await tick(1000);
  await done;
  assert.deepEqual(samples, ['normal', 'normal', 'cleanup']);
});

test('07-4 P01: terminal state alone arms grace and one sample', async (t) => {
  const { options, tick, send, final, samples, signals } = trackingFixture(t, {
    postCompletionGraceMs: 400,
  });
  const session = dshDriver.createStreamSession({});
  options.driver = {
    ...dshDriver,
    createStreamSession: () => ({
      ...session,
      acceptEvent: (event) => !session.acceptEvent(event),
    }),
  };
  const run = runStreaming(options);
  send({ type: 'thinking' });
  await tick(500);
  assert.deepEqual(samples, ['normal']);
  send({ type: 'tool_call', id: 'pending', name: 'shell' });
  final();
  await tick(200);
  final();
  await tick(199);
  assert.deepEqual(samples, ['normal', 'normal']);
  assert.deepEqual(signals, []);
  await tick(1);
  assert.equal((await run).payload.response, 'delivered');
  assert.deepEqual(samples, ['normal', 'normal', 'cleanup']);
});

test('07-4 P06: cancellation preempts queued terminal work and discards late data', async (t) => {
  const { options, tick, send, final, row, samples, controller, updates } = trackingFixture(t);
  const probe = options.processProbe;
  let release;
  options.processProbe = (request) => {
    const rows = probe(request);
    if (request.priority === 'cleanup') return rows;
    if (samples.length === 1) return [];
    return new Promise((resolve) => {
      release = () => {
        assert.equal(request.signal.aborted, true);
        resolve([row()]);
      };
    });
  };
  const run = runStreaming(options);
  send({ type: 'tool_call', id: 'tool', name: 'shell' });
  await tick(0);
  await tick(250);
  final();
  controller.abort();
  release();
  await assert.rejects(run, { reason: 'canceled' });
  assert.deepEqual(samples, ['normal', 'normal', 'cleanup']);
  assert.ok(updates.every((update) => !update.target_identity));
});

test('07-4 P01: native errors remain failures after the terminal grace', async (t) => {
  const { options, samples, send, tick } = trackingFixture(t, { postCompletionGraceMs: 200 });
  const done = assert.rejects(runStreaming(options), { reason: 'target_error', message: 'boom' });
  send({ type: 'error', message: 'boom' });
  await tick(0);
  await tick(200);
  await done;
  assert.deepEqual(samples, ['normal', 'normal', 'cleanup']);
});

test('07-4 P03: subscribe late, recover on loss, and ignore stale hints', async (t) => {
  let watcher;
  const { options, tick, samples, controller } = trackingFixture(t, {
    watchProcessStarts(callbacks) {
      watcher = callbacks;
    },
  });
  const run = runStreaming(options);
  await tick(0);
  await tick(5000);
  assert.equal(samples.length, 2);
  watcher.onReady();
  await tick(0);
  await tick(5000);
  assert.equal(samples.length, 3);
  watcher.onStart();
  watcher.onLoss();
  watcher.onReady();
  watcher.onStart();
  await tick(0);
  await tick(5000);
  assert.equal(samples.length, 5);
  controller.abort();
  await assert.rejects(run, { reason: 'canceled' });
  assert.equal(watcher.signal.aborted, true);
});

test('07-4 P03: an early watcher exit restores the fallback only once', async (t) => {
  let end;
  const { options, tick, samples, controller } = trackingFixture(t, {
    watchProcessStarts({ onReady }) {
      onReady();
      return new Promise((resolve) => {
        end = resolve;
      });
    },
  });
  const run = runStreaming(options);
  await tick(0);
  end();
  await tick(0);
  await tick(5000);
  controller.abort();
  await assert.rejects(run, { reason: 'canceled' });
  assert.deepEqual(samples, ['normal', 'normal', 'normal', 'cleanup']);
});

test('07-4 P01: POSIX retains its one-second tracking without Windows triggers', async (t) => {
  const { options, samples, send, tick, watcher, final, child } = trackingFixture(t, {
    platform: 'linux',
  });
  const run = runStreaming(options);
  send({ type: 'tool_call', id: 'tool', name: 'shell' });
  await tick(0);
  await tick(1000);
  await tick(1000);
  final();
  await tick(0);
  child.exit();
  await run;
  assert.equal(watcher(), undefined);
  assert.deepEqual(samples, ['normal', 'normal', 'normal', 'cleanup']);
});

for (const mode of ['unavailable', 'denied', 'notification', 'tool']) {
  test(`07-4 P03: reclaim the silent leaf after a root crash (${mode})`, async (t) => {
    const { options, row, child, watcher, tick, send, updates } = trackingFixture(t);
    if (mode === 'unavailable') delete options.watchProcessStarts;
    if (mode === 'denied') {
      options.watchProcessStarts = async () => {
        throw new Error('AccessDenied');
      };
    }
    const start = Date.now();
    const middle = child.pid + 1;
    const leaf = child.pid + 2;
    const born = (ms) => new Date(start + ms).toISOString();
    const samples = [];
    const sent = [];
    let alive = true;
    t.mock.method(process, 'kill', (pid, signal) => {
      if (signal !== 0) {
        sent.push([pid, signal]);
        if (pid === leaf) alive = false;
      }
      if (pid === leaf && alive) return true;
      throw Object.assign(new Error('gone'), { code: 'ESRCH' });
    });
    // 进程生存窗口独立于取表。通知不提供 PID 或身份，清理时只有 L 仍在。
    options.processProbe = ({ priority }) => {
      const ms = Date.now() - start;
      samples.push([priority, ms]);
      const rows = ms < 13_600 ? [row()] : [];
      if (ms >= 3900 && ms < 12_500)
        rows.push({ pid: middle, parent: child.pid, born: born(3900) });
      if (ms >= 4100 && alive) rows.push({ pid: leaf, parent: middle, born: born(4100) });
      return rows;
    };
    const run = runStreaming(options);
    await tick(0);
    await tick(3900);
    if (mode === 'notification') watcher().onStart();
    if (mode === 'tool') send({ type: 'tool_call', id: 'one', name: 'shell' });
    await tick(250);
    await tick(850);
    await tick(5000);
    await tick(2500);
    await tick(1100);
    child.exitCode = 1;
    child.emit('exit', 1, null);
    child.emit('close', 1, null);
    await assert.rejects(run, { reason: 'target_error' });
    assert.deepEqual(sent, [[leaf, 'SIGTERM']]);
    assert.equal(updates.at(-1).tree_cleanup.confirmed, true);
    const times = mode === 'tool' || mode === 'notification' ? [0, 4150] : [0, 5000, 10_000];
    assert.deepEqual(samples, [...times.map((ms) => ['normal', ms]), ['cleanup', 13_600]]);
  });
}

test('waitForSingleJob waits for state.json commit while worker is alive', async () => {
  await withTempWorkspace(async ({ repo }) => {
    const dir = workspaceStateDir(repo);
    const jobsDir = path.join(dir, 'jobs');
    fs.mkdirSync(jobsDir, { recursive: true });
    const id = 'wait-commit-race-1';
    const resultFile = path.join(jobsDir, `${id}.result.md`);
    const specFile = path.join(jobsDir, `${id}.spec.json`);
    fs.writeFileSync(specFile, JSON.stringify({ id, target: 'dsh' }));
    fs.writeFileSync(resultFile, 'Status: DONE\ncommitted\n');
    fs.writeFileSync(`${resultFile}.status.json`, JSON.stringify({ status: 'done' }));
    updateState((state) => {
      state.jobs.push({
        id,
        target: 'dsh',
        status: 'running',
        pid: process.pid,
        started_at: new Date().toISOString(),
        spec_file: specFile,
        result_file: resultFile,
        log_file: path.join(jobsDir, `${id}.log`),
        progress_file: path.join(jobsDir, `${id}.progress.json`),
      });
    }, repo);

    let committed = false;
    const origWrite = process.stdout.write;
    const prevCode = process.exitCode;
    let out = '';
    process.stdout.write = (chunk) => {
      out += String(chunk);
      return true;
    };
    const commitTimer = setTimeout(() => {
      committed = true;
      updateJob(id, { status: 'done', finished_at: new Date().toISOString() }, repo);
    }, 120);
    try {
      await waitForSingleJob(id, { root: repo, budget: 5000, pollMs: 40 });
      assert.equal(committed, true, 'wait must not settle before live worker commits state.json');
      assert.equal(readJob(repo, id)?.status, 'done');
      assert.equal(process.exitCode, 0);
      assert.match(out, /committed/u);
    } finally {
      clearTimeout(commitTimer);
      process.stdout.write = origWrite;
      process.exitCode = prevCode;
    }
  });
});
