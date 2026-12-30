import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getDriver } from '../../src/drivers/index.mjs';
import { captureWorkspaceFingerprint } from '../../src/verify-runner.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const target = path.join(root, 'rust', 'target');
const tmp = path.join(target, 'tmp');
mkdirSync(tmp, { recursive: true });
const dir = mkdtempSync(path.join(tmp, 'p5-02-'));
const drivers = ['agy', 'codex', 'claude', 'dsh', 'grok'];
const cases = {
  normal: 'done',
  launch: 'error',
  veto: 'error',
  gate_cancel: 'canceled',
  crash: 'error',
  linger: 'done',
  stall: 'error',
  timeout: 'error',
  resume: 'attention',
  cancel: 'canceled',
  retry: 'done',
  native: 'error',
  late: 'done',
};

// Reuse the *actual stamped records* that the Rust test also compared to the P2 reader.
function compare(row) {
  const { driver, case: scenario, lines, native } = row;
  const ids = [];
  const session = getDriver(driver).createStreamSession({ onConversation: (id) => ids.push(id) });
  assert.equal(row.status, cases[scenario]);
  for (const event of lines) {
    assert.ok(Number.isFinite(Date.parse(event.braid_ts)));
    session.acceptEvent(event);
  }
  assert.equal(row.bytes > 0, lines.length > 0);
  assert.deepEqual(ids, row.session ? [row.session] : []);
  if (driver === 'agy' && ['retry', 'linger'].includes(scenario)) {
    session.writeStderr('AGY_ERROR: {"retryable":true,"status":"retry"}\n');
  }
  const reason = { linger: 'post_completion_grace', late: 'hard_timeout' }[scenario];
  const js = session.finalize(native.exit_code, { reason });
  if (row.status === 'done') {
    assert.ok(session.isTurnCompleted());
    assert.equal(js.payload.response, row.response);
    assert.equal(js.payload.conversation_id, row.session);
    assert.deepEqual(js.payload.usage, row.usage);
    assert.equal(js.native.recovered_stream_error, native.recovered_stream_error);
  } else if (scenario === 'crash') {
    assert.ok(!js.payload && !session.isTurnCompleted());
    assert.equal(row.response, '片段');
    assert.equal(row.reason, 'target_error');
  } else if (scenario === 'native') {
    assert.ok(js.streamFailure && session.isTurnCompleted());
    assert.equal(row.reason, 'target_error');
  } else if (scenario === 'cancel') {
    assert.ok(session.isTurnCompleted());
    assert.equal(row.reason, 'canceled');
  } else if (['timeout', 'resume'].includes(scenario)) {
    assert.ok(!session.isTurnCompleted());
    assert.equal(row.reason, 'hard_timeout');
    assert.equal(row.status === 'attention', Boolean(row.session));
  }
}

function checkVerification(rows) {
  const data = new Map(rows.map((row) => [row.case, row.verification]));
  assert.equal(data.size, 3);
  assert.equal(data.get('timeout').exit_code, 124);
  assert.equal(data.get('fail').exit_code, 9);
  assert.equal(data.get('pass').ok, true);
  assert.match(data.get('pass').git_head, /^[a-f0-9]{40,64}$/u);
  const cwd = path.join(dir, 'workspace');
  mkdirSync(cwd);
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd, windowsHide: true });
  writeFileSync(path.join(cwd, 'started'), '1');
  for (const scenario of ['timeout', 'fail']) {
    if (scenario === 'fail') writeFileSync(path.join(cwd, 'verify.txt'), 'verified');
    const { git_head, status_fingerprint } = data.get(scenario);
    assert.deepEqual(captureWorkspaceFingerprint(cwd), { git_head, status_fingerprint });
  }
}

try {
  const env = {
    ...process.env,
    TEMP: dir,
    TMP: dir,
    TMPDIR: dir,
    BRAID_HOME: dir,
    BRAID_CONFIG_DIR: dir,
    CARGO_TARGET_DIR: target,
    P502_PARITY: '1',
  };
  delete env.NODE_OPTIONS;
  const args = [
    'test',
    '--manifest-path',
    'rust/Cargo.toml',
    '--locked',
    '-p',
    'braid-core',
    '--test',
    'stream_worker',
    '--',
    '--nocapture',
    '--test-threads=4',
  ];
  const result = spawnSync('cargo', args, {
    cwd: root,
    env,
    windowsHide: true,
    encoding: 'utf8',
    timeout: 180_000,
  });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, result.stderr);
  for (const name of ['ask_limits_and_broken_pipe', 'ask_reaps_inheriting_descendant']) {
    assert.match(result.stdout, new RegExp(`test ${name}\\w* \\.\\.\\. ok`, 'u'));
  }
  const records = (key) =>
    [...result.stdout.matchAll(new RegExp(`${key}=(\\{.*\\})`, 'gu'))].map((m) => JSON.parse(m[1]));
  const expected = new Set(drivers.flatMap((d) => Object.keys(cases).map((c) => `${d}/${c}`)));
  const rows = records('P502');
  for (const row of rows) {
    const key = `${row.driver}/${row.case}`;
    assert.ok(expected.delete(key), key);
    compare(row);
  }
  assert.deepEqual([...expected], []);
  checkVerification(records('VERIFY'));
  const resume = getDriver('codex').buildInvocation({
    workspace: dir,
    permissions: 'restricted',
    conversationId: 'session',
    readonly: true,
  });
  assert.ok(resume.args.includes('resume') && resume.args.includes('sandbox_mode="read-only"'));
  assert.ok(!resume.args.includes('-C') && !resume.args.includes('-s'));
  console.log(`P5-02: ${rows.length} driver cases; live/P2 differences: 0; JS checks passed`);
  console.log('ask: 32 MiB / +1, broken pipe, timeout, descendant; verify: pass/fail/timeout OK');
} finally {
  rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
}
