import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { dispatchSend } from '../../src/dispatch-service.mjs';
import { executeControlAction } from '../../src/control-actions.mjs';
import { listManagedWorktrees } from '../../src/worktree.mjs';
import * as sidebarState from '../../src/sidebar-state.mjs';
import * as sidebarDetail from '../../src/sidebar-detail.mjs';
import * as modelCatalog from '../../src/model-catalog.mjs';
import * as modelParsers from '../../src/model-parsers.mjs';
import * as jobEventsStream from '../../src/job-events-stream.mjs';
import * as jobEventsNormalizers from '../../src/job-events-normalizers.mjs';
import * as sidecarSse from '../../src/sidecar/sse.mjs';
import * as sidecarSseWatch from '../../src/sidecar/sse-watch.mjs';
import * as dshSessionResolve from '../../dsh/session-resolve.mjs';
import { FAKE_FILES } from '../helpers/paths.mjs';
import { runBraidInHome, withTempWorkspace } from '../helpers/sidebar.mjs';

function git(cwd, args) {
  const res = spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true });
  assert.equal(res.status, 0, res.stderr || `git ${args.join(' ')} failed`);
}

function initCommit(repo) {
  git(repo, ['config', 'user.email', 'test@braid.local']);
  git(repo, ['config', 'user.name', 'Braid Test']);
  fs.writeFileSync(path.join(repo, 'README.md'), '# test\n', 'utf8');
  git(repo, ['add', 'README.md']);
  git(repo, ['commit', '-m', 'init']);
}

async function withFakeTargetEnv(home, fn) {
  const keys = [
    'CODEX_BIN',
    'AGY_BIN',
    'BRAID_CONFIG_DIR',
    'BRAID_CALLER_HOST',
    'BRAID_CALLER_SESSION_ID',
  ];
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  process.env.CODEX_BIN = FAKE_FILES.codex;
  process.env.AGY_BIN = FAKE_FILES.agy;
  process.env.BRAID_CONFIG_DIR = home;
  delete process.env.BRAID_CALLER_HOST;
  delete process.env.BRAID_CALLER_SESSION_ID;
  try {
    return await fn();
  } finally {
    for (const key of keys) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  }
}

test('dispatchSend launches a detached fake job and returns structured result', async () => {
  await withTempWorkspace(async ({ repo, home }) => {
    await withFakeTargetEnv(home, async () => {
      const res = dispatchSend({
        to: 'codex',
        prompt: 'STRUCTURED_DISPATCH_OK',
        cwd: repo,
        readonly: true,
        restricted: true,
        timeout: '30m',
        callerHost: 'agy',
        callerSessionId: 'sess-structured-1',
        callerSessionTitle: 'Structured session',
      });
      assert.match(res.record.id, /^codex-/u);
      assert.equal(res.record.target, 'codex');
      assert.equal(res.record.readonly, true);
      assert.equal(res.record.permissions, 'restricted');
      assert.equal(res.record.caller_host, 'agy');
      assert.equal(res.record.caller_session_id, 'sess-structured-1');
      assert.equal(res.timeout, '30m');
      assert.equal(fs.realpathSync.native(res.root), fs.realpathSync.native(repo));
      assert.match(res.summary, /target=codex, access=readonly, permissions=restricted/u);

      const waited = runBraidInHome(['wait', res.record.id, '--timeout', '20s'], {
        cwd: repo,
        home,
      });
      assert.equal(waited.code, 0, waited.stderr);
      assert.match(waited.stdout, /STRUCTURED_DISPATCH_OK/u);
    });
  });
});

test('dispatchSend throws regular Error on invalid input without process.exit', async () => {
  await withTempWorkspace(async ({ repo, home }) => {
    await withFakeTargetEnv(home, async () => {
      const origExit = process.exit;
      let exitCalled = false;
      process.exit = () => {
        exitCalled = true;
        throw new Error('process.exit should not be called');
      };
      try {
        assert.throws(() => dispatchSend({ prompt: 'hi', cwd: repo }), /requires `--to/u);
        assert.throws(() => dispatchSend({ to: '  ', prompt: 'hi', cwd: repo }), /requires `--to/u);
        assert.throws(() => dispatchSend({ to: 'nope', prompt: 'hi', cwd: repo }), /unknown/u);
        assert.throws(() => dispatchSend({ to: 'codex', prompt: '', cwd: repo }), /empty/u);
        assert.throws(() => dispatchSend({ to: 'codex', prompt: '   ', cwd: repo }), /empty/u);
        assert.throws(
          () =>
            dispatchSend({
              to: 'codex',
              prompt: 'hi',
              cwd: repo,
              restricted: true,
              unrestricted: true,
            }),
          /cannot combine/u
        );
        assert.throws(
          () => dispatchSend({ to: 'codex', prompt: 'hi', cwd: repo, timeout: '0' }),
          /invalid timeout/u
        );
        assert.throws(
          () => dispatchSend({ to: 'codex', prompt: 'hi', cwd: repo, timeout: '121m' }),
          /exceeds maximum/u
        );
        assert.throws(
          () => dispatchSend({ to: 'codex', prompt: 'hi', cwd: repo, model: {} }),
          /Invalid model/u
        );
        assert.equal(exitCalled, false);
      } finally {
        process.exit = origExit;
      }
    });
  });
});

test('dispatchSend cleans up created worktree on launch error and invokes onNotice', async () => {
  await withTempWorkspace(async ({ repo, home }) => {
    initCommit(repo);
    await withFakeTargetEnv(home, async () => {
      const cfgPath = path.join(home, 'config.json');
      fs.writeFileSync(cfgPath, JSON.stringify({ agents: { codex: { enabled: false } } }));
      assert.throws(
        () =>
          dispatchSend({
            to: 'codex',
            prompt: 'should rollback worktree',
            cwd: repo,
            worktree: 'rollback-case',
          }),
        /disabled/u
      );
      assert.equal(listManagedWorktrees(repo).worktrees.length, 0);

      fs.unlinkSync(cfgPath);
      const uncommittedDir = path.join(repo, 'packages', 'draft-only');
      fs.mkdirSync(uncommittedDir, { recursive: true });
      const notices = [];
      const res = dispatchSend({
        to: 'codex',
        prompt: 'WORKTREE_NOTICE_OK',
        cwd: uncommittedDir,
        readonly: true,
        worktree: 'notice-case',
        onNotice: (msg) => notices.push(msg),
      });
      assert.equal(notices.length, 1);
      assert.match(notices[0], /does not contain "packages[/\\]draft-only" at HEAD/u);
      assert.equal(res.record.cwd, res.record.worktree_path);

      const waited = runBraidInHome(['wait', res.record.id, '--timeout', '20s'], {
        cwd: repo,
        home,
      });
      assert.equal(waited.code, 0, waited.stderr);
      assert.match(waited.stdout, /WORKTREE_NOTICE_OK/u);
    });
  });
});

test('executeControlAction send launches cleanly and returns 400 on invalid input', async () => {
  await withTempWorkspace(async ({ repo, home }) => {
    await withFakeTargetEnv(home, async () => {
      const okRes = await executeControlAction({
        action: 'send',
        workspace: repo,
        sessionId: 'ctl-sess-1',
        currentHost: 'dsh',
        payload: {
          to: 'codex',
          prompt: 'CONTROL_ACTION_SEND_OK',
          readonly: true,
          timeout: '15m',
        },
      });
      assert.equal(okRes.ok, true, JSON.stringify(okRes));
      assert.equal(okRes.status, 200);
      assert.equal(okRes.body.ok, true);
      assert.ok(okRes.body.job_id);
      assert.equal(okRes.body.job.id, okRes.body.job_id);
      assert.equal(okRes.body.job.caller_host, 'dsh');
      assert.equal(okRes.body.job.caller_session_id, 'ctl-sess-1');

      const waited = runBraidInHome(['wait', okRes.body.job_id, '--timeout', '20s'], {
        cwd: repo,
        home,
      });
      assert.equal(waited.code, 0, waited.stderr);
      assert.match(waited.stdout, /CONTROL_ACTION_SEND_OK/u);

      const badCases = [
        { workspace: null, payload: { to: 'codex', prompt: 'hi' } },
        { workspace: repo, payload: { prompt: 'missing target' } },
        { workspace: repo, payload: { to: 'codex', prompt: '   ' } },
        {
          workspace: repo,
          payload: { to: 'codex', prompt: 'hi', restricted: true, unrestricted: true },
        },
        { workspace: repo, payload: { to: 'codex', prompt: 'hi', timeout: 'invalid' } },
      ];
      for (const bad of badCases) {
        const res = await executeControlAction({ action: 'send', ...bad });
        assert.equal(res.ok, false, JSON.stringify(bad));
        assert.equal(res.status, 400);
        assert.equal(res.body.ok, false);
        assert.ok(typeof res.body.error === 'string' && res.body.error.length > 0);
      }
    });
  });
});

test('split core modules preserve original exports and expose extracted seams', () => {
  for (const key of [
    'readBoardJobDetail',
    'readIncrementalDetail',
    'buildDetailThreadTurns',
    'extractPromptAndEnvelope',
    'buildHandedOffFromMeta',
    'extractReinjectFields',
  ]) {
    assert.equal(typeof sidebarDetail[key], 'function');
    assert.equal(sidebarState[key], sidebarDetail[key]);
  }
  for (const key of [
    'parseAgyModels',
    'parseCodexModelsCache',
    'parseDshProfileModels',
    'mergeModelLists',
    'sortEfforts',
    'cleanScalar',
  ]) {
    assert.equal(typeof modelParsers[key], 'function');
    assert.equal(modelCatalog[key], modelParsers[key]);
  }
  for (const key of [
    'normalizeDshEvent',
    'normalizeCodexEvent',
    'normalizeClaudeEvent',
    'normalizeAgyStepUpdate',
    'normalizeGenericEvent',
    'dispatchEvent',
  ]) {
    assert.equal(typeof jobEventsNormalizers[key], 'function');
    assert.equal(jobEventsStream[key], jobEventsNormalizers[key]);
  }
  for (const key of [
    'createReleasedDirSet',
    'attachDirFsWatch',
    'createDirWatcherRegistry',
    'createPendingDirPoller',
    'statDirIdentity',
    'dirWatchTargets',
    'isSameDirKey',
  ]) {
    assert.equal(typeof sidecarSseWatch[key], 'function');
    assert.equal(sidecarSse[key], sidecarSseWatch[key]);
  }
  for (const key of [
    'extractDshSessionTitle',
    'collectLiveDshTitles',
    'resolveRecordedSessionCwd',
    'resolveLatestWorkspaceCwd',
    'resolveSessionCwd',
    'resolveSessionId',
  ]) {
    assert.equal(typeof dshSessionResolve[key], 'function');
  }
});
