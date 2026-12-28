import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { summarizeCallbackReceipts } from '../../src/board-cache.mjs';
import { BUILTIN_CONFIG } from '../../src/config-defaults.mjs';
import { loadEffectiveConfig, patchGlobalConfig } from '../../src/config.mjs';
import {
  buildCallbackPayload,
  callbackRetryReason,
  callbackTargetFingerprint,
  dispatchJobCallbacks,
  resolveCallbackEventName,
} from '../../src/job-callbacks.mjs';
import { executeControlAction } from '../../src/control-actions.mjs';
import { claimStagedFlowResume } from '../../src/flow/checkpoint.mjs';
import {
  loadState,
  recoverWorkerExit,
  updateJob,
  updateState,
  workspaceStateDir,
} from '../../src/job-store.mjs';
import { listWorkspaceBoard } from '../../src/sidebar-state.mjs';
import { recoveryTarget, runBraidInHome, withTempWorkspace } from '../helpers/sidebar.mjs';

const API_KEY = `sk-${'a'.repeat(32)}`;
const GITHUB_TOKEN = `ghp_${'b'.repeat(30)}`;

function makeJob(cwd, extra = {}) {
  const now = Date.now();
  return {
    id: 'codex-cb-1',
    target: 'codex',
    model: 'gpt-6.2-sol',
    effort: 'high',
    status: 'done',
    reason: null,
    cwd,
    started_at: new Date(now - 2000).toISOString(),
    finished_at: new Date(now).toISOString(),
    workspace_delta: ['M a.mjs', 'A b.mjs'],
    result_file: null,
    ...extra,
  };
}

const okFetch = (calls) => async (url, init) => {
  if (calls) calls.push({ url, init });
  return { ok: true, status: 200 };
};

test('callbacks defaults, layered merge, and patch validation', async () => {
  await withTempWorkspace(async ({ repo }) => {
    assert.deepEqual(BUILTIN_CONFIG.callbacks, {
      webhookUrl: null,
      command: null,
      events: ['done', 'error', 'attention', 'waiting_approval'],
      timeoutMs: 5000,
    });
    assert.equal(BUILTIN_CONFIG.dshReportReinject, false);

    const builtin = loadEffectiveConfig({ workspaceRoot: repo });
    assert.deepEqual(builtin.config.callbacks, BUILTIN_CONFIG.callbacks);
    assert.equal(builtin.config.dshReportReinject, false);

    fs.mkdirSync(path.join(repo, '.braid'), { recursive: true });
    fs.writeFileSync(
      path.join(repo, '.braid', 'config.json'),
      JSON.stringify({
        callbacks: { webhookUrl: 'https://hooks.example.test/braid', timeoutMs: 900 },
        dshReportReinject: true,
      })
    );
    const merged = loadEffectiveConfig({ workspaceRoot: repo });
    assert.equal(merged.config.callbacks.webhookUrl, 'https://hooks.example.test/braid');
    assert.equal(merged.config.callbacks.timeoutMs, 900);
    assert.equal(merged.config.callbacks.command, null);
    assert.deepEqual(merged.config.callbacks.events, BUILTIN_CONFIG.callbacks.events);
    assert.equal(merged.config.dshReportReinject, true);
    assert.equal(merged.overrides['callbacks.webhookUrl'].scope, 'workspace');
    assert.equal(merged.overrides.dshReportReinject.value, true);
    fs.unlinkSync(path.join(repo, '.braid', 'config.json'));

    assert.throws(
      () => patchGlobalConfig({ callbacks: { webhookUrl: 'file:///etc/passwd' } }),
      /invalid callbacks\.webhookUrl/u
    );
    assert.throws(
      () => patchGlobalConfig({ callbacks: { webhookUrl: 'javascript:alert(1)' } }),
      /invalid callbacks\.webhookUrl/u
    );
    assert.throws(
      () => patchGlobalConfig({ callbacks: { events: ['done', 'nope'] } }),
      /invalid callbacks\.events entry "nope"/u
    );
    assert.throws(
      () => patchGlobalConfig({ callbacks: { webhookIdempotent: 'yes' } }),
      /invalid callbacks\.webhookIdempotent/u
    );
    assert.throws(
      () => patchGlobalConfig({ callbacks: { events: [] } }),
      /invalid callbacks\.events/u
    );
    assert.throws(
      () => patchGlobalConfig({ callbacks: { timeoutMs: 100 } }),
      /invalid callbacks\.timeoutMs/u
    );
    assert.throws(
      () => patchGlobalConfig({ callbacks: { timeoutMs: 60_000 } }),
      /invalid callbacks\.timeoutMs/u
    );
    assert.throws(
      () => patchGlobalConfig({ callbacks: { command: '   ' } }),
      /invalid callbacks\.command/u
    );
    assert.throws(
      () => patchGlobalConfig({ callbacks: { mystery: 1 } }),
      /invalid callbacks key "mystery"/u
    );
    assert.throws(
      () => patchGlobalConfig({ dshReportReinject: 'yes' }),
      /invalid dshReportReinject/u
    );

    const applied = patchGlobalConfig({
      dshReportReinject: true,
      callbacks: {
        webhookUrl: 'http://127.0.0.1:9/hook',
        webhookIdempotent: true,
        command: 'node --version',
        events: ['done', 'waiting_approval', 'done'],
        timeoutMs: 1500,
      },
    });
    assert.equal(applied.config.dshReportReinject, true);
    assert.equal(applied.config.callbacks.webhookUrl, 'http://127.0.0.1:9/hook');
    assert.equal(applied.config.callbacks.command, 'node --version');
    assert.deepEqual(applied.config.callbacks.events, ['done', 'waiting_approval']);
    assert.equal(applied.config.callbacks.timeoutMs, 1500);
    assert.equal(applied.config.callbacks.webhookIdempotent, true);
    setupCallbacks(repo, { webhookUrl: 'http://127.0.0.1:9/different' });
    const replaced = loadEffectiveConfig({ workspaceRoot: repo });
    assert.ok(!replaced.config.callbacks.webhookIdempotent);
    fs.unlinkSync(path.join(repo, '.braid', 'config.json'));
    const changed = patchGlobalConfig({ callbacks: { webhookUrl: 'http://127.0.0.1:9/new' } });
    assert.ok(!changed.config.callbacks.webhookIdempotent);

    patchGlobalConfig({ callbacks: null, dshReportReinject: null });
    const reset = loadEffectiveConfig({ workspaceRoot: repo });
    assert.deepEqual(reset.config.callbacks, BUILTIN_CONFIG.callbacks);
    assert.equal(reset.config.dshReportReinject, false);
  });
});

test('webhook callbacks deliver redacted payloads and record every failure', async () => {
  await withTempWorkspace(async ({ repo }) => {
    const job = makeJob(repo);
    assert.equal(resolveCallbackEventName(job), 'done');
    assert.equal(resolveCallbackEventName({ ...job, status: undefined }), 'error');
    assert.equal(
      resolveCallbackEventName({ ...job, status: 'attention', reason: 'waiting_approval' }),
      'waiting_approval'
    );
    assert.equal(
      resolveCallbackEventName({
        ...job,
        status: 'attention',
        workflow: { phase: 'waiting_approval' },
      }),
      'waiting_approval'
    );

    const payload = buildCallbackPayload(job, { resultText: `k=${API_KEY}` });
    assert.equal(payload.event, 'done');
    assert.equal(payload.job_id, 'codex-cb-1');
    assert.equal(payload.workspace, repo);
    assert.equal(payload.workspace_delta_count, 2);
    assert.equal(payload.elapsed_seconds, 2);
    assert.equal(payload.model, 'gpt-6.2-sol');
    assert.match(payload.summary, /\[REDACTED:API_KEY\]/u);

    const calls = [];
    const config = {
      callbacks: { webhookUrl: 'https://hooks.example.test/braid', events: ['done'] },
    };
    const receipts = await dispatchJobCallbacks(job, {
      config,
      resultText: `finished\nkey=${API_KEY} token=${GITHUB_TOKEN}`,
      fetchImpl: okFetch(calls),
    });
    assert.equal(receipts.length, 1);
    assert.equal(receipts[0].kind, 'webhook');
    assert.equal(receipts[0].status, 'delivered');
    assert.equal(receipts[0].status_code, 200);
    assert.equal(receipts[0].event, 'done');
    assert.ok(receipts[0].at);

    const [{ url, init }] = calls;
    assert.equal(url, 'https://hooks.example.test/braid');
    assert.equal(init.method, 'POST');
    assert.equal(init.headers['content-type'], 'application/json');
    assert.equal(init.headers['user-agent'], 'braid-callback');
    assert.ok(init.signal instanceof AbortSignal);
    assert.ok(!init.body.includes(API_KEY));
    assert.ok(!init.body.includes(GITHUB_TOKEN));
    const sent = JSON.parse(init.body);
    assert.equal(sent.job_id, job.id);
    assert.match(sent.summary, /\[REDACTED:API_KEY\]/u);
    assert.match(sent.summary, /\[REDACTED:GITHUB_TOKEN\]/u);

    const capped = buildCallbackPayload(job, { resultText: 'y'.repeat(900) });
    assert.equal(Array.from(capped.summary).length, 500);

    const httpFail = await dispatchJobCallbacks(job, {
      config,
      fetchImpl: async () => ({ ok: false, status: 503 }),
    });
    assert.equal(httpFail[0].status, 'failed');
    assert.equal(httpFail[0].status_code, 503);
    assert.equal(httpFail[0].error, 'HTTP 503');

    const thrown = await dispatchJobCallbacks(job, {
      config,
      fetchImpl: async () => {
        throw new Error(`network down ${API_KEY}`);
      },
    });
    assert.equal(thrown[0].status, 'failed');
    assert.match(thrown[0].error, /network down/u);
    assert.ok(!thrown[0].error.includes(API_KEY));

    const timedOut = await dispatchJobCallbacks(job, {
      config: {
        callbacks: {
          webhookUrl: 'https://hooks.example.test/braid',
          events: ['done'],
          timeoutMs: 500,
        },
      },
      fetchImpl: (_url, init) =>
        new Promise((_resolve, reject) => {
          init.signal.addEventListener(
            'abort',
            () => reject(new Error('The operation was aborted due to timeout')),
            { once: true }
          );
        }),
    });
    assert.equal(timedOut[0].status, 'failed');
    assert.match(timedOut[0].error, /aborted|timeout/iu);

    // Event filtering: the default set excludes `canceled`, an explicit list wins.
    const canceled = { ...job, status: 'canceled' };
    assert.deepEqual(await dispatchJobCallbacks(canceled, { config }), []);
    const attention = { ...job, status: 'attention' };
    const attentionReceipts = await dispatchJobCallbacks(attention, {
      config: { callbacks: { webhookUrl: 'https://hooks.example.test/braid' } },
      fetchImpl: okFetch(),
    });
    assert.equal(attentionReceipts[0].event, 'attention');
    assert.deepEqual(
      await dispatchJobCallbacks(job, { config: { callbacks: {} }, fetchImpl: okFetch() }),
      []
    );
  });
});

test('callback receipts persist onto the job record without ever throwing', async () => {
  await withTempWorkspace(async ({ repo }) => {
    const job = makeJob(repo);
    updateState((state) => {
      state.jobs.push(job);
    }, repo);
    const config = { callbacks: { webhookUrl: 'https://hooks.example.test/braid' } };
    const receipts = await dispatchJobCallbacks(job, {
      config,
      root: repo,
      resultText: 'persisted',
      fetchImpl: okFetch(),
    });
    const stateFile = path.join(workspaceStateDir(repo), 'state.json');
    const saved = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    assert.deepEqual(saved.jobs[0].callback_receipts, receipts);

    const missingJob = makeJob(repo, { id: 'codex-cb-absent' });
    const orphan = await dispatchJobCallbacks(missingJob, {
      config,
      root: repo,
      fetchImpl: okFetch(),
    });
    assert.equal(orphan[0].status, 'delivered');
    assert.deepEqual(await dispatchJobCallbacks(null, { config }), []);
  });
});

test('local command callbacks receive JSON on stdin plus BRAID_CALLBACK_* env', async () => {
  await withTempWorkspace(async ({ repo }) => {
    const job = makeJob(repo);
    const script = path.join(repo, 'callback.mjs');
    const outFile = path.join(repo, 'callback.out.json');
    fs.writeFileSync(
      script,
      [
        "import fs from 'node:fs';",
        "let raw = '';",
        "process.stdin.on('data', (chunk) => { raw += chunk; });",
        "process.stdin.on('end', () => {",
        '  fs.writeFileSync(process.env.CB_OUT, JSON.stringify({',
        '    stdin: raw,',
        '    event: process.env.BRAID_CALLBACK_EVENT,',
        '    job_id: process.env.BRAID_JOB_ID,',
        '    status: process.env.BRAID_JOB_STATUS,',
        '    target: process.env.BRAID_JOB_TARGET,',
        '    cwd: process.cwd(),',
        '  }));',
        '});',
        '',
      ].join('\n')
    );
    const command = `"${process.execPath}" "${script}"`;
    process.env.CB_OUT = outFile;
    try {
      const receipts = await dispatchJobCallbacks(job, {
        config: { callbacks: { command, events: ['done'] } },
        resultText: 'command ok',
      });
      assert.equal(receipts.length, 1);
      assert.equal(receipts[0].kind, 'command');
      assert.equal(receipts[0].status, 'delivered');
      assert.equal(receipts[0].exit_code, 0);

      const observed = JSON.parse(fs.readFileSync(outFile, 'utf8'));
      assert.equal(observed.event, 'done');
      assert.equal(observed.job_id, job.id);
      assert.equal(observed.status, 'done');
      assert.equal(observed.target, 'codex');
      assert.equal(
        fs.realpathSync(observed.cwd).toLowerCase(),
        fs.realpathSync(os.tmpdir()).toLowerCase()
      );
      const sent = JSON.parse(observed.stdin.trim());
      assert.equal(sent.job_id, job.id);
      assert.equal(sent.summary, 'command ok');
      assert.equal(sent.workspace_delta_count, 2);
    } finally {
      delete process.env.CB_OUT;
    }

    const failScript = path.join(repo, 'callback-fail.mjs');
    fs.writeFileSync(
      failScript,
      "process.stderr.write('callback blew up\\n');\nprocess.exit(3);\n"
    );
    const failed = await dispatchJobCallbacks(job, {
      config: { callbacks: { command: `"${process.execPath}" "${failScript}"` } },
    });
    assert.equal(failed[0].status, 'failed');
    assert.equal(failed[0].exit_code, 3);
    assert.match(failed[0].error, /callback blew up/u);

    const sleepScript = path.join(repo, 'callback-sleep.mjs');
    fs.writeFileSync(sleepScript, 'setTimeout(() => process.exit(0), 2500);\n');
    const startedAt = Date.now();
    const timedOut = await dispatchJobCallbacks(job, {
      config: {
        callbacks: { command: `"${process.execPath}" "${sleepScript}"`, timeoutMs: 500 },
      },
    });
    assert.equal(timedOut[0].status, 'failed');
    assert.equal(timedOut[0].error, 'timeout');
    assert.ok(Date.now() - startedAt < 2400);
  });
});

async function waitForReceipt(repo, id, count = 1) {
  const deadline = Date.now() + 45_000;
  while (Date.now() < deadline) {
    const job = loadState(repo).jobs.find((entry) => entry.id === id);
    if (
      job?.callback_receipts?.length === count &&
      job.callback_receipts.every((item) => item.status !== 'pending')
    ) {
      return job;
    }
    await delay(40);
  }
  const status = loadState(repo).jobs.find((entry) => entry.id === id)?.status;
  assert.fail('No settled callback receipt for ' + id + ' (status=' + status + ')');
}

function setupCallbacks(repo, callbacks) {
  fs.mkdirSync(path.join(repo, '.braid'), { recursive: true });
  fs.writeFileSync(path.join(repo, '.braid', 'config.json'), JSON.stringify({ callbacks }));
}

test('done + failed verification + partial delivery remain three independent results', async () => {
  await withTempWorkspace(async ({ repo, home }) => {
    const bodies = [];
    const webhook = createServer(async (req, res) => {
      let body = '';
      for await (const chunk of req) body += chunk;
      bodies.push(JSON.parse(body));
      res.writeHead(500).end();
    });
    await new Promise((resolve) => webhook.listen(0, '127.0.0.1', resolve));
    try {
      const output = path.join(home, 'callback.json');
      const script = path.join(home, 'callback.mjs');
      fs.writeFileSync(
        script,
        "import fs from 'node:fs'; fs.writeFileSync(process.env.CB_OUT, fs.readFileSync(0));"
      );
      setupCallbacks(repo, {
        webhookUrl: 'http://127.0.0.1:' + webhook.address().port,
        command: `"${process.execPath}" "${script}"`,
      });
      const opts = { cwd: repo, home, env: { CB_OUT: output, BRAID_NO_UPDATE_CHECK: '1' } };
      const send = [
        'send',
        '--to',
        'codex',
        '--writable',
        '--prompt',
        'task',
        '--config',
        '.braid/config.json',
      ];
      const result = runBraidInHome(
        [...send, '--verify', 'node -e "process.exit(7)"', '--json'],
        opts
      );
      assert.equal(result.code, 0, result.stderr);
      const { job_id: id } = JSON.parse(result.stdout);
      const job = await waitForReceipt(repo, id, 2);
      assert.equal(runBraidInHome(['wait', id], opts).code, 0);
      assert.equal(bodies.length, 1);
      const [payload] = bodies;
      assert.deepEqual(JSON.parse(fs.readFileSync(output, 'utf8')), payload);
      assert.equal(payload.event, 'done');
      assert.equal(payload.exit_code, 0);
      assert.equal(payload.warnings, true);
      assert.equal(payload.verification.ok, false);
      assert.equal(payload.verification.exit_code, 7);
      assert.equal(payload.verification.verified_at, job.verification.verified_at);
      assert.ok(!JSON.stringify(payload).includes('process.exit'));
      const digest = summarizeCallbackReceipts(job.callback_receipts);
      assert.equal(digest.status, 'partial');
      assert.equal(digest.delivered, 1);
      assert.equal(digest.count, 2);
      assert.equal(job.callback_receipts[0].status_code, 500);
      assert.equal(job.callback_receipts[1].exit_code, 0);
    } finally {
      webhook.close();
    }
  });
});

test('approval receipts settle only on their own execution after a fast resume', async () => {
  await withTempWorkspace(async ({ repo }) => {
    const job = makeJob(repo, {
      status: 'attention',
      reason: 'waiting_approval',
      parent_job_id: 'parent',
      flow_stage: 'review',
      report_reinject: { status: 'pending' },
      workflow: {
        execution_seq: 1,
        phase: 'waiting_approval',
        waiting_stage: 'ship',
        stages: [{ key: 'ship' }],
      },
    });
    updateState((state) => state.jobs.push(job), repo);
    const config = {
      callbacks: { webhookUrl: 'https://hooks.example.test/braid', webhookIdempotent: true },
    };
    let attempts = 0;
    let complete;
    const sending = dispatchJobCallbacks(job, {
      root: repo,
      config,
      fetchImpl: () => {
        attempts++;
        return new Promise((resolve) => {
          complete = resolve;
        });
      },
    });
    const pending = loadState(repo).jobs[0].callback_receipts?.[0];
    const claim = claimStagedFlowResume(job.id, repo);
    const resumed = updateJob(
      job.id,
      { status: 'done', finished_at: new Date().toISOString() },
      repo
    );
    const receipts = await dispatchJobCallbacks(resumed, {
      root: repo,
      config,
      fetchImpl: okFetch(),
    });
    complete({ ok: false, status: 503 });
    await sending;
    assert.equal(attempts, 1, 'do not retry a superseded approval');
    assert.equal(pending?.status, 'pending');
    assert.equal(pending.event, 'waiting_approval');
    assert.equal(pending.execution_seq, 1);
    assert.equal(pending.parent_job_id, 'parent');
    assert.equal(pending.flow_stage, 'review');
    assert.ok(!claim.job.callback_receipts?.length);
    assert.ok(!claim.job.report_reinject);
    assert.equal(receipts[0].execution_seq, 2);
    assert.equal(receipts[0].event, 'done');
    assert.deepEqual(loadState(repo).jobs[0].callback_receipts, receipts);
    const stale = await dispatchJobCallbacks(job, { root: repo, config, fetchImpl: okFetch() });
    assert.deepEqual(stale, []);
  });
});

test('only a webhook with opt-in receiver deduplication retries a temporary failure', async () => {
  const keys = [];
  const receipts = await dispatchJobCallbacks(makeJob('workspace'), {
    config: { callbacks: { webhookUrl: 'https://hooks.example.test', webhookIdempotent: true } },
    fetchImpl: async (_url, init) => {
      keys.push(init.headers['idempotency-key']);
      return { ok: false, status: 503 };
    },
  });
  assert.equal(keys.length, 2);
  assert.ok(keys[0]);
  assert.equal(keys[1], keys[0]);
  assert.equal(receipts[0].attempts, 2);
});

test('manual redelivery claims only a failed channel with a known outcome', async () => {
  await withTempWorkspace(async ({ repo, home }) => {
    const job = makeJob(repo);
    updateState((state) => state.jobs.push(job), repo);
    const callbacks = { webhookUrl: 'https://hooks.example.test', command: 'node --version' };
    setupCallbacks(repo, callbacks);
    const [webhook] = await dispatchJobCallbacks(job, {
      root: repo,
      config: { callbacks },
      fetchImpl: okFetch(),
      spawnImpl: () => {
        throw new Error('spawn failed');
      },
    });
    const retry = () =>
      runBraidInHome(['callback', 'retry', job.id, 'command'], { cwd: repo, home });
    const result = retry();
    assert.equal(result.code, 0, result.stderr);
    const saved = loadState(repo).jobs[0].callback_receipts;
    assert.deepEqual(saved[0], webhook);
    assert.equal(saved[1].status, 'delivered');
    assert.equal(saved[1].attempts, 2);
    assert.notEqual(retry().code, 0);
    saved[1].status = 'unknown';
    updateJob(job.id, { callback_receipts: saved }, repo);
    assert.match(retry().stderr, /verify/iu);
  });
});

test('an abrupt worker exit delivers crashed and preserves its CLI exit code', async () => {
  await withTempWorkspace(async ({ repo, home }) => {
    setupCallbacks(repo, { events: ['crashed'], command: 'node --version' });
    const file = path.join(repo, 'crash.mjs');
    fs.writeFileSync(file, 'export default async function () { process.exit(87); }');
    const opts = { cwd: repo, home };
    const result = runBraidInHome(['flow', file, '--prompt', 'test', '--json'], opts);
    assert.equal(result.code, 0, result.stderr);
    const id = loadState(repo).jobs[0].id;
    const job = await waitForReceipt(repo, id);
    assert.equal(job.status, 'crashed');
    assert.equal(job.callback_receipts[0].event, 'crashed');
    assert.equal(job.callback_receipts[0].status, 'delivered');
    assert.equal(runBraidInHome(['wait', id], opts).code, 3);
  });
});

test('cancellation supersedes a stale approval phase and respects the event filter', async () => {
  const canceled = makeJob('repo', { status: 'canceled', workflow: { phase: 'waiting_approval' } });
  const calls = [];
  await dispatchJobCallbacks(canceled, {
    config: { callbacks: { events: ['canceled'], webhookUrl: 'https://hooks.example.test' } },
    fetchImpl: okFetch(calls),
  });
  const payload = JSON.parse(calls[0].init.body);
  assert.equal(payload.event, 'canceled');
  assert.equal(payload.exit_code, 4);
});

test('concurrent callback retries single-flight the channel and preserve attempts', async () => {
  await withTempWorkspace(async ({ repo }) => {
    const job = makeJob(repo);
    updateState((state) => state.jobs.push(job), repo);
    const retryCommand = 'node -e "setTimeout(() => process.exit(0), 250)"';
    const failedConfig = { callbacks: { command: retryCommand } };
    await dispatchJobCallbacks(job, {
      root: repo,
      config: failedConfig,
      spawnImpl: () => {
        throw new Error('initial failure');
      },
    });
    const current = loadState(repo).jobs[0];
    const retryConfig = {
      callbacks: { command: retryCommand },
    };
    const first = dispatchJobCallbacks(current, {
      root: repo,
      config: retryConfig,
      retryKind: 'command',
    });
    const deadline = Date.now() + 3000;
    while (loadState(repo).jobs[0].callback_receipts[0]?.status !== 'pending') {
      if (Date.now() >= deadline) assert.fail('callback retry did not claim the channel');
      await delay(10);
    }
    const second = await dispatchJobCallbacks(current, {
      root: repo,
      config: retryConfig,
      retryKind: 'command',
    });
    assert.deepEqual(second, [], 'the second retry is rejected before sending');
    const [firstReceipts] = await Promise.all([first]);
    assert.equal(firstReceipts[0].status, 'delivered');
    const saved = loadState(repo).jobs[0].callback_receipts[0];
    assert.equal(saved.status, 'delivered');
    assert.equal(saved.attempts, 2);
  });
});
test('interrupted delivery preserves confirmed channels and rejects late replies', async () => {
  await withTempWorkspace(async ({ repo }) => {
    const job = makeJob(repo, { pid: process.pid });
    updateState((state) => state.jobs.push(job), repo);
    const config = {
      callbacks: { webhookUrl: 'https://hooks.example.test', command: 'node --version' },
    };
    let complete;
    const sending = dispatchJobCallbacks(job, {
      root: repo,
      config,
      fetchImpl: () =>
        new Promise((resolve) => {
          complete = resolve;
        }),
    });
    const deadline = Date.now() + 5000;
    while (
      loadState(repo).jobs[0].callback_receipts?.[1]?.status !== 'delivered' &&
      Date.now() < deadline
    ) {
      await delay(40);
    }
    assert.equal(recoverWorkerExit(job.id, repo, process.pid, 2), null);
    assert.equal(recoverWorkerExit(job.id, repo, process.pid + 1, 1), null);
    const interrupted = recoverWorkerExit(job.id, repo, process.pid, 1);
    complete({ ok: true, status: 200 });
    await sending;
    const saved = loadState(repo).jobs[0];
    assert.equal(interrupted.status, 'done');
    assert.equal(interrupted.callback_receipts[0].status, 'unknown');
    assert.equal(interrupted.callback_receipts[1].status, 'delivered');
    assert.deepEqual(saved.callback_receipts, interrupted.callback_receipts);
  });
});

test('P9/P10/P11: non-zero command unknown, idempotent fingerprint, stale attemptId', async () => {
  await withTempWorkspace(async ({ repo }) => {
    // P10: webhookIdempotent toggles target fingerprint
    const fpFalse = callbackTargetFingerprint('webhook', 'https://hooks.example.test', {
      webhookIdempotent: false,
    });
    const fpTrue = callbackTargetFingerprint('webhook', 'https://hooks.example.test', {
      webhookIdempotent: true,
    });
    assert.notEqual(fpFalse, fpTrue);

    // P9: non-zero exit command persisted with root becomes status=unknown / outcome_unknown=true
    const failScript = path.join(repo, 'fail-nonzero.mjs');
    fs.writeFileSync(failScript, 'process.exit(2);\n');
    const cmdJob = makeJob(repo, { id: 'codex-cb-p9' });
    updateState((state) => state.jobs.push(cmdJob), repo);
    const cmdConfig = { callbacks: { command: `"${process.execPath}" "${failScript}"` } };
    const [cmdReceipt] = await dispatchJobCallbacks(cmdJob, { root: repo, config: cmdConfig });
    assert.equal(cmdReceipt.outcome_unknown, true);
    assert.equal(cmdReceipt.status, 'unknown');
    assert.equal(
      callbackRetryReason(loadState(repo).jobs[0], cmdConfig, 'command'),
      'outcome_unknown'
    );

    // P10 + P11: webhook retry rejects changed webhookIdempotent and stale attemptId
    const hookJob = makeJob(repo, { id: 'codex-cb-p10' });
    updateState((state) => state.jobs.push(hookJob), repo);
    const hookUrl = 'https://hooks.example.test/p10';
    setupCallbacks(repo, { webhookUrl: hookUrl, webhookIdempotent: false });
    const [initial] = await dispatchJobCallbacks(hookJob, {
      root: repo,
      config: { callbacks: { webhookUrl: hookUrl, webhookIdempotent: false } },
      fetchImpl: async () => ({ ok: false, status: 503 }),
    });
    assert.equal(initial.status, 'failed');
    const savedHook = loadState(repo).jobs.find((j) => j.id === hookJob.id);
    assert.equal(
      callbackRetryReason(
        savedHook,
        { callbacks: { webhookUrl: hookUrl, webhookIdempotent: true } },
        'webhook'
      ),
      'config_changed'
    );
    assert.equal(
      callbackRetryReason(
        savedHook,
        { callbacks: { webhookUrl: hookUrl, webhookIdempotent: false } },
        'webhook',
        { expectedAttemptId: 'stale-attempt-id' }
      ),
      'execution_changed'
    );
    const boardJob = listWorkspaceBoard(repo).jobs.find((j) => j.id === hookJob.id);
    const staleCtl = await executeControlAction({
      action: 'callback:retry',
      workspace: repo,
      payload: {
        id: hookJob.id,
        kind: 'webhook',
        attemptId: 'stale-attempt-id',
        ...recoveryTarget(boardJob),
      },
    });
    assert.equal(staleCtl.status, 409);
    assert.equal(staleCtl.body.reason, 'stale_snapshot');
    const directStale = await dispatchJobCallbacks(savedHook, {
      root: repo,
      config: { callbacks: { webhookUrl: hookUrl, webhookIdempotent: false } },
      retryKind: 'webhook',
      expectedAttemptId: 'stale-attempt-id',
      fetchImpl: okFetch(),
    });
    assert.deepEqual(directStale, []);
  });
});
