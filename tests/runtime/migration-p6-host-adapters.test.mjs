import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { BRAID_BIN, ROOT_DIR } from '../helpers/paths.mjs';
import * as bridge from '../../src/native-core.mjs';
import { runInProcess } from '../../src/mcp/in-process.mjs';
import { installForCodexHost, installForDshHost, runUninstall } from '../../src/installer.mjs';
import { guardPackageRootWrite } from '../../src/installer-hosts.mjs';
import {
  DEFAULT_UPDATE_URL,
  PACKAGE_VERSION,
  checkForUpdate,
  detectInstallMode,
} from '../../src/update-check.mjs';
import { detectDshConfigDrift } from '../../src/dsh-config-drift.mjs';
import { checkTargetCliContract } from '../../src/contract-check.mjs';
import { executeControlAction } from '../../src/control-actions.mjs';
import { workspaceTrajectoryDir } from '../../src/config.mjs';

const nodePath = path.join(ROOT_DIR, 'rust/target/release/braid_node.node');
const release = { skip: !fs.existsSync(nodePath) && process.env.BRAID_REQUIRE_RUST_NODE !== '1' };

function sandbox(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'braid-p6-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  return root;
}

test('only a missing preflight capability allows auto fallback', (t) => {
  const missing = path.join(sandbox(t), 'missing.node');
  const invoke = (mode) =>
    bridge.invokeNativeCoreAction('dispatch_plan', {}, { mode, nodePath: missing });
  assert.equal(invoke('js'), null);
  assert.equal(invoke('auto'), null);
  assert.throws(() => invoke('rust'), {
    category: 'capability_unavailable',
    effect: 'not_applied',
  });
});

test(
  'native planner delegates to P5 without registering a job or retrying rejected requests',
  release,
  (t) => {
    const root = sandbox(t);
    const scope = {
      root,
      home: root,
      now: '2026-12-31T00:00:00Z',
      facts: { available: ['codex'] },
    };
    const plan = (request) =>
      bridge.invokeNativeCoreAction(
        'dispatch_plan',
        {
          ...scope,
          action: 'send',
          id: 'codex-test',
          request,
        },
        { mode: 'auto', nodePath }
      );
    assert.equal(plan({ to: 'codex', prompt: 'hello', raw: true }).spec.target, 'codex');
    assert.equal(bridge.getNativeCoreStatus().backend, 'rust');
    assert.throws(() => plan({ to: 'codex', prompt: '' }), { category: 'invalid_input' });
    assert.deepEqual(fs.readdirSync(root), []);
  }
);

test('installed MCP hits the package adapter, then refuses a changed version or missing bin even on CLI fallback', async (t) => {
  const root = sandbox(t);
  const marketplaceRoot = path.join(root, 'market');
  const opts = {
    marketplaceRoot,
    packageRoot: path.join(root, 'pkg'),
    discovered: {},
    config: {},
    registerWithCodexCli: false,
  };
  assert.equal(installForCodexHost({ ...opts, dryRun: true }).registration_status, 'prepared');
  assert.deepEqual(fs.readdirSync(root), []);
  for (let i = 0; i < 2; i++)
    assert.equal(installForCodexHost(opts).registration_status, 'manual_step_required');
  const dir = path.join(marketplaceRoot, 'plugins/braid/mcp');
  const runtime = path.join(dir, 'braid-runtime.json');
  assert.deepEqual(JSON.parse(fs.readFileSync(runtime, 'utf8')), {
    braidBin: BRAID_BIN,
    version: PACKAGE_VERSION,
  });
  const plugin = await import(pathToFileURL(path.join(dir, 'in-process.mjs')));
  const { callTool } = await import(pathToFileURL(path.join(dir, 'tools.mjs')));
  const direct = await runInProcess(BRAID_BIN, 'braid_status', {}, root);
  assert.equal(direct.exitCode, 0);
  assert.deepEqual(await plugin.runInProcess(BRAID_BIN, 'braid_status', {}, root), direct);
  const env = { BRAID_CONFIG_DIR: root, BRAID_NO_UPDATE_CHECK: '1' };
  assert.equal(await plugin.runInProcess(BRAID_BIN, 'braid_status', {}, root, env), null);
  assert.equal((await callTool(BRAID_BIN, 'braid_status', { cwd: root }, { env })).isError, false);
  fs.writeFileSync(runtime, JSON.stringify({ braidBin: BRAID_BIN, version: '0.0.1' }));
  assert.match((await plugin.runInProcess(BRAID_BIN, 'braid_status', {}, root)).stderr, /version/i);
  fs.writeFileSync(
    runtime,
    JSON.stringify({ braidBin: path.join(root, 'gone.mjs'), version: PACKAGE_VERSION })
  );
  const stale = await callTool(BRAID_BIN, 'braid_cancel', { cwd: root, id: 'old' }, { env });
  assert.equal(stale.isError, true);
  assert.match(stale.content[0].text, /braidBin.*reinstall/i);
});

test(
  'update policy checks the effective URL before fetch and caches both release formats',
  release,
  async (t) => {
    const root = sandbox(t);
    const env = process.env;
    t.after(() => {
      process.env = env;
      bridge.resetNativeCoreForTest();
    });
    for (const mode of ['rust', 'js']) {
      process.env = {
        ...env,
        CI: '1',
        BRAID_UPDATE_URL: 'http://127.0.0.1/',
        BRAID_NO_UPDATE_CHECK: '0',
        BRAID_CORE_BACKEND: mode,
        BRAID_RUST_NODE_PATH: nodePath,
      };
      let calls = 0;
      const opts = {
        cachePath: path.join(root, mode),
        ttlMs: 60_000,
        fetchImpl: async () => {
          calls++;
          return {
            ok: true,
            json: async () => (calls === 1 ? { tag_name: 'v9.9.9' } : { version: '9.9.8' }),
          };
        },
      };
      assert.equal((await checkForUpdate({ ...opts, url: DEFAULT_UPDATE_URL })).reason, 'test-env');
      assert.equal(calls, 0);
      assert.equal((await checkForUpdate(opts)).latest_version, '9.9.9');
      assert.equal((await checkForUpdate(opts)).cached, true);
      assert.equal((await checkForUpdate({ ...opts, force: true })).latest_version, '9.9.8');
      assert.equal(bridge.getNativeCoreStatus().backend, mode);
      assert.equal(calls, 2);
    }
  }
);

test(
  'management decisions match JS and preserve unrelated files on repeated uninstall',
  release,
  async (t) => {
    const root = sandbox(t);
    const env = process.env;
    t.after(() => {
      process.env = env;
      bridge.resetNativeCoreForTest();
    });
    const fake = path.join(root, 'fake.mjs');
    fs.writeFileSync(
      fake,
      `if (process.argv.includes('--help')) console.log('--profile'); else process.exitCode=7;`
    );
    const decisions = [];
    for (const mode of ['rust', 'js']) {
      const home = path.join(root, mode);
      process.env = {
        ...env,
        BRAID_HOME: home,
        BRAID_CONFIG_DIR: home,
        DSH_HOME: home,
        BRAID_CORE_BACKEND: mode,
        BRAID_RUST_NODE_PATH: nodePath,
        BRAID_NO_UPDATE_CHECK: '0',
      };
      const opts = {
        packageRoot: path.join(home, 'pkg'),
        marketplaceRoot: path.join(home, 'market'),
        config: { agents: { codex: { enabled: false } } },
        discovered: { codex: { installed: true }, dsh: { binary: fake } },
        registerWithCodexCli: false,
      };
      const dry = installForCodexHost({ ...opts, dryRun: true });
      assert.equal(bridge.getNativeCoreStatus().backend, mode);
      assert.equal(fs.existsSync(home), false);
      const failed = installForDshHost({ ...opts, registerWithDshCli: true });
      assert.equal(failed.registration_status, 'failed');
      assert.match(failed.next_command, /dsh plugin/);
      const denied = () => {
        throw Object.assign(new Error('read only'), { code: 'EROFS' });
      };
      assert.equal(guardPackageRootWrite(denied, 'test'), null);
      const install = detectInstallMode({ repoRoot: home, accessSync: denied });
      assert.equal(install.can_auto_update, false);
      let calls = 0;
      const update = await checkForUpdate({
        config: { updateCheck: false },
        force: true,
        url: 'http://localhost/',
        fetchImpl: () => {
          calls++;
        },
      });
      assert.equal(calls, 0);
      assert.equal(update.reason, 'disabled');
      installForCodexHost(opts);
      const keep = path.join(opts.marketplaceRoot, 'unrelated.json');
      fs.writeFileSync(keep, '{}');
      const drift = detectDshConfigDrift({
        dshHome: home,
        braidConfig: { defaults: { dsh: { provider: 'custom' } } },
      });
      const report = checkTargetCliContract('dsh', fake);
      assert.equal(report.ok, false);
      assert.equal(report.verified_flags, 1);
      assert.equal(drift.ok, false);
      decisions.push({
        report,
        dry: dry.skills,
        install,
        update,
        codes: drift.findings.map((f) => f.code),
      });
      for (const removed of [true, false]) {
        const out = runUninstall({
          host: 'codex',
          codexMarketplaceRoot: opts.marketplaceRoot,
          registerWithCli: false,
        });
        assert.equal(out.results[0].removed, removed);
        assert.equal(fs.readFileSync(keep, 'utf8'), '{}');
      }
    }
    assert.deepEqual(decisions[0], decisions[1]);
  }
);

test(
  'settings deletion binds exactly one trajectory, execution and recovery revision',
  release,
  async (t) => {
    const home = sandbox(t);
    const env = process.env;
    process.env = {
      ...env,
      BRAID_HOME: home,
      BRAID_CONFIG_DIR: home,
      BRAID_CORE_BACKEND: 'rust',
      BRAID_RUST_NODE_PATH: nodePath,
    };
    t.after(() => {
      process.env = env;
      bridge.resetNativeCoreForTest();
    });
    const workspace = path.join(home, 'repo');
    fs.mkdirSync(workspace);
    const dir = workspaceTrajectoryDir(workspace);
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'state.json');
    const id = 'job';
    const job = {
      id,
      cwd: workspace,
      caller_host: 'agy',
      target: 'codex',
      status: 'done',
      started_at: '2026-12-31T00:00:00Z',
    };
    const save = () =>
      fs.writeFileSync(
        file,
        JSON.stringify({ workspace_root: workspace, jobs: [job], sessions: {} })
      );
    save();
    const trajectoryId = path.basename(dir);
    const list = async () =>
      (
        await executeControlAction({
          workspace,
          action: 'trajectory:jobs',
          payload: { trajectoryId },
        })
      ).body.jobs[0];
    const remove = (card, extra = {}) =>
      executeControlAction({
        action: 'delete',
        workspace,
        payload: {
          ids: [id],
          trajectoryId,
          executionId: card.execution_id,
          recoveryRevision: card.recovery.revision,
          ...extra,
        },
      });
    const card = await list();
    job.archived_at = '2026-12-31T01:00:00Z';
    save();
    const before = fs.readFileSync(file, 'utf8');
    assert.equal((await remove(card)).status, 409);
    const fresh = await list();
    assert.equal((await remove(fresh, { executionId: 'other' })).status, 409);
    assert.equal((await remove(fresh, { ids: [id, 'other'] })).status, 409);
    assert.equal(fs.readFileSync(file, 'utf8'), before);
    const other = { ...job, id: 'other' };
    fs.writeFileSync(
      file,
      JSON.stringify({ workspace_root: workspace, jobs: [job, other], sessions: {} })
    );
    const cards = (
      await executeControlAction({
        workspace,
        action: 'trajectory:jobs',
        payload: { trajectoryId },
      })
    ).body.jobs;
    const selections = cards.map((row) => ({
      id: row.id,
      executionId: row.execution_id,
      recoveryRevision: row.recovery.revision,
    }));
    const batch = (items) =>
      executeControlAction({
        workspace,
        action: 'delete',
        payload: { trajectoryId, ids: cards.map((row) => row.id), selections: items },
      });
    const snapshot = fs.readFileSync(file, 'utf8');
    assert.equal(
      (await batch([selections[0], { ...selections[1], recoveryRevision: 'old' }])).status,
      409
    );
    assert.equal((await batch(selections.slice().reverse())).status, 409);
    assert.equal(fs.readFileSync(file, 'utf8'), snapshot);
    assert.deepEqual((await batch(selections)).body.deleted.sort(), [id, 'other']);
    save();
    assert.deepEqual((await remove(fresh)).body.deleted, [id]);
    assert.equal(bridge.getNativeCoreStatus().backend, 'rust');
    assert.equal((await remove(fresh)).ok, false);
  }
);
