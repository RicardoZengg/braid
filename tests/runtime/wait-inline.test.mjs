import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { BRAID_BIN as BIN, FAKE_FILES } from '../helpers/paths.mjs';
import { rmTree } from '../helpers/windows.mjs';

const { agy: FAKE_AGY, codex: FAKE_CODEX } = FAKE_FILES;

function makeTempGitRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'braid-wait-test-'));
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

test('send/continue/restart --wait settle in one command and propagate exit codes', () => {
  const repo = makeTempGitRepo();
  const cfgDir = `${repo}-braid-cfg`;
  const env = { BRAID_HOME: cfgDir, BRAID_NO_UPDATE_CHECK: '1' };
  try {
    const badCombo = runBraid(
      ['send', '--to', 'codex', '--wait', '--json', '--prompt', 'Reject combo'],
      { cwd: repo, env }
    );
    assert.equal(badCombo.code, 1);
    assert.match(badCombo.stderr, /cannot combine `--wait` and `--json`/);

    const sendWait = runBraid(
      ['send', '--to', 'codex', '--wait', '--readonly', '--prompt', 'Single-command submit'],
      { cwd: repo, env }
    );
    assert.equal(sendWait.code, 0, `stderr=${sendWait.stderr}\nstdout=${sendWait.stdout}`);
    const jobId = /\[braid\] job (codex-[^\s]+) started/.exec(sendWait.stderr)?.[1];
    assert.ok(jobId, `expected startup notice on stderr, got: ${sendWait.stderr}`);
    assert.match(sendWait.stdout, new RegExp(`# Job ${jobId}.*status=done`));
    assert.match(sendWait.stdout, /Single-command submit/);

    const contWait = runBraid(
      ['continue', '--id', jobId, '--wait', '--prompt', 'Delta follow-up'],
      { cwd: repo, env }
    );
    assert.equal(contWait.code, 0, `stderr=${contWait.stderr}\nstdout=${contWait.stdout}`);
    assert.match(contWait.stderr, new RegExp(`continuing ${jobId} on codex`));
    assert.match(contWait.stdout, /resumed=true/);
    assert.match(contWait.stdout, /Delta follow-up/);

    const restartWait = runBraid(['restart', jobId, '--wait'], { cwd: repo, env });
    assert.equal(restartWait.code, 0, `stderr=${restartWait.stderr}\nstdout=${restartWait.stdout}`);
    assert.match(restartWait.stderr, new RegExp(`restarted ${jobId} on codex`));
    assert.match(restartWait.stdout, /status=done/);
    assert.match(restartWait.stdout, /Single-command submit/);

    const failWait = runBraid(['send', '--to', 'codex', '--wait', '--prompt', 'Trigger failure'], {
      cwd: repo,
      env: { ...env, FAKE_CODEX_FAIL: '1' },
    });
    assert.equal(failWait.code, 3, failWait.stdout);
    assert.doesNotMatch(failWait.stdout, /status=done/);

    // Hard timeout with recorded thread ID settles cleanly to attention (exit 5), not exit 2.
    const timeoutWait = runBraid(
      ['send', '--to', 'codex', '--wait', '--timeout', '1s', '--prompt', 'Slow hang'],
      { cwd: repo, env: { ...env, FAKE_CODEX_HANG: '1' } }
    );
    assert.equal(timeoutWait.code, 5, `stderr=${timeoutWait.stderr}\nstdout=${timeoutWait.stdout}`);
    assert.match(timeoutWait.stdout, /status=attention/);
  } finally {
    rmTree(repo);
    rmTree(cfgDir);
  }
});

test(
  'wait --timeout 0 polls once and returns exit 2 instead of the default budget',
  { timeout: 60000 },
  () => {
    const repo = makeTempGitRepo();
    const cfgDir = `${repo}-braid-cfg`;
    const env = { BRAID_HOME: cfgDir, BRAID_NO_UPDATE_CHECK: '1', FAKE_CODEX_HANG: '1' };
    try {
      const hang = runBraid(['send', '--to', 'codex', '--json', '--prompt', 'Hang for zero'], {
        cwd: repo,
        env,
      });
      assert.equal(hang.code, 0, hang.stderr);
      const jobId = JSON.parse(hang.stdout).job_id;

      const started = Date.now();
      const zero = runBraid(['wait', jobId, '--timeout', '0s'], { cwd: repo, env });
      const elapsed = Date.now() - started;
      assert.equal(zero.code, 2, `stdout=${zero.stdout}\nstderr=${zero.stderr}`);
      assert.equal(JSON.parse(zero.stdout).status, 'running');
      assert.ok(
        elapsed < 10000,
        `--timeout 0 must not fall back to the default budget (${elapsed}ms)`
      );

      runBraid(['cancel', jobId], { cwd: repo, env });
    } finally {
      rmTree(repo);
      rmTree(cfgDir);
    }
  }
);

test(
  'send --wait forwards SIGTERM to cancel running job cleanly on POSIX',
  { skip: process.platform === 'win32', timeout: 20000 },
  async () => {
    const repo = makeTempGitRepo();
    const cfgDir = `${repo}-braid-cfg`;
    const env = {
      ...process.env,
      AGY_BIN: FAKE_AGY,
      CODEX_BIN: FAKE_CODEX,
      BRAID_HOME: cfgDir,
      BRAID_CONFIG_DIR: cfgDir,
      BRAID_NO_UPDATE_CHECK: '1',
      FAKE_CODEX_HANG: '1',
    };
    try {
      const child = spawn(
        process.execPath,
        [BIN, 'send', '--to', 'codex', '--wait', '--timeout', '30s', '--prompt', 'Cancel me'],
        { cwd: repo, env, stdio: ['ignore', 'pipe', 'pipe'] }
      );
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (c) => {
        stdout += c.toString('utf8');
      });
      const jobId = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`startup timeout: ${stderr}`)), 10000);
        child.once('error', (err) => {
          clearTimeout(timer);
          reject(err);
        });
        child.stderr.on('data', (c) => {
          stderr += c.toString('utf8');
          const m = /\[braid\] job (codex-[^\s]+) started/.exec(stderr);
          if (m) {
            clearTimeout(timer);
            resolve(m[1]);
          }
        });
      });

      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        const st = runBraid(['status', jobId], { cwd: repo, env: { BRAID_HOME: cfgDir } });
        if (st.code === 2 && JSON.parse(st.stdout).worker_started_at) break;
        await new Promise((r) => setTimeout(r, 100));
      }

      child.kill('SIGTERM');
      const exitCode = await new Promise((resolve) => child.once('close', (code) => resolve(code)));
      assert.equal(exitCode, 4, `expected exit 4, got ${exitCode}\nout=${stdout}\nerr=${stderr}`);

      const finalStatus = runBraid(['status', jobId], { cwd: repo, env: { BRAID_HOME: cfgDir } });
      assert.equal(finalStatus.code, 4, finalStatus.stdout);
      assert.equal(JSON.parse(finalStatus.stdout).status, 'canceled');
    } finally {
      rmTree(repo);
      rmTree(cfgDir);
    }
  }
);
