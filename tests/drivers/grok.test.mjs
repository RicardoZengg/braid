import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { BRAID_BIN as BIN, FAKE_FILES } from '../helpers/paths.mjs';
import { rmTree } from '../helpers/windows.mjs';

const { grok: FAKE_GROK } = FAKE_FILES;

function makeTempGitRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'braid-grok-'));
  const gitOpts = { cwd: dir, windowsHide: true };
  spawnSync('git', ['init', '-q'], gitOpts);
  spawnSync('git', ['config', 'user.email', 'test@example.com'], gitOpts);
  spawnSync('git', ['config', 'user.name', 'Test'], gitOpts);
  fs.writeFileSync(path.join(dir, 'README.md'), '# temp repo\n');
  spawnSync('git', ['add', 'README.md'], gitOpts);
  spawnSync('git', ['commit', '-q', '-m', 'init'], gitOpts);
  return dir;
}

function runBraid(args, { cwd, env = {}, input } = {}) {
  const cfgDir = `${cwd}-braid-cfg`;
  const r = spawnSync(process.execPath, [BIN, ...args], {
    cwd,
    input,
    encoding: 'utf8',
    windowsHide: true,
    env: {
      ...process.env,
      GROK_BIN: FAKE_GROK,
      BRAID_HOME: cfgDir,
      BRAID_CONFIG_DIR: cfgDir,
      BRAID_NO_UPDATE_CHECK: '1',
      ...env,
    },
  });
  return { code: r.status ?? -1, stdout: r.stdout || '', stderr: r.stderr || '' };
}

function runDoctor({ cwd, env = {} }) {
  const cfgDir = `${cwd}-braid-cfg`;
  const r = spawnSync(process.execPath, [BIN, 'doctor', '--check', '--offline', '--json'], {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    env: {
      ...process.env,
      BRAID_HOME: cfgDir,
      BRAID_CONFIG_DIR: cfgDir,
      BRAID_NO_UPDATE_CHECK: '1',
      ...env,
    },
  });
  const out = { code: r.status ?? -1, stdout: r.stdout || '', stderr: r.stderr || '' };
  try {
    out.json = JSON.parse(out.stdout);
  } catch {
    out.json = null;
  }
  return out;
}

function writeHomeConfig(repo, name, config) {
  const home = `${repo}-homes-${name}`;
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify(config));
  return home;
}

test('grok CLI resolves shortcuts, restricted permissions, and config defaults', () => {
  const repo = makeTempGitRepo();
  try {
    const askDefault = runBraid(['ask', '--to', 'grok', '--prompt', 'ping'], { cwd: repo });
    assert.equal(askDefault.code, 0, askDefault.stderr);
    assert.match(
      askDefault.stdout,
      /grok_model=inherit effort=low .*perm_mode=dontAsk .*always_approve=false disallowed=search_replace,task sandbox=off denies=Bash\(mkdir\*\);Bash\(touch\*\)/u
    );

    const askFast = runBraid(['ask', '--to', 'grok', '--model', 'fast', '--prompt', 'ping'], {
      cwd: repo,
    });
    assert.equal(askFast.code, 0, askFast.stderr);
    assert.match(askFast.stdout, /grok_model=grok-4\.7-build-fast effort=low/u);

    const askMax = runBraid(
      ['ask', '--to', 'grok', '--model', 'build', '--effort', 'max', '--prompt', 'ping'],
      { cwd: repo }
    );
    assert.equal(askMax.code, 0, askMax.stderr);
    assert.match(askMax.stdout, /grok_model=grok-4\.7 effort=max/u);

    const askMinimal = runBraid(
      ['ask', '--to', 'grok', '--model', 'build-fast', '--effort', 'minimal', '--prompt', 'ping'],
      { cwd: repo }
    );
    assert.equal(askMinimal.code, 0, askMinimal.stderr);
    assert.match(askMinimal.stdout, /grok_model=build-fast effort=minimal/u);

    const askRestricted = runBraid(
      ['ask', '--to', 'grok', '--restricted', '--prompt', 'audit code'],
      { cwd: repo }
    );
    assert.equal(askRestricted.code, 0, askRestricted.stderr);
    assert.match(
      askRestricted.stdout,
      /perm_mode=dontAsk .*disallowed=search_replace,task sandbox=read-only denies=Bash\(mkdir\*\);Bash\(touch\*\)/u
    );

    const badEffort = runBraid(['ask', '--to', 'grok', '--effort', 'bogus', '--prompt', 'x'], {
      cwd: repo,
    });
    assert.equal(badEffort.code, 1);
    assert.match(badEffort.stderr, /invalid --effort/u);

    const askHome = writeHomeConfig(repo, 'ask', {
      defaults: { grok: { askEffort: ' MAX ' } },
    });
    const askCfg = runBraid(['ask', '--to', 'grok', '--prompt', 'ping'], {
      cwd: repo,
      env: { BRAID_HOME: askHome, BRAID_CONFIG_DIR: askHome },
    });
    assert.equal(askCfg.code, 0, askCfg.stderr);
    assert.match(askCfg.stdout, /grok_model=inherit effort=max/u);

    const sendHome = writeHomeConfig(repo, 'send', {
      defaults: { grok: { model: 'fast', effort: 'medium' } },
    });
    const sendCfg = runBraid(['send', '--to', 'grok', '--wait', '--prompt', 'ping'], {
      cwd: repo,
      env: { BRAID_HOME: sendHome, BRAID_CONFIG_DIR: sendHome },
    });
    assert.equal(sendCfg.code, 0, sendCfg.stderr);
    assert.match(sendCfg.stderr, /model=grok-4\.7-build-fast, effort=medium/u);
    assert.match(sendCfg.stdout, /grok_model=grok-4\.7-build-fast effort=medium/u);

    const sendRestricted = runBraid(
      ['send', '--to', 'grok', '--restricted', '--wait', '--prompt', 'edit safely'],
      { cwd: repo }
    );
    assert.equal(sendRestricted.code, 0, sendRestricted.stderr);
    assert.match(sendRestricted.stdout, /grok_model=inherit effort=high .*perm_mode=acceptEdits/u);
    assert.match(sendRestricted.stdout, /sandbox=workspace/u);
  } finally {
    rmTree(repo);
    rmTree(`${repo}-braid-cfg`);
    rmTree(`${repo}-homes-ask`);
    rmTree(`${repo}-homes-send`);
  }
});

test('grok CLI contract check validates 11 flags and ~/.grok/bin fallback resolves', () => {
  const repo = makeTempGitRepo();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'braid-grok-disc-'));
  try {
    const allFakes = Object.fromEntries(
      Object.entries(FAKE_FILES).map(([target, bin]) => [target.toUpperCase() + '_BIN', bin])
    );
    const okRes = runDoctor({ cwd: repo, env: allFakes });
    assert.ok(okRes.json, okRes.stderr || okRes.stdout);
    assert.equal(okRes.json.contracts.grok.ok, true, JSON.stringify(okRes.json.contracts.grok));
    assert.ok(okRes.json.contracts.grok.verified_flags >= 11);

    const drifted = path.join(tmpDir, 'drifted-grok.mjs');
    fs.writeFileSync(drifted, `#!/usr/bin/env node\nprocess.stdout.write('--single --cwd\\n');\n`);
    const driftRes = runDoctor({ cwd: repo, env: { GROK_BIN: drifted } });
    assert.ok(driftRes.json, driftRes.stderr || driftRes.stdout);
    assert.equal(driftRes.json.contracts.grok.ok, false);
    assert.ok(driftRes.json.contracts.grok.missing_flags.some((f) => f.includes('--sandbox')));
    assert.ok(driftRes.json.contracts.grok.missing_flags.some((f) => f.includes('--deny')));

    const binName = process.platform === 'win32' ? 'grok.exe' : 'grok';
    const grokBinPath = path.join(tmpDir, '.grok', 'bin', binName);
    fs.mkdirSync(path.dirname(grokBinPath), { recursive: true });
    fs.writeFileSync(grokBinPath, '#!/bin/sh\necho fake\n', { mode: 0o755 });
    const fallbackHome = path.join(tmpDir, 'braid-home');
    const env = {
      ...process.env,
      BRAID_HOME: fallbackHome,
      BRAID_CONFIG_DIR: fallbackHome,
      BRAID_NO_UPDATE_CHECK: '1',
      PATH: '',
      HOME: tmpDir,
      USERPROFILE: tmpDir,
    };
    for (const target of Object.keys(FAKE_FILES)) {
      delete env[target.toUpperCase() + '_BIN'];
    }
    const probe = spawnSync(process.execPath, [BIN, 'doctor', '--check', '--offline', '--json'], {
      cwd: repo,
      encoding: 'utf8',
      windowsHide: true,
      env,
    });
    const parsed = JSON.parse(probe.stdout);
    assert.ok(parsed.targets, probe.stderr || probe.stdout);
    assert.equal(parsed.targets.grok.installed, true, JSON.stringify(parsed.targets.grok));
    assert.equal(path.resolve(parsed.targets.grok.binary), path.resolve(grokBinPath));
  } finally {
    rmTree(repo);
    rmTree(`${repo}-braid-cfg`);
    rmTree(tmpDir);
  }
});

test('grok offline runtime handles ask, send->wait->continue, unauth, and error modes', () => {
  const repo = makeTempGitRepo();
  try {
    const askRes = runBraid(['ask', '--to', 'grok', '--model', 'fast', '--prompt', 'hello'], {
      cwd: repo,
    });
    assert.equal(askRes.code, 0, askRes.stderr);
    assert.match(askRes.stdout, /grok_model=grok-4\.7-build-fast effort=low/);

    const askFail = runBraid(['ask', '--to', 'grok', '--prompt', 'fail'], {
      cwd: repo,
      env: { FAKE_GROK_FAIL: '1' },
    });
    assert.equal(askFail.code, 1);
    assert.match(askFail.stderr, /Simulated grok ask failure/);

    const askUnauth = runBraid(['ask', '--to', 'grok', '--prompt', 'unauth'], {
      cwd: repo,
      env: { FAKE_GROK_UNAUTH: '1' },
    });
    assert.equal(askUnauth.code, 1);
    assert.match(askUnauth.stderr, /Not logged in/);

    const sendRes = runBraid(
      ['send', '--to', 'grok', '--readonly', '--json', '--prompt', 'Inspect src'],
      { cwd: repo, env: { FAKE_GROK_TOUCH_FILE: 'note.txt' } }
    );
    assert.equal(sendRes.code, 0, sendRes.stderr);
    const { job_id: job1 } = JSON.parse(sendRes.stdout);
    const wait1 = runBraid(['wait', job1, '--timeout', '30s'], { cwd: repo });
    assert.equal(wait1.code, 0, wait1.stderr);
    assert.match(wait1.stdout, /status=done/);
    assert.match(wait1.stdout, /note\.txt/);
    assert.match(wait1.stdout, /\[braid warning\] Job ran with --readonly/);
    const obs1 = JSON.parse(runBraid(['observe', job1], { cwd: repo }).stdout);
    assert.equal(obs1.status, 'done');
    assert.equal(obs1.native.stop_reason, 'end_turn');
    const prog1 = JSON.parse(
      fs.readFileSync(obs1.result_file.replace(/\.result\.md$/, '.progress.json'), 'utf8')
    );
    assert.deepEqual(prog1.touched_files, ['note.txt']);

    const contRes = runBraid(
      ['continue', '--last', '--to', 'grok', '--effort', 'low', '--json', '--prompt', 'Follow-up'],
      { cwd: repo }
    );
    assert.equal(contRes.code, 0, contRes.stderr);
    const contInfo = JSON.parse(contRes.stdout);
    assert.equal(contInfo.conversation_id, 'grok-sess-999');
    assert.equal(contInfo.model, null);
    assert.equal(contInfo.effort, 'low');
    const wait2 = runBraid(['wait', contInfo.job_id, '--timeout', '30s'], { cwd: repo });
    assert.equal(wait2.code, 0, wait2.stderr);
    assert.match(wait2.stdout, /grok_model=inherit effort=low/);
    assert.match(wait2.stdout, /resumed=true session=grok-sess-999/);
    assert.match(wait2.stdout, /interactive_resume: grok --resume grok-sess-999/);

    for (const [errEnv, matchRe] of [
      [{ FAKE_GROK_UNAUTH: '1' }, /Not logged in/],
      [{ FAKE_GROK_FAIL: '1' }, /Simulated grok error/],
      [{ FAKE_GROK_HOOK_STOP: '1' }, /Agent stopped by guard hook/],
      [{ FAKE_GROK_MAX_TOKENS: '1' }, /max_tokens/],
      [{ FAKE_GROK_PARTIAL_CRASH: '1' }, /exited with code 1/],
    ]) {
      const s = runBraid(['send', '--to', 'grok', '--json', '--prompt', 'Fail'], {
        cwd: repo,
        env: errEnv,
      });
      assert.equal(s.code, 0, s.stderr);
      const w = runBraid(['wait', JSON.parse(s.stdout).job_id, '--timeout', '30s'], { cwd: repo });
      assert.equal(w.code, 3, w.stdout);
      assert.doesNotMatch(w.stdout, /status=done/);
      assert.match(w.stdout, matchRe);
    }
  } finally {
    rmTree(repo);
    rmTree(`${repo}-braid-cfg`);
  }
});
