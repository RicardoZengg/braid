import assert from 'node:assert/strict';
import cp from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { FAKE_FILES, rmTree } from '../../tests/helpers/windows.mjs';

// P0 is a CLI, not an importable module. Fork its real owner for both JS paths. Keep the
// serialized target and its clocks identical across all three, including the JS signal mailbox.
const p0 = fileURLToPath(new URL('./p0-windows-bench.mjs', import.meta.url));
const pkg = path.resolve(path.dirname(p0), '../../rust/prototypes/win-job-proto');
const exe = path.resolve(
  process.env.CARGO_TARGET_DIR || path.join(pkg, 'target'),
  'release/win-job-proto.exe'
);
const checkPid = process.kill;
const now = () => Number(process.hrtime.bigint()) / 1e6;
const ms = (value) => (Number.isFinite(value) ? Number(value.toFixed(2)) : null);
const input = 'one & %OS% | 空格\r\ntwo\r\n';
const chain = ['cancel', 'timeout', 'orphan', 'short', 'linger', 'crash'];
const steady = ['silent', 'thinking', 'text'];
const roles = ['R', 'M', 'L', 'S'];
const quoted = 'two "words" & 空格\\';

function read(file) {
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null;
}

function alive(pid) {
  if (!pid) return false;
  try {
    return checkPid(pid, 0);
  } catch (error) {
    if (error.code !== 'ESRCH') throw error;
    return false;
  }
}

function target() {
  const [role, scenario, arg] = process.argv.slice(2);
  const at = now();
  const mark = (file, data) => {
    fs.writeFileSync(`${file}.tmp`, JSON.stringify(data));
    fs.renameSync(`${file}.tmp`, file);
  };
  const start = (child) => {
    const p = cp.spawn(process.execPath, [process.argv[1], child, scenario], {
      stdio: 'ignore',
      detached: child === 'L',
      windowsHide: true,
    });
    mark(`${child}.spawn`, p.pid);
    p.unref();
  };
  const final = (text = 'ok') => {
    if (scenario === 'linger') mark('final', now());
    process.stdout.write(JSON.stringify({ type: 'final', text }) + '\r\n');
  };
  const leave = (code) => {
    mark(`${role}.exit`, now());
    process.exit(code);
  };
  if (role === 'R') fs.appendFileSync('starts', '1');
  mark(role, { pid: process.pid, parent: process.ppid, at });
  setTimeout(() => leave(98), 60000);
  setInterval(() => {
    if (fs.existsSync('release')) leave(0);
    const signal = read(`${role}.signal`);
    if (signal) process.kill(process.pid, signal);
  }, 10);
  const orphan = scenario === 'orphan' || scenario === 'short';
  if (role === 'M') {
    start('L');
    if (orphan) setTimeout(() => leave(0), scenario === 'short' ? 500 : 5000);
  }
  if (role !== 'R') return;
  if (orphan) {
    setTimeout(() => start('M'), 2000);
    setTimeout(
      () => {
        mark('orphan', !alive(read('M')?.pid) && alive(read('L')?.pid));
        leave(7);
      },
      scenario === 'short' ? 3000 : 7500
    );
  } else if (chain.includes(scenario)) {
    start('M');
    if (scenario === 'linger') setTimeout(() => final(), 800);
  } else if (scenario === 'startup') {
    const timer = setInterval(() => {
      if (!fs.existsSync('registered')) return;
      clearInterval(timer);
      final();
      setTimeout(() => leave(0), 10);
    }, 10);
  } else if (scenario === 'cmd' || scenario === 'bat') {
    const data = fs.readFileSync(0, 'utf8');
    final(JSON.stringify([process.env.WRAPPED, arg, data]));
    setTimeout(() => leave(37), 350);
  } else {
    if (scenario === 'thinking' || scenario === 'text') {
      setInterval(() => console.log(JSON.stringify({ type: scenario, text: 'tick' })), 250);
    }
    setTimeout(
      () => {
        final();
        setTimeout(() => leave(0), 10);
      },
      steady.includes(scenario) ? 30000 : 200
    );
  }
}

function fixture(cwd, wrapper, scenario) {
  const source = [
    "import fs from 'node:fs';",
    "import cp from 'node:child_process';",
    'const checkPid = process.kill;',
    read.toString(),
    alive.toString(),
    `const now = ${now};`,
    `const chain = ${JSON.stringify(chain)};`,
    `const steady = ${JSON.stringify(steady)};`,
    `(${target})();`,
  ];
  if (scenario === 'quote-exe') {
    source.unshift(`if (process.argv[4] !== ${JSON.stringify(quoted)}) process.exit(42);`);
  }
  if (scenario.startsWith('quote-')) source.unshift("process.stderr.write('once\\r\\n');");
  fs.writeFileSync(path.join(cwd, 'fake node.mjs'), source.join('\n'));
  if (wrapper) {
    const lines = [
      `@set "WRAPPED=${wrapper}"`,
      '@"%P0_NODE%" "%~dp0fake node.mjs" %*',
      '@set "rc=%errorlevel%"',
      '@echo once>>tail',
      '@exit /b %rc%',
      '',
    ];
    fs.writeFileSync(path.join(cwd, `custom tool.${wrapper}`), lines.join('\r\n'));
  }
  const win = process.env.SystemRoot;
  const sys = path.join(win, 'System32');
  const env = {
    SystemRoot: win,
    WINDIR: win,
    ComSpec: path.join(sys, 'cmd.exe'),
    PATH: [sys, win, `${sys}\\WindowsPowerShell\\v1.0`, `${sys}\\Wbem`].join(';'),
    TEMP: os.tmpdir(),
    TMP: os.tmpdir(),
    P0_NODE: process.execPath,
    NODE_NO_WARNINGS: '1',
    BRAID_HOME: cwd,
    BRAID_CONFIG_DIR: cwd,
    BRAID_NO_UPDATE_CHECK: '1',
  };
  for (const [id, file] of Object.entries(FAKE_FILES)) env[`${id.toUpperCase()}_BIN`] = file;
  return env;
}

// Read-only instrumentation belongs to the outer observer, never to the tree or Rust owner.
const fn = (type, ...args) => ({ return: type, arguments: args });
const ptr = 'pointer';
const ffi = process.getBuiltinModule?.('node:ffi');

function windows(mark, pids) {
  const result = { samples: 0, visible: 0 };
  const dll = ffi.dlopen('user32.dll', {
    GetTopWindow: fn(ptr, ptr),
    GetWindow: fn(ptr, ptr, 'uint32'),
    GetWindowThreadProcessId: fn('uint32', ptr, 'buffer'),
    IsWindowVisible: fn('int32', ptr),
  });
  const api = dll.functions;
  const pid = Buffer.alloc(4);
  const timer = setInterval(() => {
    const root = mark('R');
    if (!root || !alive(root.pid)) return;
    pids.add(root.parent);
    pids.add(root.pid);
    const seen = new Set();
    for (let w = api.GetTopWindow(0n); w && !seen.has(w); w = api.GetWindow(w, 2)) {
      seen.add(w);
      if (api.GetWindowThreadProcessId(w, pid) && pids.has(pid.readUInt32LE())) {
        if (api.IsWindowVisible(w)) result.visible++;
      }
    }
    result.samples++;
  }, 30);
  return () => {
    clearInterval(timer);
    dll.lib.close();
    return result;
  };
}

function verifyIdentity(api, pid, born) {
  const handle = api.OpenProcess(0x1000, 0, pid);
  assert.ok(handle);
  try {
    const created = Buffer.alloc(8);
    const rest = Buffer.alloc(24);
    assert.ok(api.GetProcessTimes(handle, created, rest, rest.subarray(8), rest.subarray(16)));
    assert.equal(created.readBigUInt64LE(), BigInt(born));
    assert.ok(BigInt(born) > 0n);
    const name = Buffer.alloc(65536);
    const len = Buffer.alloc(4);
    len.writeUInt32LE(name.length / 2);
    assert.ok(api.QueryFullProcessImageNameW(handle, 0, name, len));
    return path.basename(name.toString('utf16le', 0, len.readUInt32LE() * 2)).toLowerCase();
  } finally {
    api.CloseHandle(handle);
  }
}

async function waitGone(pids, budget) {
  const until = now() + budget;
  while (pids.some(alive) && now() < until) await delay(10);
  return pids.filter(alive).length;
}

async function jsOwner({ cwd, env, pids, scenario, key, mode }) {
  const child = cp.fork(p0, ['owner', scenario, mode, key], {
    cwd,
    env,
    execArgv: mode === 'default' ? [] : [mode],
    windowsHide: true,
    timeout: 55000,
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
  });
  child.on('message', ({ pid, exited }) => (exited ? pids.delete(pid) : pids.add(pid)));
  const [code] = await once(child, 'close');
  assert.equal(code, scenario === 'crash' ? 91 : 0, `${mode} ${scenario}: owner exit ${code}`);
  return read(path.join(cwd, 'result'));
}

async function* frames(stream) {
  let buf = Buffer.alloc(0);
  for await (const chunk of stream) {
    buf = Buffer.concat([buf, chunk]);
    while (buf.includes(10)) {
      const end = buf.indexOf(10) + 1;
      const fields = buf.toString('ascii', 0, end - 1).split(' ');
      const n = fields[0] === 'out' ? Number(fields[1]) : 0;
      assert.ok(Number.isInteger(n) && n >= 0 && n <= 8192);
      if (buf.length < end + n) break;
      yield { fields, bytes: buf.subarray(end, end + n) };
      buf = buf.subarray(end + n);
    }
  }
  assert.equal(buf.length, 0, 'truncated owner frame');
}

async function rustOwner(ctx, api) {
  const { cwd, env, pids, scenario, wrapper, mark, living } = ctx;
  const script = path.join(cwd, 'fake node.mjs');
  let sibling;
  if (chain.includes(scenario)) {
    sibling = cp.spawn(process.execPath, [script, 'S', scenario], {
      cwd,
      env,
      stdio: 'ignore',
      detached: true,
      windowsHide: true,
    });
    pids.add(sibling.pid);
    sibling.unref();
  }
  const arg = scenario.startsWith('quote') ? quoted : 'two words';
  const target = wrapper ? [path.join(cwd, `custom tool.${wrapper}`)] : [process.execPath, script];
  const args = [...target, 'R', wrapper || scenario, arg];
  if (scenario === 'fault') args.unshift('--fail-query');
  const options = { cwd, env, windowsHide: true, timeout: 50000 };
  // The owner can create only the registered image and wait only on its original handle.
  // No numeric signal operation exists. These are owner counts, not system-wide tracing.
  const row = {
    scenario,
    ffi: false,
    scans: [],
    signals: [],
    wrong_signals: 0,
    windows_hide: options.windowsHide,
    start: now(),
  };
  const child = cp.spawn(exe, args, options);
  const closed = once(child, 'close');
  pids.add(child.pid);
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', (s) => (stderr += s));
  child.stdin.on('error', () => {}); // Exit/timeout races are checked against the receipt below.
  let before, timer, grace, pid;
  let output = Buffer.alloc(0);
  const send = (command) => child.stdin.write(`${command}\n`);
  try {
    for await (const { fields, bytes } of frames(child.stdout)) {
      const [tag, a, b, status, polls, error] = fields;
      if (tag === 'ready') {
        assert.equal(pid, undefined);
        row.identity = ms(now() - row.start);
        pid = Number(a);
        pids.add(pid);
        row.image = verifyIdentity(api, pid, b);
        row.probes = row.peak = Number(/powershell|wmic/i.test(row.image));
        row.waits = Number(pid === sibling?.pid);
        assert.equal(
          row.image,
          wrapper ? 'cmd.exe' : path.basename(process.execPath).toLowerCase()
        );
        assert.equal(mark('R'), null, 'target ran before registration');
        row.hit_path = 'rust';
        if (chain.includes(scenario)) before = setTimeout(() => (row.before = living()), 950);
        if (['timeout', 'cancel', 'crash'].includes(scenario)) {
          if (scenario === 'timeout') row.trigger = now() + 1200;
          timer = setTimeout(() => {
            row.trigger ??= now();
            send(scenario);
          }, 1200);
        }
        if (scenario === 'startup') fs.writeFileSync(path.join(cwd, 'registered'), '1');
        if (scenario === 'reject') send('reject');
        else if (scenario === 'stale') send(`allow ${pid} ${BigInt(b) + 1n} 0`);
        else {
          const data = wrapper ? input : '';
          send(`allow ${pid} ${b} ${Buffer.byteLength(data)}`);
          if (data) child.stdin.write(data);
        }
      } else if (tag === 'out') {
        output = Buffer.concat([output, bytes]);
        if (scenario === 'linger' && !grace && output.includes('\r\n')) {
          assert.equal(JSON.parse(output).type, 'final');
          grace = setTimeout(() => send('exit'), 300);
        }
      } else {
        assert.equal(tag, 'done');
        assert.equal(row.end, undefined);
        row.end = now();
        if (chain.includes(scenario)) {
          row.after = living();
          assert.ok(alive(child.pid), 'owner exited before the independent check');
        }
        child.stdin.end();
        row.stop = a;
        row.exit = Number(b);
        row.confirmed = status === 'confirmed';
        if (!row.confirmed) row.reason = status;
        row.polls = Number(polls);
        row.query_error = Number(error);
        row.query_failures = Number(row.query_error !== 0);
      }
    }
    const [code] = await closed;
    assert.equal(code, scenario === 'crash' ? 91 : 0, `${scenario}: ${stderr}`);
    if (scenario.startsWith('quote-')) assert.equal(stderr, 'once\r\n', 'stderr passthrough');
    assert.ok(pid && row.hit_path === 'rust');
    if (scenario === 'crash') {
      assert.equal(row.end, undefined);
      return row;
    }
    assert.ok(row.polls > 0, 'missing Job member query');
    const rejected = ['reject', 'stale'].includes(scenario);
    const expected = { cancel: 'cancel', timeout: 'timeout', linger: 'exit' };
    assert.equal(row.stop, rejected ? 'rejected' : (expected[scenario] ?? 'exited'));
    const root = mark('R');
    if (rejected) assert.equal(root, null);
    else assert.equal(wrapper ? root.parent : root.pid, pid);
    const events = output.toString().trim().split('\n').filter(Boolean).map(JSON.parse);
    const final = events.find((e) => e.type === 'final');
    if (wrapper) {
      row.io = {
        response: final?.text === JSON.stringify([wrapper, arg, input]),
        exit: row.exit,
        tail: fs.readFileSync(path.join(cwd, 'tail'), 'utf8') === 'once\r\n',
        crlf: output.toString().endsWith('\r\n'),
      };
      assert.ok(row.io.crlf);
    }
    if (steady.includes(scenario)) {
      row.ticks = events.filter((e) => e.type === scenario).length;
      assert.equal(row.ticks > 0, scenario !== 'silent');
    }
    const outcomes = { rejected: 'canceled', cancel: 'canceled', timeout: 'hard_timeout' };
    row.outcome = outcomes[row.stop] ?? (final ? 'completed' : 'target_error');
    if (row.outcome === 'target_error') assert.equal(row.exit, 7);
    if (row.stop === 'exited' && final && !wrapper) assert.equal(row.exit, 0);
    return row;
  } finally {
    for (const t of [before, timer, grace]) clearTimeout(t);
    if (!child.stdin.writableEnded) child.stdin.end();
    if (child.exitCode === null && !child.signalCode) child.kill();
    await closed;
  }
}

async function sample(key, mode, scenario, api) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'braid p2 windows '));
  const file = (name) => path.join(cwd, name);
  const mark = (name) => read(file(name));
  const living = () => roles.filter((role) => alive(mark(role)?.pid)).join('');
  const pids = new Set();
  let closeWindows;
  try {
    const wrapper = scenario.match(/^(?:quote-)?(cmd|bat)$/)?.[1];
    const env = fixture(cwd, wrapper, scenario);
    if (wrapper) closeWindows = windows(mark, pids);
    const ctx = { cwd, env, scenario, key, mode, mark, living, pids, wrapper };
    const result = key === 'rust' ? await rustOwner(ctx, api) : await jsOwner(ctx);
    const { start, trigger, end, ...row } = result;
    const root = mark('R');
    row.starts = fs.existsSync(file('starts')) ? fs.statSync(file('starts')).size : 0;
    row.ready = ms(root?.at - start);
    if (closeWindows) {
      row.windows = closeWindows();
      closeWindows = null;
    }
    if (chain.includes(scenario)) {
      const orphan = ['short', 'orphan'].includes(scenario);
      const middle = mark('M');
      const leaf = mark('L');
      assert.ok(root && middle && leaf && mark('S'), `${key}/${scenario}: fixture not ready`);
      assert.equal(row.before, orphan ? 'RS' : 'RMLS');
      if (scenario === 'crash') {
        const survivors = await waitGone([root.pid, middle.pid, leaf.pid], 750);
        row.after = living();
        row.cleanup_ms = survivors ? null : ms(now() - trigger);
        row.outcome = 'owner_exit_91';
      } else if (scenario === 'linger') row.cleanup_ms = ms(end - mark('final'));
      else row.cleanup_ms = ms(end - (trigger ?? mark('R.exit')));
      row.sibling_alive = row.after.includes('S') && alive(mark('S').pid);
      row.remaining = row.after.replace('S', '').length;
      const targets = orphan ? ['L'] : ['M', 'L'];
      row.descendants = targets.length;
      row.reclaimed = targets.filter((r) => !row.after.includes(r)).length;
      if (orphan) {
        assert.ok(mark('orphan') && mark('M.exit') > leaf.at, 'orphan order not observed');
        row.timeline = [middle.at, leaf.at, mark('M.exit'), mark('R.exit')].map((t) =>
          ms(t - root.at)
        );
        if (key === 'tree' && !row.scans.some((s) => s[1].includes('RML'))) {
          row.blind = 'no_complete_chain_before_parents_exited';
        }
      }
      row.recovery_pct = row.blind ? null : (100 * row.reclaimed) / row.descendants;
      row.fixture_release = living().replace('S', '');
    }
    return row;
  } finally {
    closeWindows?.();
    fs.writeFileSync(file('release'), '1');
    for (const key of roles) {
      if (mark(key)) pids.add(mark(key).pid);
      if (mark(`${key}.spawn`)) pids.add(mark(`${key}.spawn`));
    }
    assert.equal(await waitGone([...pids], 10000), 0, `${scenario}: exit not confirmed`);
    rmTree(cwd);
  }
}

function validate(key, row, findings) {
  const { scenario, starts, ready, identity, outcome, confirmed, reason } = row;
  const id = `${key}/${scenario}`;
  assert.equal(row.hit_path, key, id);
  assert.equal(row.ffi, key === 'job', id);
  assert.equal(row.wrong_signals + row.waits, 0, id);
  assert.ok(row.windows_hide && row.peak <= 1, id);
  if (key === 'rust') assert.equal(row.probes, 0, id);
  if (key !== 'tree') {
    assert.ok(identity > 0 && (ready === null || identity < ready), id);
    if (scenario !== 'fault') assert.equal(row.probes, 0, id);
  }
  if (row.mismatch) assert.ok(row.mismatch.state === 'reused' && row.mismatch.confirmed, id);
  if (row.windows) {
    assert.ok(row.windows.samples > 0 && !row.windows.visible, id);
    assert.ok(row.io.response && row.io.exit === 37 && row.io.tail, `${id}: IO`);
  }
  if (scenario === 'fault') {
    assert.equal(confirmed, false, id);
    assert.equal(reason, key === 'tree' ? 'fixture_probe_failure' : 'job_exit_unconfirmed', id);
    if (key !== 'tree') assert.equal(row.query_failures, 1, id);
  } else if (scenario === 'crash') assert.equal(confirmed, undefined, id);
  else assert.equal(confirmed, true, id);
  if (row.blocked_other) findings.push(`${id}: ${row.blocked_other} other PID requests blocked`);
  if (['reject', 'stale'].includes(scenario)) {
    if (starts) findings.push(`${id}: ${starts} starts`);
    if (key !== 'tree') {
      assert.equal(starts, 0, id);
      assert.equal(outcome, 'canceled', id);
    }
    return;
  }
  assert.ok(starts === 1 && ready > 0, id);
  if (scenario === 'startup') assert.ok(identity > 0, id);
  if (chain.includes(scenario)) {
    assert.ok(row.sibling_alive, id);
    if (row.remaining) findings.push(`${id}: ${row.remaining} survivors after supervision`);
    if (key !== 'tree') {
      assert.equal(row.recovery_pct, 100, id);
      assert.equal(row.after, 'S', id);
      assert.ok(row.cleanup_ms !== null && row.cleanup_ms >= 0 && !row.fixture_release, id);
    }
    if (key !== 'rust' && scenario === 'cancel') assert.ok(row.mismatch, id);
  }
  const outcomes = {
    cancel: 'canceled',
    timeout: 'hard_timeout',
    crash: 'owner_exit_91',
    orphan: 'target_error',
    short: 'target_error',
  };
  assert.equal(outcome, outcomes[scenario] ?? 'completed', id);
}

function stats(raw) {
  const sorted = [...raw].sort((a, b) => a - b);
  const quantile = (p) => sorted[Math.ceil(sorted.length * p) - 1];
  return { raw, n: sorted.length, p50: quantile(0.5), p90: quantile(0.9), max: quantile(1) };
}

async function bench(quick, api) {
  const cpus = os.cpus();
  const report = {
    os: `${os.version()} ${os.release()}`,
    arch: process.arch,
    node: process.version,
    cpu: cpus[0]?.model,
    logical: cpus.length,
    memory_gib: ms(os.totalmem() / 2 ** 30),
    quick,
    paths: {},
    findings: [],
  };
  const { paths, findings } = report;
  const modes = { job: 'default', tree: '--no-experimental-ffi', rust: 'win-job-proto' };
  const keys = Object.keys(modes);
  async function run(key, name, mode = modes[key]) {
    const row = await sample(key, mode, name, api);
    validate(key, row, findings);
    return row;
  }
  for (const key of keys) {
    paths[key] = {
      mode: modes[key],
      probe: await run(key, 'probe'),
      warmup: [],
      samples: [],
      cases: [],
    };
  }
  report.explicit_ffi = await run('job', 'probe', '--experimental-ffi');
  const warm = quick ? 1 : 3;
  const count = quick ? 2 : 20;
  for (let i = 0; i < warm + count; i++) {
    for (const key of i % 2 ? [...keys].reverse() : keys) {
      const group = paths[key];
      const row = await run(key, 'startup');
      const dest = i < warm ? group.warmup : group.samples;
      dest.push([row.ready, row.identity]);
    }
  }
  for (const key of keys) {
    const group = paths[key];
    group.ready_ms = stats(group.samples.map(([ready]) => ready));
    group.identity_ms = stats(group.samples.map(([, identity]) => identity));
    delete group.samples;
    for (const name of [...chain, 'reject', 'fault', 'cmd', 'bat']) {
      group.cases.push(await run(key, name));
    }
    if (!quick) {
      const results = await Promise.allSettled(steady.map((name) => run(key, name)));
      for (const result of results) {
        if (result.status === 'rejected') throw result.reason;
        group.cases.push(result.value);
      }
    }
  }
  for (const name of ['stale', 'quote-exe', 'quote-cmd', 'quote-bat']) {
    paths.rust.cases.push(await run('rust', name));
  }
  return report;
}

const args = process.argv.slice(2);
assert.ok(
  args.every((a) => ['--quick', '--json'].includes(a)),
  'Use --quick and/or --json'
);
if (process.platform !== 'win32' || process.arch !== 'x64' || !ffi || !fs.existsSync(exe)) {
  console.error('Need Windows x64, default node:ffi and a release build of win-job-proto');
  process.exitCode = 2;
} else {
  const dll = ffi.dlopen('kernel32.dll', {
    OpenProcess: fn(ptr, 'uint32', 'int32', 'uint32'),
    GetProcessTimes: fn('int32', ptr, 'buffer', 'buffer', 'buffer', 'buffer'),
    QueryFullProcessImageNameW: fn('int32', ptr, 'uint32', 'buffer', 'buffer'),
    CloseHandle: fn('int32', ptr),
  });
  try {
    const report = await bench(args.includes('--quick'), dll.functions);
    if (args.includes('--json')) console.log(JSON.stringify(report));
    else {
      const { paths, explicit_ffi, findings, ...machine } = report;
      console.log(machine, '--experimental-ffi', JSON.stringify(explicit_ffi));
      for (const [key, group] of Object.entries(paths)) {
        console.log(key, group.mode, 'probe', JSON.stringify(group.probe));
        console.log('warmup [ready, identity]', group.warmup);
        console.log('ready_ms', group.ready_ms, 'identity_ms', group.identity_ms);
        for (const row of group.cases) console.log(key, JSON.stringify(row));
      }
      console.log('findings', findings);
    }
  } finally {
    dll.lib.close();
  }
}
