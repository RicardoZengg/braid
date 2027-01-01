import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { BRAID_BIN as BIN, FAKE_FILES } from '../helpers/paths.mjs';
import { rmTree } from '../helpers/windows.mjs';

const FAKE_DSH = FAKE_FILES.dsh;

function makeTempGitRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'braid-dsh-err-'));
  spawnSync('git', ['init', '-q'], { cwd: dir, windowsHide: true });
  spawnSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, windowsHide: true });
  spawnSync('git', ['config', 'user.name', 'Test'], { cwd: dir, windowsHide: true });
  fs.writeFileSync(path.join(dir, 'README.md'), '# temp repo\n');
  spawnSync('git', ['add', 'README.md'], { cwd: dir, windowsHide: true });
  spawnSync('git', ['commit', '-q', '-m', 'init'], { cwd: dir, windowsHide: true });
  return dir;
}

function runBraidDsh(args, { cwd, env = {} }) {
  const cfgDir = `${cwd}-braid-cfg`;
  const r = spawnSync(process.execPath, [BIN, ...args], {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    env: {
      ...process.env,
      DSH_BIN: FAKE_DSH,
      BRAID_HOME: cfgDir,
      BRAID_CONFIG_DIR: cfgDir,
      BRAID_NO_UPDATE_CHECK: '1',
      ...env,
    },
  });
  return { code: r.status ?? -1, stdout: r.stdout || '', stderr: r.stderr || '' };
}

test('dsh runtime ask and send->wait fail when CLI exits 0 with final error', () => {
  const repo = makeTempGitRepo();
  const env = { FAKE_DSH_FINAL_ERROR: '1' };
  try {
    const askRes = runBraidDsh(['ask', '--to', 'dsh', '--prompt', 'ping'], { cwd: repo, env });
    assert.equal(askRes.code, 1, askRes.stderr);
    assert.match(askRes.stderr, /Simulated dsh final error/);

    const sendRes = runBraidDsh(['send', '--to', 'dsh', '--json', '--prompt', 'check'], {
      cwd: repo,
      env,
    });
    assert.equal(sendRes.code, 0, sendRes.stderr);
    const { job_id: jobId } = JSON.parse(sendRes.stdout);

    const waitRes = runBraidDsh(['wait', jobId, '--timeout', '10s'], { cwd: repo, env });
    assert.equal(waitRes.code, 3, waitRes.stdout);
    assert.match(waitRes.stdout, /Simulated dsh final error/);
    assert.doesNotMatch(waitRes.stdout, /status=done/);
  } finally {
    rmTree(repo);
    rmTree(`${repo}-braid-cfg`);
  }
});

test('dsh failed runs surface execution errors for ask and send->wait', () => {
  const repo = makeTempGitRepo();
  const env = { FAKE_DSH_FAIL: '1' };
  try {
    const askRes = runBraidDsh(['ask', '--to', 'dsh', '--prompt', 'ping'], { cwd: repo, env });
    assert.equal(askRes.code, 1, askRes.stderr);
    assert.match(askRes.stderr, /Simulated dsh execution failure/);

    const waitRes = runBraidDsh(['send', '--to', 'dsh', '--wait', '--prompt', 'ping'], {
      cwd: repo,
      env,
    });
    assert.notEqual(waitRes.code, 0);
    assert.match(waitRes.stdout, /Simulated dsh execution failure/);

    const unauthRepo = runBraidDsh(['ask', '--to', 'dsh', '--prompt', 'ping'], {
      cwd: repo,
      env: { FAKE_DSH_UNAUTH: '1' },
    });
    assert.equal(unauthRepo.code, 1, unauthRepo.stderr);
    assert.match(unauthRepo.stderr, /No API key/);
  } finally {
    rmTree(repo);
    rmTree(`${repo}-braid-cfg`);
  }
});

function writeCrashDsh(root, mode) {
  const file = path.join(root, `crash-dsh-${mode}.mjs`);
  fs.writeFileSync(
    file,
    [
      '#!/usr/bin/env node',
      'const argv = process.argv.slice(2);',
      "if (argv.includes('--version') || argv.includes('-V')) {",
      "  process.stdout.write('0.2.2-rc.1-fake\\n');",
      '  process.exit(0);',
      '}',
      "if (argv.includes('--help') || argv.includes('-h')) {",
      '  const headless = argv.includes("headless");',
      '  process.stdout.write(headless ? ' +
        "'--json --session-id --permission-mode --approval-policy --add-dir\\n' : " +
        "'--profile --patch --dump-config --dump-config-schema\\n');",
      '  process.exit(0);',
      '}',
      "process.stdout.write(JSON.stringify({type:'session',sessionId:'s-crash'})+'\\n');",
      "process.stdout.write(JSON.stringify({type:'text',delta:'mid-turn narration'})+'\\n');",
      mode === 'clean' ? 'process.exitCode = 0;' : 'process.exitCode = 1;',
    ].join('\n'),
    'utf8'
  );
  return file;
}

test('crashed runs with mid-turn narration are rejected instead of delivered', () => {
  const repo = makeTempGitRepo();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'braid-dsh-crash-'));
  try {
    const crashBin = writeCrashDsh(root, 'crash');
    const askRes = runBraidDsh(['ask', '--to', 'dsh', '--prompt', 'x'], {
      cwd: repo,
      env: { DSH_BIN: crashBin },
    });
    assert.equal(askRes.code, 1, askRes.stderr);
    assert.match(askRes.stderr, /did not return a completed turn/);

    const sendRes = runBraidDsh(['send', '--to', 'dsh', '--raw', '--json', '--prompt', 'x'], {
      cwd: repo,
      env: { DSH_BIN: crashBin },
    });
    assert.equal(sendRes.code, 0, sendRes.stderr);
    const { job_id: jobId } = JSON.parse(sendRes.stdout);
    const waitRes = runBraidDsh(['wait', jobId, '--timeout', '10s'], {
      cwd: repo,
      env: { DSH_BIN: crashBin },
    });
    assert.equal(waitRes.code, 3, waitRes.stdout);
    assert.match(waitRes.stdout, /target_error/);
    assert.doesNotMatch(waitRes.stdout, /status=done/);

    // A clean exit without a terminal event keeps the documented fallback.
    const cleanBin = writeCrashDsh(root, 'clean');
    const cleanAsk = runBraidDsh(['ask', '--to', 'dsh', '--prompt', 'x'], {
      cwd: repo,
      env: { DSH_BIN: cleanBin },
    });
    assert.equal(cleanAsk.code, 0, cleanAsk.stderr);
    assert.match(cleanAsk.stdout, /mid-turn narration/);
  } finally {
    rmTree(repo);
    rmTree(`${repo}-braid-cfg`);
    rmTree(root);
  }
});
