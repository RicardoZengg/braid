import test from 'node:test';
import assert from 'node:assert/strict';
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
import { agyDriver } from '../../src/drivers/agy.mjs';
import { dshDriver } from '../../src/drivers/dsh.mjs';
import { timeoutRecovery } from '../../src/job-diagnostics.mjs';
import { loadState } from '../../src/job-store.mjs';
import { runStreaming } from '../../src/stream-worker.mjs';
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

test('mid-turn narration never arms the post-completion grace', { timeout: 30_000 }, async () => {
  const tmp = makeTempDir('braid-none-narration-');
  try {
    const options = streamOptions(tmp, 'narration', {
      args: [
        '-e',
        'process.stdout.write(JSON.stringify({type:"text",sessionId:"s-narr",' +
          'text:"Working..."})+"\\n");' +
          ' setTimeout(()=>process.stdout.write(JSON.stringify({type:"final",' +
          'sessionId:"s-narr",text:"late final"})+"\\n"), 400);',
      ],
      postCompletionGraceMs: 150,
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
