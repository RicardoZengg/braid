import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { BRAID_BIN as BIN, FAKE_FILES } from '../helpers/paths.mjs';
import { rmTree } from '../helpers/windows.mjs';
import { resolveTargetBinary, savePinnedTargets } from '../../src/targets.mjs';

const { agy: FAKE_AGY, codex: FAKE_CODEX } = FAKE_FILES;

function makeTempGitRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'braid-test-'));
  spawnSync('git', ['init', '-q'], { cwd: dir });
  spawnSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
  spawnSync('git', ['config', 'user.name', 'Test'], { cwd: dir });
  fs.writeFileSync(path.join(dir, 'README.md'), '# temp repo\n');
  spawnSync('git', ['add', 'README.md'], { cwd: dir });
  spawnSync('git', ['commit', '-q', '-m', 'init'], { cwd: dir });
  return dir;
}

function runBraid(args, { cwd, env = {}, input } = {}) {
  const cfgDir = `${cwd}-braid-cfg`;
  const r = spawnSync(process.execPath, [BIN, ...args], {
    cwd,
    input,
    encoding: 'utf8',
    env: {
      ...process.env,
      AGY_BIN: FAKE_AGY,
      CODEX_BIN: FAKE_CODEX,
      BRAID_CONFIG_DIR: cfgDir,
      ...env,
    },
  });
  return {
    code: r.status ?? -1,
    stdout: r.stdout || '',
    stderr: r.stderr || '',
  };
}

async function waitForPath(target, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(target)) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`timed out after ${timeoutMs}ms waiting for ${target}`);
}

test('send -> observe -> wait -> continue lifecycle on codex keeps git status clean', async () => {
  const repo = makeTempGitRepo();
  const gateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'braid-codex-gate-'));
  const readyFile = path.join(gateDir, 'ready');
  const releaseFile = path.join(gateDir, 'release');
  try {
    const sendRes = runBraid(
      [
        'send',
        '--to',
        'codex',
        '--readonly',
        '--json',
        '--prompt',
        'Inspect --flag literal safely',
      ],
      {
        cwd: repo,
        env: { FAKE_CODEX_READY_FILE: readyFile, FAKE_CODEX_RELEASE_FILE: releaseFile },
      }
    );
    assert.equal(sendRes.code, 0, sendRes.stderr);
    const { job_id: jobId } = JSON.parse(sendRes.stdout);
    assert.match(jobId, /^codex-/);

    // The fake worker holds its result until we release it, so a short wait must see `running`.
    await waitForPath(readyFile, 15_000);
    const shortWait = runBraid(['wait', jobId, '--timeout', '50ms'], { cwd: repo });
    assert.equal(shortWait.code, 2, shortWait.stderr);
    const snap = JSON.parse(shortWait.stdout);
    assert.equal(snap.status, 'running');
    assert.ok(Buffer.byteLength(shortWait.stdout, 'utf8') <= 8192);

    fs.writeFileSync(releaseFile, 'release\n');

    // Full wait collects output with exit 0
    const doneWait = runBraid(['wait', jobId, '--timeout', '20s'], { cwd: repo });
    assert.equal(doneWait.code, 0, doneWait.stderr);
    assert.match(doneWait.stdout, /codex_model=gpt-6\.2-sol/);
    assert.match(doneWait.stdout, /Access mode: READ-ONLY/);
    assert.match(doneWait.stdout, /Inspect --flag literal safely/);

    // Terminal observe never leaks full result body and stays <= 8 KiB
    const obs = runBraid(['observe', jobId], { cwd: repo });
    assert.equal(obs.code, 0);
    const obsJson = JSON.parse(obs.stdout);
    assert.equal(obsJson.status, 'done');
    assert.equal(obsJson.result_available, true);
    assert.ok(!obs.stdout.includes('Inspect --flag literal safely'));

    // Continue with `--last` reuses `codex-thread-999` via `codex exec resume`
    // (which enforces no -C/-s!)
    const cont = runBraid(
      ['continue', '--last', '--to', 'codex', '--json', '--prompt', 'Follow-up check'],
      {
        cwd: repo,
      }
    );
    assert.equal(cont.code, 0, cont.stderr);
    const { job_id: job2, conversation_id: convId } = JSON.parse(cont.stdout);
    assert.equal(convId, 'codex-thread-999');

    const wait2 = runBraid(['wait', job2, '--timeout', '20s'], { cwd: repo });
    assert.equal(wait2.code, 0, wait2.stderr);
    assert.match(wait2.stdout, /resumed=true thread=codex-thread-999/);
    assert.match(wait2.stdout, /interactive_resume: codex resume codex-thread-999/);

    // Verify workspace directory was never polluted with `.braid/`
    assert.equal(fs.existsSync(path.join(repo, '.braid')), false);
    const gitSt = spawnSync('git', ['status', '--porcelain'], { cwd: repo, encoding: 'utf8' });
    assert.equal(gitSt.stdout.trim(), '');
  } finally {
    rmTree(repo);
    rmTree(`${repo}-braid-cfg`);
    rmTree(gateDir);
  }
});

test('writable dirty context + workspace delta vs --readonly guard warning vs --raw', () => {
  const repo = makeTempGitRepo();
  try {
    // Pre-existing dirty file
    fs.writeFileSync(path.join(repo, 'dirty.txt'), 'user uncommitted\n');

    const sendRw = runBraid(['send', '--to', 'agy', '--json', '--prompt', 'Add generated.txt'], {
      cwd: repo,
      env: { FAKE_AGY_TOUCH_FILE: 'generated.txt' },
    });
    assert.equal(sendRw.code, 0, sendRw.stderr);
    const { job_id: rwId } = JSON.parse(sendRw.stdout);
    const rwOut = runBraid(['wait', rwId, '--timeout', '10s'], { cwd: repo });
    assert.equal(rwOut.code, 0, rwOut.stderr);
    assert.match(rwOut.stdout, /Pre-existing dirty workspace paths/);
    assert.match(rwOut.stdout, /dirty\.txt/);
    assert.match(rwOut.stdout, /\[braid workspace delta\]/);
    assert.match(rwOut.stdout, /generated\.txt/);

    // Readonly violation emits explicit guard warning
    const sendRo = runBraid(
      ['send', '--to', 'agy', '--readonly', '--json', '--prompt', 'Inspect only'],
      {
        cwd: repo,
        env: { FAKE_AGY_TOUCH_FILE: 'rogue.txt' },
      }
    );
    const { job_id: roId } = JSON.parse(sendRo.stdout);
    const roOut = runBraid(['wait', roId, '--timeout', '10s'], { cwd: repo });
    assert.equal(roOut.code, 0);
    assert.match(roOut.stdout, /\[braid warning\] Job ran with --readonly/);
    assert.match(roOut.stdout, /rogue\.txt/);

    // --raw skips protocol envelope completely
    const sendRaw = runBraid(
      ['send', '--to', 'agy', '--raw', '--json', '--prompt', 'EXACT_RAW_PAYLOAD'],
      {
        cwd: repo,
      }
    );
    const { job_id: rawId } = JSON.parse(sendRaw.stdout);
    const rawOut = runBraid(['wait', rawId, '--timeout', '10s'], { cwd: repo });
    assert.equal(rawOut.code, 0);
    assert.ok(!rawOut.stdout.includes('[braid delegation context]'));
    assert.match(rawOut.stdout, /prompt_echo=EXACT_RAW_PAYLOAD/);
  } finally {
    rmTree(repo);
    rmTree(`${repo}-braid-cfg`);
  }
});

test('cancel and resumable timeout (attention exit code 5)', () => {
  const repo = makeTempGitRepo();
  try {
    // 1. Cancel a hanging job -> exit code 4
    const hang = runBraid(['send', '--to', 'codex', '--json', '--prompt', 'Long task'], {
      cwd: repo,
      env: { FAKE_CODEX_HANG: '1' },
    });
    const { job_id: hangId } = JSON.parse(hang.stdout);
    const cancelRes = runBraid(['cancel', hangId], { cwd: repo });
    assert.equal(cancelRes.code, 0, cancelRes.stderr);
    const canceledWait = runBraid(['wait', hangId, '--timeout', '2s'], { cwd: repo });
    assert.equal(canceledWait.code, 4);

    // 2. Timeout after session started -> status=attention, exit code 5
    const slow = runBraid(
      ['send', '--to', 'agy', '--timeout', '300ms', '--json', '--prompt', 'Slow task'],
      {
        cwd: repo,
        env: { FAKE_AGY_HANG: '1' },
      }
    );
    const { job_id: slowId } = JSON.parse(slow.stdout);
    const attnWait = runBraid(['wait', slowId, '--timeout', '15s'], { cwd: repo });
    assert.equal(attnWait.code, 5, attnWait.stdout);
    assert.match(attnWait.stdout, /Job needs attention/);
    assert.match(attnWait.stdout, /continue --id/);
  } finally {
    rmTree(repo);
    rmTree(`${repo}-braid-cfg`);
  }
});

test('layered config (global -> trajectory -> workspace) and events.jsonl retention', () => {
  const repo = makeTempGitRepo();
  try {
    // 1. Default config with zero files on disk: agy uses gemini-4-hydrogen-medium + unrestricted
    const cfg0 = runBraid(['config', '--json'], { cwd: repo });
    assert.equal(cfg0.code, 0, cfg0.stderr);
    const parsed0 = JSON.parse(cfg0.stdout);
    assert.deepEqual(parsed0.loaded_files, []);
    assert.equal(parsed0.effective_config.permissions, 'unrestricted');
    assert.equal(parsed0.effective_config.defaults.agy.model, 'gemini-4-hydrogen-medium');
    assert.ok(parsed0.trajectory_dir.includes(path.join('trajectories', path.basename(repo))));

    // 2. Initialize trajectory-level config and override agy default model
    const initTraj = runBraid(['config', '--init', '--trajectory', '--json'], { cwd: repo });
    assert.equal(initTraj.code, 0, initTraj.stderr);
    const trajCfgFile = JSON.parse(initTraj.stdout).initialized;
    fs.writeFileSync(
      trajCfgFile,
      JSON.stringify({
        defaults: { agy: { model: 'gemini-4-carbon-medium' } },
        mappings: { agy: { myflash: 'gemini-3.8-flash-high' } },
      })
    );

    const sendTraj = runBraid(
      ['send', '--to', 'agy', '--json', '--prompt', 'Check trajectory config'],
      { cwd: repo }
    );
    assert.equal(sendTraj.code, 0, sendTraj.stderr);
    const sendTrajInfo = JSON.parse(sendTraj.stdout);
    assert.equal(sendTrajInfo.model, 'gemini-4-carbon-medium');
    assert.equal(sendTrajInfo.permissions, 'unrestricted');
    const waitTraj = runBraid(['wait', sendTrajInfo.job_id, '--timeout', '10s'], { cwd: repo });
    assert.equal(waitTraj.code, 0, waitTraj.stderr);
    assert.match(
      waitTraj.stdout,
      /agy_model=gemini-4-carbon-medium.*skip_perms=true sandbox=false/
    );

    // Verify raw trajectory JSONL (`<job_id>.events.jsonl`) is retained in `trajectory_dir/jobs/`!
    const retainedEvents = path.join(
      parsed0.trajectory_dir,
      'jobs',
      `${sendTrajInfo.job_id}.events.jsonl`
    );
    assert.equal(fs.existsSync(retainedEvents), true);

    // 3. Workspace `.braid/config.json` overrides trajectory config (and can opt into restricted)
    fs.mkdirSync(path.join(repo, '.braid'), { recursive: true });
    fs.writeFileSync(
      path.join(repo, '.braid', 'config.json'),
      JSON.stringify({
        permissions: 'restricted',
        defaults: { agy: { model: 'myflash' } },
      })
    );

    const sendWs = runBraid(
      ['send', '--to', 'agy', '--json', '--prompt', 'Check workspace config'],
      { cwd: repo }
    );
    assert.equal(sendWs.code, 0, sendWs.stderr);
    const sendWsInfo = JSON.parse(sendWs.stdout);
    assert.equal(sendWsInfo.model, 'gemini-3.8-flash-high');
    assert.equal(sendWsInfo.permissions, 'restricted');
    const waitWs = runBraid(['wait', sendWsInfo.job_id, '--timeout', '10s'], { cwd: repo });
    assert.equal(waitWs.code, 0, waitWs.stderr);
    assert.match(waitWs.stdout, /agy_model=gemini-3\.8-flash-high.*skip_perms=false sandbox=true/);

    // 4. Explicit `--unrestricted` CLI flag overrides workspace `"permissions": "restricted"`
    const sendOverride = runBraid(
      ['send', '--to', 'agy', '--unrestricted', '--json', '--prompt', 'CLI override'],
      {
        cwd: repo,
      }
    );
    assert.equal(JSON.parse(sendOverride.stdout).permissions, 'unrestricted');
    runBraid(['wait', JSON.parse(sendOverride.stdout).job_id, '--timeout', '10s'], { cwd: repo });
  } finally {
    rmTree(repo);
    rmTree(`${repo}-braid-cfg`);
  }
});

test('sparse config --init writes {} and config --json exposes override provenance', () => {
  const repo = makeTempGitRepo();
  try {
    // 1. Initialize global config with --init --global -> writes sparse {}
    const initGlobal = runBraid(['config', '--init', '--global', '--json'], { cwd: repo });
    assert.equal(initGlobal.code, 0, initGlobal.stderr);
    const globalPath = JSON.parse(initGlobal.stdout).initialized;
    assert.equal(fs.readFileSync(globalPath, 'utf8'), '{}\n');

    // 2. Sparse global config leaves overrides empty and preserves builtin effective_config
    const cfgSparse = runBraid(['config', '--json'], { cwd: repo });
    assert.equal(cfgSparse.code, 0, cfgSparse.stderr);
    const parsedSparse = JSON.parse(cfgSparse.stdout);
    assert.deepEqual(parsedSparse.loaded_files, [globalPath]);
    assert.deepEqual(parsedSparse.overrides, {});
    assert.deepEqual(parsedSparse.sources, [{ scope: 'global', path: globalPath, keys: [] }]);
    assert.equal(parsedSparse.effective_config.defaults.agy.model, 'gemini-4-hydrogen-medium');

    // 3. Trajectory + workspace overrides report exact winning provenance
    const initTraj = runBraid(['config', '--init', '--trajectory', '--json'], { cwd: repo });
    const trajPath = JSON.parse(initTraj.stdout).initialized;
    assert.equal(fs.readFileSync(trajPath, 'utf8'), '{}\n');
    fs.writeFileSync(
      trajPath,
      JSON.stringify({ defaults: { agy: { model: 'carbon' }, codex: { model: 'terra' } } })
    );

    const initWs = runBraid(['config', '--init', '--workspace', '--json'], { cwd: repo });
    const wsPath = JSON.parse(initWs.stdout).initialized;
    assert.equal(fs.readFileSync(wsPath, 'utf8'), '{}\n');
    fs.writeFileSync(wsPath, JSON.stringify({ defaults: { agy: { model: 'hydrogen' } } }));

    const cfgLayered = runBraid(['config', '--json'], { cwd: repo });
    assert.equal(cfgLayered.code, 0, cfgLayered.stderr);
    const parsedLayered = JSON.parse(cfgLayered.stdout);
    assert.deepEqual(parsedLayered.overrides['defaults.agy.model'], {
      value: 'hydrogen',
      source: wsPath,
      scope: 'workspace',
    });
    assert.deepEqual(parsedLayered.overrides['defaults.codex.model'], {
      value: 'terra',
      source: trajPath,
      scope: 'trajectory',
    });

    // 4. --init --workspace --force resets to sparse {}
    const resetWs = runBraid(['config', '--init', '--workspace', '--force', '--json'], {
      cwd: repo,
    });
    assert.equal(resetWs.code, 0, resetWs.stderr);
    assert.equal(fs.readFileSync(wsPath, 'utf8'), '{}\n');
  } finally {
    rmTree(repo);
    rmTree(`${repo}-braid-cfg`);
  }
});

test('disabled agents block send/ask/flow fast and maxRetainedJobs prunes excess', () => {
  const repo = makeTempGitRepo();
  try {
    const wsCfgDir = path.join(repo, '.braid');
    fs.mkdirSync(wsCfgDir, { recursive: true });
    fs.writeFileSync(
      path.join(wsCfgDir, 'config.json'),
      JSON.stringify({
        maxRetainedJobs: 2,
        agents: { codex: { enabled: false }, flow: { enabled: false } },
      })
    );

    const blockedSend = runBraid(['send', '--to', 'codex', '--prompt', 'hello'], { cwd: repo });
    assert.notEqual(blockedSend.code, 0);
    assert.match(blockedSend.stderr, /target "codex" is disabled in Braid settings/u);

    const blockedAsk = runBraid(['ask', '--to', 'codex', '--prompt', 'hello'], { cwd: repo });
    assert.notEqual(blockedAsk.code, 0);
    assert.match(blockedAsk.stderr, /target "codex" is disabled in Braid settings/u);

    const flowFile = path.join(wsCfgDir, 'flows', 'dummy.mjs');
    fs.mkdirSync(path.dirname(flowFile), { recursive: true });
    fs.writeFileSync(flowFile, 'export default async function () { return "ok"; }\n');
    const blockedFlow = runBraid(['flow', 'dummy', '--prompt', 'run'], { cwd: repo });
    assert.notEqual(blockedFlow.code, 0);
    assert.match(blockedFlow.stderr, /target "flow" is disabled in Braid settings/u);

    // Enabled target (agy) succeeds and respects maxRetainedJobs = 2
    for (let i = 1; i <= 3; i += 1) {
      const s = runBraid(['send', '--to', 'agy', '--json', '--prompt', `Job ${i}`], {
        cwd: repo,
      });
      assert.equal(s.code, 0, s.stderr);
      const id = JSON.parse(s.stdout).job_id;
      const w = runBraid(['wait', id, '--timeout', '10s'], { cwd: repo });
      assert.equal(w.code, 0, w.stderr);
    }
    const statusOut = runBraid(['status'], { cwd: repo });
    assert.equal(statusOut.code, 0, statusOut.stderr);
    const rows = statusOut.stdout
      .trim()
      .split(/\r?\n/u)
      .filter((l) => l.startsWith('agy-'));
    assert.equal(rows.length, 2);
  } finally {
    rmTree(repo);
    rmTree(`${repo}-braid-cfg`);
  }
});

test('resolveTargetBinary prefers ENV > PATH > pinned targets.json fallback', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'braid-target-order-'));
  const saved = {
    BRAID_HOME: process.env.BRAID_HOME,
    BRAID_CONFIG_DIR: process.env.BRAID_CONFIG_DIR,
    CODEX_BIN: process.env.CODEX_BIN,
    PATH: process.env.PATH,
  };
  try {
    const binName = process.platform === 'win32' ? 'codex.cmd' : 'codex';
    const mkBin = (sub) => {
      const dir = path.join(tmp, sub);
      fs.mkdirSync(dir, { recursive: true });
      const file = path.join(dir, binName);
      fs.writeFileSync(file, process.platform === 'win32' ? '@echo off\r\n' : '#!/bin/sh\n');
      if (process.platform !== 'win32') fs.chmodSync(file, 0o755);
      return { dir, file };
    };
    const pinnedBin = mkBin('pinned-old');
    const pathBin = mkBin('path-new');
    const envBin = mkBin('env-override');
    const emptyDir = path.join(tmp, 'empty-path');
    fs.mkdirSync(emptyDir, { recursive: true });

    process.env.BRAID_HOME = path.join(tmp, 'braid-home');
    delete process.env.BRAID_CONFIG_DIR;
    delete process.env.CODEX_BIN;
    savePinnedTargets({ codex: { binary: pinnedBin.file, version: '0.172.0', phase: 1 } });

    // PATH wins over stale pinned targets.json
    process.env.PATH = pathBin.dir;
    assert.equal(path.resolve(resolveTargetBinary('codex')), path.resolve(pathBin.file));

    // Stripped PATH falls back to pinned targets.json
    process.env.PATH = emptyDir;
    assert.equal(path.resolve(resolveTargetBinary('codex')), path.resolve(pinnedBin.file));

    // Explicit env var wins over both PATH and pinned targets.json
    process.env.PATH = pathBin.dir;
    process.env.CODEX_BIN = envBin.file;
    assert.equal(path.resolve(resolveTargetBinary('codex')), path.resolve(envBin.file));
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmTree(tmp);
  }
});
