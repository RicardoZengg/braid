import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { FAKE_FILES, ROOT_DIR, SRC_DIR } from '../helpers/paths.mjs';
import { withTempWorkspace } from '../helpers/sidebar.mjs';
import { CONFIG_OVERRIDES_SYMBOL, loadEffectiveConfig } from '../../src/config.mjs';
import { discoverTargetModels } from '../../src/model-catalog.mjs';
import { invokeNativeRuntimeOp, resetNativeCoreForTest } from '../../src/native-core.mjs';
import { workspaceStateDir } from '../../src/job-store.mjs';
import { waitForSingleJob } from '../../src/commands/lifecycle.mjs';
import { cancelAndWait, cancelJobTree } from '../../src/commands/cancel-tree.mjs';
import { buildJobArtifactPaths } from '../../src/worker-shared.mjs';
import { CORE_CONTRACT_VERSION } from '../../src/core-contract.mjs';
import {
  collectUniqueWaitIds,
  computeBatchExitCode,
  waitForBatchJobs,
} from '../../src/batch-wait.mjs';

const nodePath = path.resolve(
  process.env.BRAID_RUST_NODE_PATH || path.join(ROOT_DIR, 'rust/target/release/braid_node.node')
);
const release = { skip: !fs.existsSync(nodePath) && process.env.BRAID_REQUIRE_RUST_NODE !== '1' };

test('runtime handshake advertises exactly its own versioned operations', release, () => {
  const addon = createRequire(import.meta.url)(nodePath);
  const handshake = JSON.parse(addon.getRuntimeHandshakeJson());
  assert.equal(handshake.version, CORE_CONTRACT_VERSION);
  assert.deepEqual(handshake.operations.sort(), [
    'batch_wait',
    'budget_resolve',
    'cancel_tree',
    'config_load',
    'probe_cache_write',
    'wait_ids_and_exit',
    'wait_job',
    'win32_process_probe',
    'worker_delivery_recover',
    'worker_finalize_plan',
    'worker_record_target',
    'worker_stream_finalize',
  ]);
});

function runtime(t) {
  const addon = createRequire(import.meta.url)(nodePath);
  const before = { ...process.env };
  process.env.BRAID_CORE_BACKEND = 'rust';
  delete process.env.BRAID_CONFIG;
  delete process.env.BRAID_ROUTING_DEPTH;
  t.after(() => {
    process.env = before;
    resetNativeCoreForTest();
  });
  const spy = t.mock.method(addon, 'invokeRuntimeOpJson');
  return () => spy.mock.calls.map(({ arguments: [s] }) => JSON.parse(s).operation);
}

test('runtime loads layered config and atomically replaces the probe cache', release, async (t) => {
  const calls = runtime(t);
  await withTempWorkspace(({ repo, home }) => {
    fs.writeFileSync(path.join(home, 'config.json'), '{"defaultReadonly":true}');
    fs.writeFileSync(path.join(repo, 'braid.config.json'), '{"defaultReadonly":false}');
    const opts = { workspaceRoot: repo, includeRoutingLayers: true };
    process.env.BRAID_CORE_BACKEND = 'js';
    assert.throws(() => loadEffectiveConfig(opts), {
      category: 'capability_unavailable',
      effect: 'not_applied',
    });
    assert.deepEqual(calls(), []);
    delete process.env.BRAID_CORE_BACKEND;
    const result = loadEffectiveConfig(opts);
    assert.deepEqual(
      result.sources.map(({ scope }) => scope),
      ['global', 'workspace']
    );
    assert.equal(result.config.defaultReadonly, false);
    assert.equal(result.config[CONFIG_OVERRIDES_SYMBOL], result.overrides);
    assert.equal(result.overrides.defaultReadonly.scope, 'workspace');
    assert.deepEqual(calls(), ['config_load']);
    const cachePath = path.join(home, 'cache.json');
    const deps = {
      resolveBinary: () => 'fake-agy',
      run: () => ({ status: 0, stdout: 'gemini-4-neon-high\tGemini 4 Neon (High)\n' }),
    };
    const first = discoverTargetModels('agy', { cachePath, deps, now: 1000 });
    assert.deepEqual(JSON.parse(fs.readFileSync(cachePath)).targets.agy, first);
    assert.equal(discoverTargetModels('agy', { cachePath, deps, now: 2000 }).cached, true);
    assert.deepEqual(calls(), ['config_load', 'probe_cache_write']);
  });
});

test('wait snapshots yield to Node and retain the exit code contract', release, async (t) => {
  const calls = runtime(t);
  const ids = collectUniqueWaitIds({ id: ' a ', _: ['b', 'a', ''] });
  assert.deepEqual(ids, ['a', 'b']);
  assert.equal(computeBatchExitCode(['done', 'attention', 'canceled', 'crashed']), 3);
  assert.ok(calls().includes('wait_ids_and_exit'));
  const budget = (kind, raw) => invokeNativeRuntimeOp('budget_resolve', { kind, raw });
  assert.deepEqual(budget('wait', '1.5s'), { kind: 'ms', ms: 1500 });
  assert.deepEqual(budget('send', 'none'), { kind: 'infinite' });
  assert.deepEqual(budget('composite', 'none'), { kind: 'infinite' });
  assert.equal(budget('wait', 'none').error, 'invalid_wait_timeout');
  await withTempWorkspace(async ({ repo }) => {
    const file = path.join(workspaceStateDir(repo), 'state.json');
    const jobs = ids.map((id) => ({ id, target: 'codex', status: 'running' }));
    const write = () => fs.writeFileSync(file, JSON.stringify({ jobs }));
    write();
    const previous = process.exitCode;
    const output = t.mock.method(process.stdout, 'write', () => true);
    const timer = setTimeout(() => {
      jobs[0].status = 'done';
      jobs[1].status = 'attention';
      write();
    }, 60);
    try {
      await waitForSingleJob('a', { root: repo, budget: 2000 });
      assert.equal(process.exitCode, 0);
      await waitForBatchJobs(ids, { root: repo, budget: 0 });
      assert.equal(process.exitCode, 5);
      assert.ok(calls().includes('wait_job'));
      assert.ok(calls().includes('batch_wait'));
    } finally {
      clearTimeout(timer);
      output.mock.restore();
      process.exitCode = previous;
    }
  });
});

test(
  'cancel registers one marker per execution and respects injected probes',
  release,
  async (t) => {
    const calls = runtime(t);
    await withTempWorkspace(async ({ repo }) => {
      const dir = workspaceStateDir(repo);
      const jobs = ['parent', 'child'].map((id) => ({
        id,
        target: 'codex',
        status: 'running',
        started_at: new Date().toISOString(),
        spec_file: path.join(dir, 'jobs', `${id}.spec.json`),
      }));
      jobs[1].parent_job_id = 'parent';
      fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({ jobs }));
      const pending = await cancelAndWait('parent', repo, { waitMs: 0, expected: jobs[0] });
      assert.equal(pending.cancel_requested, true);
      assert.equal(pending.ok, false);
      assert.ok(calls().includes('cancel_tree'));
      const markers = () => jobs.map((job) => fs.readFileSync(job.spec_file + '.cancel', 'utf8'));
      const first = markers();
      assert.ok(first.every((s) => Number.isFinite(Date.parse(s))));
      assert.equal(cancelJobTree('parent', repo).changed, false);
      assert.deepEqual(markers(), first);
      const before = calls();
      const probe = () => ({ state: 'exited', reason: 'pid_absent' });
      assert.equal(cancelJobTree('parent', repo, { probe }).status, 'canceled');
      assert.deepEqual(calls(), before);
    });
  }
);

// Run the actual entrypoints in a separate process: cmdWorker releases its cwd, and the
// delivery watcher owns process-level IPC listeners. Trace operation names, never payloads.
function runEntry(repo, home, source, args = []) {
  const script = `
    import { createRequire } from 'node:module';
    import { pathToFileURL } from 'node:url';
    const addon = createRequire(import.meta.url)(${JSON.stringify(nodePath)});
    const invoke = addon.invokeRuntimeOpJson;
    addon.invokeRuntimeOpJson = (request) => {
      const response = invoke(request);
      if (JSON.parse(response).ok) console.log(JSON.parse(request).operation);
      return response;
    };
    const src = pathToFileURL(${JSON.stringify(SRC_DIR + path.sep)});
    ${source}
  `;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', script, ...args], {
    cwd: repo,
    windowsHide: true,
    encoding: 'utf8',
    timeout: 30000,
    env: {
      ...process.env,
      BRAID_HOME: home,
      BRAID_CONFIG_DIR: home,
      BRAID_CORE_BACKEND: 'rust',
      BRAID_REQUIRE_RUST_NODE: '1',
      BRAID_RUST_NODE_PATH: nodePath,
    },
  });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim().split(/\r?\n/u);
}

test(
  'delivery disconnect settles only the notified generation and pending receipts',
  release,
  async () => {
    await withTempWorkspace(({ repo, home }) => {
      const file = path.join(workspaceStateDir(repo), 'state.json');
      const launch = { started_at: new Date().toISOString() };
      const job = {
        ...launch,
        id: 'lost',
        target: 'codex',
        status: 'running',
        pid: 42,
        callback_receipts: [{ kind: 'command', status: 'pending' }],
      };
      fs.writeFileSync(file, JSON.stringify({ jobs: [job] }));
      const disconnect = (seq) =>
        runEntry(
          repo,
          home,
          `
      await import(new URL('worker-delivery-watch.mjs', src));
      process.emit('disconnect');
    `,
          ['watch', job.id, repo, '42', seq, '', JSON.stringify(launch)]
        );
      assert.ok(disconnect('2').includes('worker_delivery_recover'));
      assert.deepEqual(JSON.parse(fs.readFileSync(file)).jobs[0], job);
      assert.ok(disconnect('1').includes('worker_delivery_recover'));
      const settled = JSON.parse(fs.readFileSync(file)).jobs[0];
      assert.equal(settled.status, 'crashed');
      assert.equal(settled.worker_check.reason, 'exit_notification');
      assert.equal(settled.callback_receipts[0].status, 'unknown');
    });
  }
);

test(
  'real worker streams the fake CLI and publishes a single committed result',
  release,
  async () => {
    await withTempWorkspace(({ repo, home }) => {
      const dir = workspaceStateDir(repo);
      const paths = buildJobArtifactPaths(path.join(dir, 'jobs'), 'worker');
      const spec = {
        id: 'worker',
        target: 'codex',
        cwd: repo,
        root: repo,
        binary: FAKE_FILES.codex,
        prompt: 'cutover',
        raw: true,
        timeout: '15s',
        readonly: true,
      };
      fs.writeFileSync(paths.spec_file, JSON.stringify(spec));
      const file = path.join(dir, 'state.json');
      const calls = runEntry(
        repo,
        home,
        `
      import fs from 'node:fs';
      const { cmdWorker } = await import(new URL('job-worker.mjs', src));
      const job = { ...${JSON.stringify(paths)}, id: 'worker', target: 'codex', status: 'running',
        pid: process.pid, started_at: new Date().toISOString() };
      fs.writeFileSync(${JSON.stringify(file)}, JSON.stringify({ jobs: [job] }));
      await cmdWorker(job.id);
    `
      );
      assert.ok(calls.includes('budget_resolve'));
      assert.ok(calls.includes('worker_record_target'));
      assert.ok(calls.includes('worker_stream_finalize'));
      assert.ok(calls.includes('worker_finalize_plan'));
      const state = JSON.parse(fs.readFileSync(file));
      assert.equal(state.completed_seq, 1);
      assert.equal(state.jobs[0].status, 'done');
      assert.equal(state.jobs[0].conversation_id, 'codex-thread-999');
      assert.equal(JSON.parse(fs.readFileSync(paths.result_file + '.status.json')).status, 'done');
      assert.match(fs.readFileSync(paths.result_file, 'utf8'), /prompt_echo=cutover/);
    });
  }
);
