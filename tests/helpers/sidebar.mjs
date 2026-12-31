import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import childProcess, { spawnSync } from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { BRAID_BIN, FAKE_FILES } from './paths.mjs';
import { loadState } from './state.mjs';
import { rmTree } from './windows.mjs';

const { agy: FAKE_AGY, codex: FAKE_CODEX } = FAKE_FILES;

// 保留入口默认的 PID 检查和进程表解析，只替换系统命令的返回值。
export function mockWorkerTable(t, readBorn) {
  const native = childProcess.spawnSync;
  const table = t.mock.method(childProcess, 'spawnSync', (cmd, args, ...rest) => {
    const windows = cmd === 'powershell' && args.at(-1).includes('GetProcesses()');
    if (!windows && !(cmd === 'ps' && args[0] === '-axo')) return native(cmd, args, ...rest);
    const born = readBorn();
    const stdout = born ? `${process.pid} 1 ${windows ? '' : '1 '}${born}\n` : '';
    return { status: 0, stdout };
  });
  syncBuiltinESMExports();
  t.after(() => {
    table.mock.restore();
    syncBuiltinESMExports();
  });
}

export function recoveryTarget(job, evidence) {
  return {
    trajectoryId: job.trajectory_id,
    executionId: job.execution_id,
    recoveryRevision: job.recovery.revision,
    ...(evidence?.approval_revision && { approvalRevision: evidence.approval_revision }),
  };
}

// worker 与目标身份由子进程异步发布；等目标启动后再取取消快照，避免跨平台竞态。
export async function cancelTarget(readJob) {
  const deadline = Date.now() + 45000;
  do {
    const job = await readJob();
    if (job?.worker_state === 'matched' && job.execution_started_at) {
      // 两次相同版本可能都早于首次异步取证，等假驱动的身份落盘再读列表。
      const target = loadState(job.workspace_root).jobs.find((item) => item.id === job.id);
      if (
        target?.target_identity?.born &&
        target.target_identity.pid === target.target_pid &&
        (!['codex', 'agy'].includes(target.target) || Boolean(target.conversation_id))
      ) {
        const fresh = await readJob();
        if (fresh?.worker_state === 'matched' && fresh.execution_id === job.execution_id)
          return recoveryTarget(fresh);
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  } while (Date.now() < deadline);
  assert.fail('Worker did not publish a matched startup record');
}

export function cancelJob(cwd, home, id) {
  return runBraidInHome(['cancel', id], { cwd, home });
}

export async function withTempWorkspaces(count, fn) {
  const repos = [];
  for (let i = 0; i < count; i += 1) {
    const repo = fs.realpathSync.native(
      fs.mkdtempSync(path.join(os.tmpdir(), `braid-sidebar-${i}-`))
    );
    const init = spawnSync('git', ['-c', 'core.fsmonitor=false', 'init', '-q'], {
      cwd: repo,
      encoding: 'utf8',
      windowsHide: true,
    });
    assert.equal(init.status, 0, init.stderr || 'git init failed');
    repos.push(repo);
  }
  const home = fs.realpathSync.native(
    fs.mkdtempSync(path.join(os.tmpdir(), 'braid-sidebar-home-'))
  );
  const prevHome = process.env.BRAID_HOME;
  process.env.BRAID_HOME = home;
  let cleanupErr = null;
  try {
    await fn({ repos, home });
  } finally {
    if (prevHome === undefined) delete process.env.BRAID_HOME;
    else process.env.BRAID_HOME = prevHome;
    for (const dir of [...repos, home]) {
      try {
        rmTree(dir);
      } catch (err) {
        if (!cleanupErr) cleanupErr = err;
      }
    }
  }
  if (cleanupErr) throw cleanupErr;
}

export async function withTempWorkspace(fn) {
  return withTempWorkspaces(1, ({ repos, home }) => fn({ repo: repos[0], home }));
}

export function runBraidInHome(args, { cwd, home, env = {} }) {
  const r = spawnSync(process.execPath, [BRAID_BIN, ...args], {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    env: {
      ...process.env,
      BRAID_BIN,
      BRAID_HOME: home,
      BRAID_CONFIG_DIR: home,
      AGY_BIN: FAKE_AGY,
      CODEX_BIN: FAKE_CODEX,
      BRAID_CALLER_HOST: '',
      BRAID_CALLER_SESSION_ID: '',
      BRAID_CALLER_SESSION_TITLE: '',
      ANTIGRAVITY_CONVERSATION_ID: '',
      ANTIGRAVITY_LS_ADDRESS: '',
      ANTIGRAVITY_CSRF_TOKEN: '',
      ANTIGRAVITY_SIDECAR_WEB_PORT: '',
      ANTIGRAVITY_SIDECAR_UI_TOKEN: '',
      CODEX_THREAD_ID: '',
      DSH_SESSION_ID: '',
      ...env,
    },
  });
  return { code: r.status ?? -1, stdout: r.stdout || '', stderr: r.stderr || '' };
}

export function loadDshClientModule(clientCode, { runEffects = false, firstRefCurrent } = {}) {
  let loadedModule = null;
  let firstRef = true;
  const prevWin = globalThis.window;
  globalThis.window = {
    __ModuleLoader__: {
      load(def) {
        assert.equal(def.id, 'braid-dsh');
        loadedModule = def.factory((modName) => {
          assert.equal(modName, 'react');
          return {
            Fragment: 'Fragment',
            Component: class {},
            createElement: (type, props, ...children) => ({ type, props, children }),
            useCallback: (fn) => fn,
            useRef: (v) => {
              if (firstRef && firstRefCurrent !== undefined) {
                firstRef = false;
                return { current: firstRefCurrent };
              }
              return { current: v };
            },
            useEffect: runEffects ? (fn) => fn() : () => {},
          };
        });
      },
    },
  };
  try {
    new Function(clientCode)();
  } finally {
    if (prevWin === undefined) delete globalThis.window;
    else globalThis.window = prevWin;
  }
  return loadedModule;
}
