import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BUILTIN_CONFIG } from '../../src/config-defaults.mjs';
import { loadEffectiveConfig, patchGlobalConfig } from '../../src/config.mjs';
import {
  buildCallbackPayload,
  dispatchJobCallbacks,
  resolveCallbackEventName,
} from '../../src/job-callbacks.mjs';
import { updateState, workspaceStateDir } from '../../src/job-store.mjs';
import { withTempWorkspace } from '../helpers/sidebar.mjs';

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
