import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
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
import { FAKE_FILES } from '../helpers/paths.mjs';
import { runBraidInHome, withTempWorkspace } from '../helpers/sidebar.mjs';
import { loadState } from '../helpers/state.mjs';

const FAKE_DSH = FAKE_FILES.dsh;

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
