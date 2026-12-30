import assert from 'node:assert/strict';
import cp from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { dshDriver } from '../../src/drivers/dsh.mjs';
import {
  createExecutionTree,
  createWorkerProbe,
  probeWindowsProcessTable,
} from '../../src/process-tree.mjs';
import { runStreaming } from '../../src/stream-worker.mjs';
import { buildSpawnCommand } from '../../src/targets.mjs';
import { FAKE_FILES, rmTree } from '../../tests/helpers/windows.mjs';

const here = fileURLToPath(import.meta.url);
const checkPid = process.kill;
const now = () => Number(process.hrtime.bigint()) / 1e6;
const ms = (value) => (Number.isFinite(value) ? Number(value.toFixed(2)) : null);
const input = 'one & %OS% | 空格\r\ntwo\r\n';
const chain = ['cancel', 'timeout', 'orphan', 'short', 'linger', 'crash'];
const cases = [...chain, 'reject', 'fault', 'cmd', 'bat'];
const steady = ['silent', 'thinking', 'text'];
const roles = ['R', 'M', 'L', 'S'];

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

// Serialized into the temporary directory. No runtime imports, tool events or inherited pipes
// for M/L. The clock, not a successful scan, decides when M and R disappear.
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

// Instrument only the disposable owner. Never forward a numeric termination request to the OS:
// after the real tree has decided, an owned M/L consumes its private mailbox and kills itself.
// The direct ChildProcess handle and Windows Job termination remain native.
function instrument(row, sibling) {
  const spawn = cp.spawn;
  let active = 0;
  cp.spawn = (file, args, options) => {
    const child = spawn(file, args, options);
    if (child.pid) {
      process.send({ pid: child.pid });
      child.once('exit', () => process.send({ pid: child.pid, exited: true }));
    }
    row.windows_hide &&= options.windowsHide === true;
    if (/powershell|wmic/i.test(path.basename(file))) {
      row.probes++;
      row.peak = Math.max(row.peak, ++active);
      child.once('close', () => active--);
    }
    return child;
  };
  syncBuiltinESMExports();
  process.kill = (pid, signal) => {
    if (pid === sibling?.pid) {
      if (signal === 0) row.waits++;
      else row.wrong_signals++;
      return true;
    }
    if (signal === 0) return checkPid(pid, 0);
    const role = ['L', 'M'].find((key) => read(key)?.pid === pid);
    if (!role) {
      // Windows can add console hosts. No non-fixture PID is a permitted benchmark target.
      row.blocked_other++;
      return false;
    }
    row.signals.push(`${role}:${signal}`);
    fs.writeFileSync(`${role}.tmp`, JSON.stringify(signal));
    fs.renameSync(`${role}.tmp`, `${role}.signal`);
    return true;
  };
}

async function reusedPid(row, pid) {
  const root = { pid, born: '2026-01-01T00:00:00Z' };
  const rows = [{ pid, born: '2026-01-02T00:00:00Z' }];
  const probe = createWorkerProbe({ table: () => rows, kill: () => true });
  const state = probe({ pid, worker_identity: root }).state;
  const result = await createExecutionTree({ root }).stop(() => rows, Date.now() + 1000);
  row.mismatch = {
    state,
    confirmed: result.confirmed,
    signals: row.wrong_signals,
    waits: row.waits,
  };
}

function failJobQuery(ffi, row) {
  const open = ffi.dlopen;
  ffi.dlopen = (...args) => {
    const dll = open(...args);
    if (dll.functions.QueryInformationJobObject) {
      dll.functions.QueryInformationJobObject = () => {
        row.query_failures++;
        return 0;
      };
    }
    return dll;
  };
}

async function owner(scenario, forceTree, treeFault) {
  const cwd = process.cwd();
  const ffi = process.getBuiltinModule?.('node:ffi');
  const row = {
    scenario,
    ffi: Boolean(ffi),
    probes: 0,
    peak: 0,
    scans: [],
    signals: [],
    wrong_signals: 0,
    waits: 0,
    blocked_other: 0,
    windows_hide: true,
    query_failures: 0,
  };
  const fixture = path.join(cwd, 'fake node.mjs');
  const io = ['cmd', 'bat'].includes(scenario);
  const binary = io ? path.join(cwd, `custom tool.${scenario}`) : fixture;
  const launch = buildSpawnCommand(binary, ['R', scenario, 'two words'], 'win32', process.env, cwd);
  let sibling;
  if (chain.includes(scenario)) {
    sibling = cp.spawn(process.execPath, [fixture, 'S', scenario], {
      stdio: 'ignore',
      detached: true,
      windowsHide: true,
    });
    process.send({ pid: sibling.pid });
    sibling.unref();
  }
  instrument(row, sibling);
  if (scenario === 'cancel') await reusedPid(row, sibling.pid);
  if (scenario === 'fault' && !treeFault) failJobQuery(ffi, row);
  const controller = new AbortController();
  const save = () => fs.writeFileSync('result', JSON.stringify(row));
  let timer;
  let before;
  row.start = now();
  const result = await runStreaming({
    cwd,
    driver: dshDriver,
    binary: launch.cmd,
    args: launch.args,
    windowsVerbatimArguments: launch.windowsVerbatimArguments,
    stdinText: io ? input : null,
    signal: controller.signal,
    job: { events_file: 'events', progress_file: 'progress' },
    postCompletionGraceMs: scenario === 'linger' ? 300 : 5000,
    budget: scenario === 'timeout' ? 1200 : steady.includes(scenario) ? 45000 : 15000,
    processProbe: treeFault
      ? async (options) =>
          options.purpose === 'cleanup'
            ? { status: 'failure', reason: 'fixture_probe_failure', rows: [] }
            : probeWindowsProcessTable(options)
      : forceTree
        ? probeWindowsProcessTable
        : undefined,
    observeOwner(rows) {
      const visible = roles.filter((role) => {
        const pid = read(role)?.pid;
        return rows.some((r) => r.pid === pid && r.born !== 'unknown');
      });
      row.scans.push([ms(now() - row.start), visible.join('')]);
    },
    update(fields) {
      if (!row.hit_path) {
        row.hit_path = fields.target_identity ? 'job' : 'tree';
        if (sibling) {
          before = setTimeout(() => {
            row.before = roles.filter((key) => alive(read(key)?.pid)).join('');
          }, 950);
        }
        if (scenario === 'timeout') {
          row.trigger = now() + Date.parse(fields.hard_deadline_at) - Date.now();
        }
        if (scenario === 'cancel' || scenario === 'crash') {
          timer = setTimeout(() => {
            row.trigger = now();
            if (scenario === 'crash') {
              save();
              process.exit(91);
            }
            controller.abort();
          }, 1200);
        }
      }
      if (fields.target_identity && !row.identity) {
        row.identity = ms(now() - row.start);
        if (scenario === 'startup') fs.writeFileSync('registered', '1');
      }
      if (fields.tree_cleanup && fields.tree_cleanup.reason !== 'cleanup_pending') {
        row.end = now();
        row.confirmed = fields.tree_cleanup.confirmed;
        row.reason = fields.tree_cleanup.reason;
      }
      return scenario !== 'reject';
    },
  }).catch((error) => {
    if (!error.reason) throw error;
    return error;
  });
  clearTimeout(timer);
  clearTimeout(before);
  if (sibling) {
    // Capture survivors before Windows can reap non-detached children on owner exit.
    row.after = roles.filter((key) => alive(read(key)?.pid)).join('');
  }
  row.outcome = result.reason || 'completed';
  if (io) {
    const expected = JSON.stringify([scenario, 'two words', input]);
    row.io = {
      response: result.payload?.response === expected,
      exit: result.exit,
      tail: fs.existsSync('tail') && fs.readFileSync('tail', 'utf8') === 'once\r\n',
    };
  }
  save();
}

function makeFixture(cwd, scenario) {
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
  fs.writeFileSync(path.join(cwd, 'fake node.mjs'), source.join('\n'));
  if (['cmd', 'bat'].includes(scenario)) {
    const lines = [
      `@set "WRAPPED=${scenario}"`,
      '@"%P0_NODE%" "%~dp0fake node.mjs" %*',
      '@set "rc=%errorlevel%"',
      '@echo once>>tail',
      '@exit /b %rc%',
      '',
    ];
    fs.writeFileSync(path.join(cwd, `custom tool.${scenario}`), lines.join('\r\n'));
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

// Independent, read-only top-level window sampler. The supervisor may have FFI disabled.
function windows(cwd, pids) {
  const result = { samples: 0, visible: 0 };
  const ffi = process.getBuiltinModule?.('node:ffi');
  if (!ffi) return () => result;
  const ptr = 'pointer';
  const fn = (type, ...args) => ({ return: type, arguments: args });
  const dll = ffi.dlopen('user32.dll', {
    GetTopWindow: fn(ptr, ptr),
    GetWindow: fn(ptr, ptr, 'uint32'),
    GetWindowThreadProcessId: fn('uint32', ptr, 'buffer'),
    IsWindowVisible: fn('int32', ptr),
  });
  const api = dll.functions;
  const pid = Buffer.alloc(4);
  const timer = setInterval(() => {
    const root = read(path.join(cwd, 'R'));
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

async function waitGone(pids, budget) {
  const until = now() + budget;
  while (pids.some(alive) && now() < until) await delay(10);
  return pids.filter(alive).length;
}

async function sample(mode, scenario, expectedPath) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'braid p0 windows '));
  const file = (name) => path.join(cwd, name);
  const mark = (name) => read(file(name));
  const pids = new Set();
  let closeWindows;
  try {
    const env = makeFixture(cwd, scenario);
    if (['cmd', 'bat'].includes(scenario)) closeWindows = windows(cwd, pids);
    const args = ['owner', scenario, mode, expectedPath ?? 'auto'];
    const child = cp.fork(here, args, {
      cwd,
      env,
      execArgv: mode.startsWith('--') ? [mode] : [],
      windowsHide: true,
      stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
    });
    child.on('message', ({ pid, exited }) => (exited ? pids.delete(pid) : pids.add(pid)));
    const [code] = await once(child, 'close');
    assert.equal(code, scenario === 'crash' ? 91 : 0, `${mode} ${scenario}: owner exit ${code}`);
    const { start, trigger, end, ...row } = mark('result');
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
      if (scenario === 'crash') {
        const pids = [root, middle, leaf].filter(Boolean).map((r) => r.pid);
        const survivors = await waitGone(pids, 750);
        row.after = roles.filter((key) => alive(mark(key)?.pid)).join('');
        row.cleanup_ms = survivors ? null : ms(now() - trigger);
        row.outcome = 'owner_exit_91';
      } else if (scenario === 'linger') row.cleanup_ms = ms(end - mark('final'));
      else row.cleanup_ms = ms(end - (trigger ?? mark('R.exit')));
      row.remaining = row.after.replace('S', '').length;
      row.sibling_alive = row.after.includes('S') && alive(mark('S')?.pid);
      row.descendants = orphan ? 1 : 2;
      const targets = orphan ? ['L'] : ['M', 'L'];
      row.reclaimed = targets.filter((key) => mark(key) && !row.after.includes(key)).length;
      if (orphan) {
        row.timeline = [middle?.at, leaf?.at, mark('M.exit'), mark('R.exit')].map((t) =>
          ms(t - root?.at)
        );
      }
      if (!root || !middle || !leaf || row.before !== (orphan ? 'RS' : 'RMLS')) {
        row.blind = 'fixture_not_ready';
      } else if (orphan && (!mark('orphan') || !(mark('M.exit') > leaf.at))) {
        row.blind = 'orphan_order_not_observed';
      } else if (
        orphan &&
        row.hit_path === 'tree' &&
        !row.scans.some((s) => s[1].includes('RML'))
      ) {
        row.blind = 'no_complete_chain_before_parents_exited';
      }
      row.recovery_pct = row.blind ? null : (100 * row.reclaimed) / row.descendants;
      row.fixture_release = ['R', 'M', 'L'].filter((key) => alive(mark(key)?.pid)).join('');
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

function stats(raw) {
  const sorted = raw.filter(Number.isFinite).sort((a, b) => a - b);
  const quantile = (p) => sorted[Math.ceil(sorted.length * p) - 1] ?? null;
  return { raw, n: sorted.length, p50: quantile(0.5), p90: quantile(0.9), max: quantile(1) };
}

async function bench(quick) {
  const cpus = os.cpus();
  const report = {
    os: `${os.version()} ${os.release()}`,
    arch: process.arch,
    cpu: cpus[0]?.model,
    logical: cpus.length,
    memory_gib: ms(os.totalmem() / 2 ** 30),
    node: process.version,
    quick,
    modes: [],
    paths: {},
    unobservable: [],
    findings: [],
  };
  const { modes, paths, unobservable, findings } = report;
  if (process.platform !== 'win32') {
    unobservable.push('Windows required: job and tree not run');
    process.exitCode = 2;
    return report;
  }
  const flags = ['--experimental-ffi', '--no-experimental-ffi'];
  const supported = flags.filter((f) => process.allowedNodeEnvironmentFlags.has(f));
  for (const mode of ['default', ...supported]) {
    const row = await sample(mode, 'probe');
    const reason =
      row.hit_path === 'job' ? 'gate_registered' : row.ffi ? 'gate_unavailable' : 'no_ffi';
    modes.push({ mode, reason, ...row });
    if (row.hit_path !== 'job') unobservable.push(`${mode}: job (${reason})`);
    if (!row.identity) unobservable.push(`${mode}/probe: no target identity before exit`);
  }
  const warm = quick ? 1 : 3;
  const count = quick ? 2 : 20;
  for (const key of ['job', 'tree']) {
    const mode = modes.find((m) => m.hit_path === key)?.mode;
    if (!mode && key === 'job') {
      unobservable.push('job: all samples unavailable');
      process.exitCode = 2;
      continue;
    }
    paths[key] = { mode: mode ?? 'force-tree', hits: 0, warmup: [], samples: [], cases: [] };
  }
  const keys = Object.keys(paths);
  for (let i = 0; i < warm + count; i++) {
    for (const key of i % 2 ? [...keys].reverse() : keys) {
      const group = paths[key];
      const r = await sample(group.mode, 'startup');
      if (r.hit_path === key) group.hits++;
      const valid =
        r.hit_path === key &&
        r.identity &&
        r.ready &&
        r.starts === 1 &&
        r.confirmed &&
        r.outcome === 'completed';
      if (!valid) {
        const reason = r.reason ?? (r.identity ? r.outcome : 'no_identity');
        unobservable.push(`${key}/startup#${i + 1}: ${r.hit_path}/${reason}`);
        process.exitCode = 2;
      }
      const dest = i < warm ? group.warmup : group.samples;
      dest.push(valid ? [r.ready, r.identity] : null);
    }
  }
  for (const key of keys) {
    const group = paths[key];
    group.ready_ms = stats(group.samples.map((r) => r?.[0] ?? null));
    group.identity_ms = stats(group.samples.map((r) => r?.[1] ?? null));
    delete group.samples;
    for (const name of cases) group.cases.push(await sample(group.mode, name, key));
    if (!quick) {
      const parallel = await Promise.all(steady.map((name) => sample(group.mode, name)));
      group.cases.push(...parallel);
    }
    for (const r of group.cases) {
      const id = `${key}/${r.scenario}`;
      if (r.hit_path !== key) {
        unobservable.push(`${id}: hit ${r.hit_path}`);
        process.exitCode = 2;
      }
      if (!r.identity) unobservable.push(`${id}: no target identity before stop`);
      if (r.scenario === 'crash') unobservable.push(`${id}: no cleanup receipt after owner exit`);
      if (r.blind) unobservable.push(`${id}: ${r.blind}`);
      if (r.windows && !r.windows.samples) unobservable.push(`${id}: no window samples`);
      if (r.blocked_other) findings.push(`${id}: ${r.blocked_other} other PID requests blocked`);
      if (r.remaining) findings.push(`${id}: ${r.remaining} survivors after supervision`);
      if (r.scenario === 'reject' && r.starts) findings.push(`${id}: ${r.starts} starts`);
      if (r.confirmed === false && r.scenario !== 'fault') findings.push(`${id}: ${r.reason}`);
      assert.equal(r.wrong_signals + r.waits, 0, `${id}: unsafe PID decision`);
      assert.notEqual(r.sibling_alive, false, `${id}: sibling lost`);
      assert.ok(r.windows_hide && !r.windows?.visible, `${id}: window`);
      if (r.io) assert.ok(r.io.response && r.io.exit === 37 && r.io.tail, `${id}: IO`);
      if (r.mismatch) assert.ok(r.mismatch.state === 'reused' && r.mismatch.confirmed, id);
      if (r.scenario === 'fault' && r.hit_path === key) {
        assert.equal(r.confirmed, false, id);
        const expected = key === 'job' ? 'job_exit_unconfirmed' : 'fixture_probe_failure';
        assert.equal(r.reason, expected, id);
      }
    }
  }
  return report;
}

if (process.send && process.argv[2] === 'owner') {
  const [, , , scenario, mode, expected] = process.argv;
  await owner(scenario, mode === 'force-tree', scenario === 'fault' && expected === 'tree');
} else {
  const args = process.argv.slice(2);
  assert.ok(
    args.every((a) => ['--quick', '--json'].includes(a)),
    'Use --quick and/or --json'
  );
  const report = await bench(args.includes('--quick'));
  if (args.includes('--json')) console.log(JSON.stringify(report));
  else {
    for (const m of report.modes) console.log(m.mode, m.hit_path, m.reason, m.outcome);
    for (const [key, group] of Object.entries(report.paths)) {
      console.log(key, group.mode, group.hits, 'hits; warmup [ready, identity] ms', group.warmup);
      console.log('ready_ms', group.ready_ms, 'identity_ms', group.identity_ms);
      for (const row of group.cases) console.log(JSON.stringify(row));
    }
    console.log('unobservable', report.unobservable, 'findings', report.findings);
  }
}
