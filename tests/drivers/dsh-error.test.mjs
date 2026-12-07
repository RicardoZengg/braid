import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { claudeDriver } from '../../src/drivers/claude.mjs';
import { codexDriver } from '../../src/drivers/codex.mjs';
import { dshDriver } from '../../src/drivers/dsh.mjs';
import { runStreaming } from '../../src/stream-worker.mjs';
import { BRAID_BIN as BIN, FAKE_FILES } from '../helpers/paths.mjs';
import { rmTree } from '../helpers/windows.mjs';

const FAKE_DSH = FAKE_FILES.dsh;

function makeTempGitRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'braid-dsh-err-'));
  spawnSync('git', ['init', '-q'], { cwd: dir });
  spawnSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
  spawnSync('git', ['config', 'user.name', 'Test'], { cwd: dir });
  fs.writeFileSync(path.join(dir, 'README.md'), '# temp repo\n');
  spawnSync('git', ['add', 'README.md'], { cwd: dir });
  spawnSync('git', ['commit', '-q', '-m', 'init'], { cwd: dir });
  return dir;
}

function runBraidDsh(args, { cwd, env = {} }) {
  const cfgDir = `${cwd}-braid-cfg`;
  const r = spawnSync(process.execPath, [BIN, ...args], {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      DSH_BIN: FAKE_DSH,
      BRAID_HOME: cfgDir,
      BRAID_CONFIG_DIR: cfgDir,
      ...env,
    },
  });
  return { code: r.status ?? -1, stdout: r.stdout || '', stderr: r.stderr || '' };
}

test('dsh terminal final errors surface reason instead of empty done', () => {
  const s1 = dshDriver.createStreamSession();
  s1.acceptEvent({
    type: 'final',
    sessionId: 'dsh-e1',
    reason: { kind: 'error', error: { message: 'no API key' } },
  });
  const fin1 = s1.finalize(0);
  assert.equal(fin1.payload, null);
  assert.equal(fin1.streamFailure, 'no API key');
  assert.equal(fin1.native.stream_error, 'no API key');

  const s2 = dshDriver.createStreamSession();
  s2.acceptEvent({ type: 'final', reason: { kind: 'error', message: 'provider timeout' } });
  const fin2 = s2.finalize(0);
  assert.equal(fin2.payload, null);
  assert.equal(fin2.streamFailure, 'provider timeout');

  const s3 = dshDriver.createStreamSession();
  s3.acceptEvent({ type: 'text', delta: 'partial ' });
  s3.acceptEvent({ type: 'final', reason: { kind: 'error', error: 'quota exceeded' } });
  const fin3 = s3.finalize(0);
  assert.equal(fin3.payload, null);
  assert.equal(fin3.streamFailure, 'quota exceeded');

  const s4 = dshDriver.createStreamSession();
  s4.acceptEvent({ type: 'final', reason: { kind: 'error' }, text: 'fallback text error' });
  const fin4 = s4.finalize(0);
  assert.equal(fin4.payload, null);
  assert.equal(fin4.streamFailure, 'fallback text error');

  // Empty error object or null on an otherwise successful final must not falsely fail
  for (const okErr of [{}, null]) {
    const okSess = dshDriver.createStreamSession();
    okSess.acceptEvent({ type: 'final', text: 'all good', error: okErr });
    const okFin = okSess.finalize(0);
    assert.equal(okFin.streamFailure, null);
    assert.equal(okFin.payload.response, 'all good');
  }

  assert.throws(
    () =>
      dshDriver.parseForegroundOutput({
        stdout:
          JSON.stringify({
            type: 'final',
            reason: { kind: 'error', error: { message: 'ask final error' } },
          }) + '\n',
        stderr: '',
        exitCode: 0,
      }),
    /ask final error/
  );
});

test('dsh explicit error flags and prior stream error preservation', () => {
  const cases = [
    [{ type: 'final', isError: true, message: 'flag camelCase error' }, 'flag camelCase error'],
    [{ type: 'final', is_error: true, text: 'flag snake_case error' }, 'flag snake_case error'],
    [{ type: 'final', error: 'top-level string error' }, 'top-level string error'],
    [{ type: 'final', error: { message: 'top-level object error' } }, 'top-level object error'],
  ];
  for (const [ev, expected] of cases) {
    const sess = dshDriver.createStreamSession();
    sess.acceptEvent(ev);
    const fin = sess.finalize(0);
    assert.equal(fin.payload, null);
    assert.equal(fin.streamFailure, expected);
  }

  const prior = dshDriver.createStreamSession();
  prior.acceptEvent({ type: 'error', message: '401 Unauthorized' });
  prior.acceptEvent({ type: 'final', reason: { kind: 'error' } });
  const priorFin = prior.finalize(0);
  assert.equal(priorFin.payload, null);
  assert.equal(priorFin.streamFailure, '401 Unauthorized');
});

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

test('dsh/codex/claude finalize distinguishes completed turns from mid-turn narration', () => {
  const dshPartial = dshDriver.createStreamSession();
  dshPartial.acceptEvent({ type: 'text', text: '**B4 sidecar watcher-release test:**' });
  assert.equal(dshPartial.finalize(1).completed, false);

  const dshDone = dshDriver.createStreamSession();
  dshDone.acceptEvent({ type: 'final', text: 'All done.' });
  assert.equal(dshDone.finalize(0).completed, true);

  const codexPartial = codexDriver.createStreamSession();
  codexPartial.acceptEvent({
    type: 'item.completed',
    item: { type: 'agent_message', text: 'Inspecting files...' },
  });
  assert.equal(codexPartial.finalize(1).completed, false);
  codexPartial.acceptEvent({ type: 'turn.completed' });
  assert.equal(codexPartial.finalize(0).completed, true);

  const claudePartial = claudeDriver.createStreamSession();
  claudePartial.acceptEvent({
    type: 'assistant',
    message: { content: [{ type: 'text', text: 'Working...' }] },
  });
  assert.equal(claudePartial.finalize(1).completed, false);
  claudePartial.acceptEvent({ type: 'result', result: 'Finished.' });
  assert.equal(claudePartial.finalize(0).completed, true);
});

test('crashed runs with mid-turn narration are rejected instead of delivered', async () => {
  const dsh = dshDriver.createStreamSession();
  dsh.acceptEvent({ type: 'text', text: 'Working on it...' });
  const dshFin = dsh.finalize(1);
  assert.deepEqual(
    { payload: dshFin.payload, completed: dshFin.completed },
    { payload: null, completed: false }
  );

  const dshKilled = dshDriver.createStreamSession();
  dshKilled.acceptEvent({ type: 'text', text: 'Working...' });
  assert.equal(dshKilled.finalize(0, { killedSignal: 'SIGKILL' }).payload, null);

  const codex = codexDriver.createStreamSession();
  codex.acceptEvent({
    type: 'item.completed',
    item: { type: 'agent_message', text: 'Inspecting files...' },
  });
  const codexFin = codex.finalize(1);
  assert.deepEqual(
    { payload: codexFin.payload, completed: codexFin.completed },
    { payload: null, completed: false }
  );

  const claude = claudeDriver.createStreamSession();
  claude.acceptEvent({
    type: 'assistant',
    message: { content: [{ type: 'text', text: 'Working...' }] },
  });
  const claudeFin = claude.finalize(1);
  assert.deepEqual(
    { payload: claudeFin.payload, completed: claudeFin.completed },
    { payload: null, completed: false }
  );

  // A clean exit without a terminal event keeps the documented fallback.
  const cleanExit = dshDriver.createStreamSession();
  cleanExit.acceptEvent({ type: 'text', text: 'Fallback text' });
  assert.equal(cleanExit.finalize(0).payload.response, 'Fallback text');

  // Foreground (`ask`) rejects the same crash for dsh and codex.
  const dshStdout = JSON.stringify({ type: 'text', text: 'Working...' }) + '\n';
  assert.throws(
    () => dshDriver.parseForegroundOutput({ stdout: dshStdout, stderr: 'boom', exitCode: 1 }),
    /did not return a completed turn/u
  );
  assert.equal(
    dshDriver.parseForegroundOutput({ stdout: dshStdout, stderr: '', exitCode: 0 }).response,
    'Working...'
  );
  const codexStdout =
    JSON.stringify({
      type: 'item.completed',
      item: { type: 'agent_message', text: 'Inspecting files...' },
    }) + '\n';
  assert.throws(
    () => codexDriver.parseForegroundOutput({ stdout: codexStdout, stderr: 'boom', exitCode: 1 }),
    /did not return a completed turn/u
  );
  assert.equal(
    codexDriver.parseForegroundOutput({ stdout: codexStdout, stderr: '', exitCode: 0 }).response,
    'Inspecting files...'
  );

  // Stream level: a crashed run must reject rather than resolve as `done`.
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'braid-crash-'));
  try {
    const script =
      'process.stdout.write(JSON.stringify({type:"text",sessionId:"s-crash",' +
      'text:"mid-turn narration"})+"\\n"); process.exitCode = 1;';
    await assert.rejects(
      () =>
        runStreaming({
          driver: dshDriver,
          binary: process.execPath,
          args: ['-e', script],
          cwd: tmp,
          job: {
            id: 'crash-1',
            events_file: path.join(tmp, 'crash.events.jsonl'),
            progress_file: path.join(tmp, 'crash.progress.json'),
          },
          budget: 10000,
          signal: new AbortController().signal,
          update() {},
          conversation() {},
        }),
      (err) => err?.reason === 'target_error' && /before completing the turn/u.test(err.message)
    );
  } finally {
    rmTree(tmp);
  }
});

test('hard_timeout rejects mid-turn narration and only delivers completed turns', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'braid-timeout-'));
  const makeJob = (name) => ({
    id: name,
    events_file: path.join(tmp, `${name}.events.jsonl`),
    progress_file: path.join(tmp, `${name}.progress.json`),
  });
  try {
    const partialScript =
      'process.stdout.write(JSON.stringify({type:"text",sessionId:"s-mid",' +
      'text:"**mid-turn narration:**"})+"\\n"); setInterval(()=>{}, 10000);';
    await assert.rejects(
      () =>
        runStreaming({
          driver: dshDriver,
          binary: process.execPath,
          args: ['-e', partialScript],
          cwd: tmp,
          job: makeJob('mid-timeout'),
          budget: 350,
          signal: new AbortController().signal,
          update() {},
          conversation() {},
        }),
      (err) => err?.reason === 'hard_timeout'
    );

    const doneScript =
      'process.stdout.write(JSON.stringify({type:"final",sessionId:"s-ok",' +
      'text:"Completed answer"})+"\\n"); setInterval(()=>{}, 10000);';
    const ok = await runStreaming({
      driver: dshDriver,
      binary: process.execPath,
      args: ['-e', doneScript],
      cwd: tmp,
      job: makeJob('teardown-timeout'),
      budget: 350,
      signal: new AbortController().signal,
      update() {},
      conversation() {},
    });
    assert.equal(ok.payload.response, 'Completed answer');
    assert.match(ok.stderr, /hard execution limit reached after a response/u);
  } finally {
    rmTree(tmp);
  }
});
