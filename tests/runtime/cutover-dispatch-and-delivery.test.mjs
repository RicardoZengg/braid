import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { cmdAsk } from '../../src/commands/dispatch.mjs';
import { cmdCallback } from '../../src/commands/lifecycle.mjs';
import { cmdRoute } from '../../src/commands/route.mjs';
import { cmdSteer } from '../../src/commands/steer.mjs';
import { CORE_CONTRACT_VERSION } from '../../src/core-contract.mjs';
import { dispatchRestart, dispatchSend } from '../../src/dispatch-service.mjs';
import {
  clearDshReportReinjectCache,
  queueDshReportReinject,
  reconcileDshReportReinject,
  watchDshReportReinject,
} from '../../src/dsh-report-reinject.mjs';
import { dispatchJobCallbacks } from '../../src/job-callbacks.mjs';
import { loadState, updateState } from '../../src/job-store.mjs';
import { invokeNativeDispatchOp, resetNativeCoreForTest } from '../../src/native-core.mjs';
import { readRoutingState } from '../../src/routing-state.mjs';
import { FAKE_FILES, ROOT_DIR } from '../helpers/paths.mjs';
import { runBraidInHome, withTempWorkspace } from '../helpers/sidebar.mjs';

const nodePath = path.resolve(
  process.env.BRAID_RUST_NODE_PATH || path.join(ROOT_DIR, 'rust/target/release/braid_node.node')
);
const release = { skip: !fs.existsSync(nodePath) && process.env.BRAID_REQUIRE_RUST_NODE !== '1' };
const loadAddon = () => createRequire(import.meta.url)(fs.realpathSync(nodePath));

function nativeTest(name, run) {
  test(name, release, (t) =>
    withTempWorkspace(async ({ repo, home }) => {
      const addon = loadAddon();
      const invoke = addon.invokeDispatchOpJson;
      const called = new Set();
      t.mock.method(addon, 'invokeDispatchOpJson', (raw) => {
        const response = invoke(raw);
        const { ok, result } = JSON.parse(response);
        if (ok) {
          const { operation } = JSON.parse(raw);
          called.add(operation);
          if (result.progress === 'registered') called.add(`${operation}:registered`);
          if (result.send) called.add(`${operation}:send`);
          if (result.receipt) called.add(`${operation}:receipt`);
        }
        return response;
      });
      function hit(...ops) {
        for (const op of ops) assert.ok(called.has(op), `missing successful native op: ${op}`);
        called.clear();
      }
      function wait(id) {
        assert.ok(id);
        const result = runBraidInHome(['wait', id, '--timeout', '30s'], { cwd: repo, home });
        assert.equal(result.code, 0);
      }
      const cwd = process.cwd();
      const env = process.env;
      const code = process.exitCode;
      process.env = {
        ...env,
        BRAID_HOME: home,
        BRAID_CORE_BACKEND: 'rust',
        BRAID_RUST_NODE_PATH: nodePath,
        BRAID_CONFIG_DIR: home,
        BRAID_NO_UPDATE_CHECK: '1',
        BRAID_CALLER_HOST: '',
        BRAID_CALLER_SESSION_ID: '',
        BRAID_FLOW_ID: '',
        BRAID_PARENT_JOB_ID: '',
        BRAID_CONFIG: '',
      };
      delete process.env.BRAID_ROUTING_DEPTH;
      for (const [id, file] of Object.entries(FAKE_FILES))
        process.env[`${id.toUpperCase()}_BIN`] = file;
      resetNativeCoreForTest();
      try {
        process.chdir(repo);
        await run({ t, home, repo, hit, wait });
      } finally {
        process.chdir(cwd);
        process.env = env;
        process.exitCode = code;
        resetNativeCoreForTest();
      }
    })
  );
}

function finished(repo, id) {
  const now = Date.now();
  const job = {
    id,
    target: 'codex',
    status: 'done',
    cwd: repo,
    readonly: true,
    permissions: 'restricted',
    conversation_id: 'thread-1',
    caller_host: 'dsh',
    caller_session_id: 'session-1',
    started_at: new Date(now - 2000).toISOString(),
    finished_at: new Date(now).toISOString(),
  };
  updateState((state) => state.jobs.push(job), repo);
  return loadState(repo).jobs.find((item) => item.id === id);
}

async function stdout(t, command, options) {
  let output = '';
  const nativeWrite = process.stdout.write.bind(process.stdout);
  const write = t.mock.method(process.stdout, 'write', (text, ...args) => {
    if (typeof text !== 'string') return nativeWrite(text, ...args);
    output += text;
    return true;
  });
  try {
    await command(options);
    return output;
  } finally {
    write.mock.restore();
  }
}

test(
  'P5 dispatch handshake advertises the isolated channel and rejects invalid plans',
  release,
  () => {
    const { version, operations } = JSON.parse(loadAddon().getDispatchHandshakeJson());
    assert.equal(version, CORE_CONTRACT_VERSION);
    for (const name of [
      'dispatch_plan',
      'dispatch_auto_plan',
      'ask_timeout_and_run',
      'steer_execution_id',
      'steer_preview',
      'steer_execute',
      'callback_dispatch',
      'dsh_report_queue',
      'dsh_report_reinject',
    ])
      assert.ok(operations.includes(name), name);
    assert.throws(() => invokeNativeDispatchOp('dispatch_plan', {}, { mode: 'rust', nodePath }), {
      category: 'invalid_input',
      effect: 'not_applied',
    });
    assert.throws(() => invokeNativeDispatchOp('dispatch_plan', {}, { mode: 'js' }), {
      category: 'capability_unavailable',
      effect: 'not_applied',
    });
  }
);

nativeTest('P5: foreground ask runs a bounded child and preserves errors', async ({ t, hit }) => {
  const child = invokeNativeDispatchOp('ask_timeout_and_run', {
    timeout: '5s',
    readonly: true,
    program: process.execPath,
    args: ['-e', 'process.stdout.write("ok")'],
    cwd: process.cwd(),
    env: {},
    stdinText: null,
  });
  assert.equal(child.exitCode, 0);
  assert.equal(child.stdout, 'ok');
  hit('ask_timeout_and_run');
  const opts = { to: 'codex', prompt: '前台', restricted: true };
  const output = await stdout(t, cmdAsk, opts);
  hit('ask_timeout_and_run');
  assert.match(output, /bypass=false sandbox=read-only/u);
  assert.match(output, /前台/u);
  process.env.FAKE_CODEX_FAIL = '1';
  await assert.rejects(cmdAsk(opts), { exitCode: 1, message: /Simulated codex turn failure/u });
  hit('ask_timeout_and_run');
});

nativeTest('P5: send and restart preserve launch options and validation', ({ repo, hit, wait }) => {
  assert.throws(() => dispatchSend({ to: 'codex', prompt: '  ' }), /task prompt cannot be empty/u);
  const { record } = dispatchSend({ to: 'codex', readonly: true, restricted: true, prompt: 'ok' });
  wait(record.id);
  hit('dispatch_plan');
  assert.equal(record.permissions, 'restricted');
  assert.equal(record.readonly, true);
  const restarted = dispatchRestart({ id: record.id }).record;
  wait(restarted.id);
  hit('dispatch_plan');
  assert.equal(restarted.restarted_from, record.id);
  assert.equal(restarted.readonly, true);
  assert.equal(loadState(repo).jobs.length, 2);
});

nativeTest(
  'P5: route --execute spends exactly one session slot',
  async ({ t, home, hit, wait }) => {
    const routing = {
      mode: 'auto_safe',
      candidates: ['codex'],
      autoSafeScenarios: ['review'],
      maxAutoDelegatesPerSession: 1,
    };
    fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ routing }));
    const opts = {
      _: [],
      scenario: 'review',
      session: 'route-p5',
      execute: true,
      readonly: true,
      prompt: 'audit',
      json: true,
    };
    const first = JSON.parse(await stdout(t, cmdRoute, opts));
    assert.equal(first.dispatched, true, first.reason);
    wait(first.job_id);
    hit('dispatch_auto_plan');
    assert.equal(first.job.readonly, true);
    assert.equal(readRoutingState().sessions[opts.session].count, 1);
    const denied = JSON.parse(await stdout(t, cmdRoute, opts));
    assert.equal(denied.dispatched, false);
    assert.equal(denied.reason, 'session_budget_exhausted');
  }
);

nativeTest(
  'P5: steer preview, execution and receipt share one child',
  async ({ t, repo, hit, wait }) => {
    const job = finished(repo, 'codex-finished');
    const opts = { _: [job.id], json: true, operationId: 'correct-1' };
    const steer = async (extra) => JSON.parse(await stdout(t, cmdSteer, { ...opts, ...extra }));
    const preview = await steer({ dryRun: true, prompt: 'adjust' });
    assert.equal(preview.method, 'continue', preview.reason);
    hit('steer_execution_id', 'steer_preview');
    const { receipt } = await steer({ prompt: 'adjust' });
    assert.equal(receipt.progress, 'continued', receipt.reason);
    wait(receipt.continued_job_id);
    hit('steer_execute:registered', 'dispatch_plan');
    assert.equal(receipt.execution_id, preview.execution_id);
    assert.deepEqual((await steer({ receipt: true })).receipt, receipt);
    hit('steer_execute');
    assert.equal((await steer({ prompt: 'different' })).reason, 'operation_conflict');
    assert.equal(process.exitCode, 1);
    assert.equal(loadState(repo).jobs.length, 2);
  }
);

nativeTest('P5: callback retry replaces only a failed attempt', async ({ t, repo, home, hit }) => {
  const job = finished(repo, 'codex-callback');
  const config = { callbacks: { webhookUrl: 'http://127.0.0.1:1/offline' } };
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify(config));
  const [first] = await dispatchJobCallbacks(job, {
    config,
    root: repo,
    resultText: 'finished',
    fetchImpl: async () => ({ ok: false, status: 503 }),
  });
  hit('callback_dispatch:send', 'callback_dispatch:receipt');
  assert.equal(first.status, 'failed');
  assert.equal(first.status_code, 503);
  const fetch = t.mock.method(globalThis, 'fetch', async () => ({ ok: true, status: 204 }));
  const opts = { _: ['retry', job.id, 'webhook'] };
  const retry = JSON.parse(await stdout(t, cmdCallback, opts));
  hit('callback_dispatch:send', 'callback_dispatch:receipt');
  assert.equal(retry.status, 'delivered');
  assert.equal(retry.attempts, 2);
  assert.notEqual(retry.attempt_id, first.attempt_id);
  assert.equal(loadState(repo).jobs[0].callback_receipts[0].status, 'delivered');
  await assert.rejects(cmdCallback(opts), /Only a failed channel/u);
  assert.equal(fetch.mock.callCount(), 1);
});

nativeTest(
  'P5: DSH reconnect never replays delivered or uncertain reports',
  async ({ repo, home, hit }) => {
    const config = { dshReportReinject: true };
    fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify(config));
    clearDshReportReinjectCache();
    for (const id of ['ack', 'lost']) {
      const row = queueDshReportReinject(finished(repo, id), {
        root: repo,
        config,
        resultText: 'ok',
      });
      assert.equal(row.status, 'pending');
      assert.match(row.report, /duration=2s files=0\nok$/u);
    }
    hit('dsh_report_queue');
    const calls = [];
    const session = {
      injectMessage({ jobId }) {
        calls.push(jobId);
        return jobId === 'ack';
      },
    };
    const connCtx = { get: () => new Map([['session-1', session]]) };
    const stop = watchDshReportReinject(connCtx);
    try {
      await setImmediate();
    } finally {
      stop();
    }
    hit('dsh_report_reinject:send', 'dsh_report_reinject:receipt');
    const states = loadState(repo).jobs.map((job) => job.report_reinject.status);
    assert.deepEqual(states, ['delivered', 'unknown']);
    clearDshReportReinjectCache();
    await reconcileDshReportReinject({ workspace: repo, connCtx });
    assert.deepEqual(calls, ['ack', 'lost']);
  }
);
