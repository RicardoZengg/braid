import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { FAKE_FILES, ROOT_DIR } from '../../tests/helpers/paths.mjs';

const read = (file) => fs.readFileSync(file, 'utf8');
const json = (file) => JSON.parse(read(file));
const sha256 = (file) => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const manifest = json(path.join(ROOT_DIR, 'package.json'));
const tmp = path.join(ROOT_DIR, 'rust/target/tmp');
fs.mkdirSync(tmp, { recursive: true });
const sandbox = fs.realpathSync.native(fs.mkdtempSync(path.join(tmp, 'p6-')));
const clean = path.join(sandbox, 'clean');
const installed = path.join(clean, 'node_modules/@ricardozengg/braid');
const bin = path.join(installed, 'bin/braid.mjs');
const load = (name) => import(pathToFileURL(path.join(installed, `src/${name}.mjs`)).href);
const missing = path.join(sandbox, 'missing.node');
const binding = path.resolve(
  process.env.BRAID_RUST_NODE_PATH ?? path.join(ROOT_DIR, 'rust/target/release/braid_node.node')
);
const system = Object.fromEntries(
  Object.entries(process.env).filter(([k]) =>
    /^(path|pathext|systemroot|comspec|windir)$/iu.test(k)
  )
);

function isolate(dir) {
  const home = path.join(dir, '.braid');
  fs.mkdirSync(home, { recursive: true });
  process.chdir(dir);
  process.env = {
    ...system,
    HOME: dir,
    USERPROFILE: dir,
    TEMP: sandbox,
    TMP: sandbox,
    TMPDIR: sandbox,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
    GIT_CEILING_DIRECTORIES: sandbox,
    BRAID_HOME: home,
    BRAID_CONFIG_DIR: home,
    BRAID_NO_UPDATE_CHECK: '1',
    BRAID_RUST_NODE_PATH: binding,
  };
}

function run(file, args, { code = 0, errorPattern, transient, ...options } = {}) {
  const result = spawnSync(file, args, {
    encoding: 'utf8',
    windowsHide: true,
    input: '',
    timeout: 60_000,
    maxBuffer: 4 * 1024 * 1024,
    ...options,
  });
  if (result.error) throw result.error;
  if (result.status === 1 && transient?.test(result.stderr)) return result.stdout;
  assert.equal(result.status, code, `${path.basename(file)} ${args[1] ?? ''}: ${result.stderr}`);
  if (errorPattern) assert.match(result.stderr, errorPattern);
  return result.stdout;
}

const node = (args, options) => run(process.execPath, args, options);
const cli = (args, options) => node([bin, ...args], options);

function npm(args, cwd = ROOT_DIR) {
  const win = process.platform === 'win32';
  const command = win ? 'npm.cmd' : 'npm';
  const options = {
    cwd,
    env: {
      ...process.env,
      npm_config_cache: path.join(sandbox, 'cache'),
      npm_config_ignore_scripts: 'true',
      npm_config_offline: 'true',
      npm_config_update_notifier: 'false',
    },
  };
  if (!win) return run(command, args, options);
  // .cmd needs cmd.exe. Only pass literal switches and safe relative paths, never a shell path.
  assert.ok(args.every((arg) => /^[\w./-]+$/u.test(arg)));
  return run('cmd.exe', ['/d', '/s', '/c', command, ...args], options);
}

function audit(pkg) {
  assert.equal(pkg.name, '@ricardozengg/braid');
  for (const key of ['dependencies', 'optionalDependencies', 'peerDependencies']) {
    assert.equal(pkg[key], undefined, key);
  }
  for (const key of ['preinstall', 'install', 'postinstall']) {
    assert.equal(pkg.scripts?.[key], undefined, key);
  }
}

function packAndInstall() {
  audit(manifest);
  const [dry] = JSON.parse(npm(['pack', '--dry-run', '--json']));
  const names = dry.files.map((entry) => entry.path).sort();
  for (const name of names) {
    assert.ok(
      name === 'package.json' ||
        manifest.files.some((p) => (p.endsWith('/') ? name.startsWith(p) : name === p)),
      name
    );
    assert.doesNotMatch(name, /(^|\/)(rust|prototypes|scripts\/migration|node_modules|\.\.)\//iu);
    assert.doesNotMatch(name, /\.(rs|node|dll|so|dylib)$/iu);
  }
  const dest = `rust/target/tmp/${path.basename(sandbox)}`;
  const [real] = JSON.parse(npm(['pack', '--json', '--pack-destination', dest]));
  assert.deepEqual(real.files, dry.files);
  assert.match(real.filename, /^[\w.-]+\.tgz$/u);
  const archive = path.join(sandbox, real.filename);
  assert.equal(fs.statSync(archive).size, real.size);
  const contents = run('tar', ['-tf', archive]).trimEnd().split(/\r?\n/u).sort();
  assert.deepEqual(
    contents,
    names.map((name) => `package/${name}`)
  );
  // Break Node package self-reference to the enclosing checkout, even for eval-based consumers.
  fs.writeFileSync(path.join(clean, 'package.json'), '{"private":true}', { flag: 'wx' });
  npm(
    [
      'install',
      '--prefix',
      '.',
      '--offline',
      '--ignore-scripts',
      '--no-save',
      '--no-audit',
      '--no-fund',
      `../${real.filename}`,
    ],
    clean
  );
  assert.equal(fs.realpathSync.native(installed), installed);
  const resolve = `console.log(import.meta.resolve('@ricardozengg/braid/src/native-core.mjs'))`;
  const resolved = node(['--input-type=module', '-e', resolve]).trim();
  assert.equal(resolved, pathToFileURL(path.join(installed, 'src/native-core.mjs')).href);
  audit(json(path.join(installed, 'package.json')));
  assert.ok(names.every((name) => fs.existsSync(path.join(installed, name))));
  return {
    version: real.version,
    files: names.length,
    bytes: real.size,
    unpacked: real.unpackedSize,
    sha256: sha256(archive),
    native: names.filter((name) => name.endsWith('.node')).length,
  };
}

function mcp(tool) {
  const requests = [
    { method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {} } },
    { method: 'tools/list', params: {} },
  ];
  if (tool) requests.push({ method: 'tools/call', params: tool });
  const input = requests.map((req, id) => JSON.stringify({ jsonrpc: '2.0', id, ...req }) + '\n');
  const out = node([path.join(installed, 'src/mcp/braid-mcp.mjs')], { input: input.join('') });
  assert.ok(out.endsWith('\n'));
  const frames = out
    .slice(0, -1)
    .split(/\r?\n/u)
    .map((line) => JSON.parse(line));
  assert.equal(frames.length, requests.length);
  const results = requests.map((_, id) => {
    const frame = frames.find((f) => f.id === id);
    assert.equal(frame?.jsonrpc, '2.0');
    assert.ok(frame.result && !frame.error);
    return frame.result;
  });
  assert.equal(results[0].serverInfo.version, manifest.version);
  assert.ok(results[1].tools.some((item) => item.name === 'braid_wait'));
  return tool ? results[2] : results[1].tools.map((item) => item.name);
}

function snapshot() {
  const root = process.env.HOME;
  return fs
    .readdirSync(root, { recursive: true })
    .sort()
    .map((name) => {
      const file = path.join(root, name);
      const stat = fs.statSync(file);
      return [name, stat.mtimeMs, stat.isFile() ? sha256(file) : null];
    });
}

const repair = /Reinstall .* or roll back/iu;

async function blocked(check, message = repair) {
  try {
    await check();
  } catch (err) {
    assert.equal(err.category, 'capability_unavailable');
    assert.equal(err.effect, 'not_applied');
    assert.match(err.message, message);
    return { category: err.category, effect: err.effect };
  }
  assert.fail('core operation succeeded without a usable Rust binding');
}

async function withoutBinding(label, check) {
  const before = snapshot();
  process.env.BRAID_RUST_NODE_PATH = missing;
  try {
    await check();
    assert.deepEqual(snapshot(), before, `${label} without binding`);
  } finally {
    process.env.BRAID_RUST_NODE_PATH = binding;
  }
}

async function smokeTest() {
  const cwd = fixture('smoke');
  const { getNativeCoreStatus } = await load('native-core');
  const { cmdStatus, cmdObserve, cmdResult } = await load('commands/lifecycle');
  const { dispatchSend } = await load('dispatch-service');
  const { cmdPrune } = await load('doctor-hygiene');
  const { loadState } = await load('job-store');
  const smoke = { missing: {} };
  const before = snapshot();
  // The offline tarball has no bundled addon. Remove access to the separately staged file.
  delete process.env.BRAID_RUST_NODE_PATH;
  cli(['status'], { code: 1, errorPattern: repair });
  process.env.BRAID_RUST_NODE_PATH = missing;
  for (const flag of ['--version', '-v']) assert.ok(cli([flag]).includes(manifest.version));
  for (const flag of ['--help', '-h']) assert.match(cli([flag]), /braid send/u);
  assert.deepEqual(snapshot(), before);
  const sendOpts = { to: 'codex', prompt: 'blocked', readonly: true };
  // CLI renders only the message. Check the structured error at the installed service boundary.
  for (const [command, args, check] of [
    ['status', [], () => cmdStatus({ _: [] })],
    ['observe', ['absent'], () => cmdObserve({ _: ['absent'] })],
    ['send', ['--to', 'codex', '--readonly', '--prompt', 'blocked'], () => dispatchSend(sendOpts)],
    ['result', ['absent'], () => cmdResult({ _: ['absent'] })],
    ['prune', [], () => cmdPrune({})],
  ]) {
    assert.equal(cli([command, ...args], { code: 1, errorPattern: repair }), '');
    smoke.missing[command] = await blocked(check);
    assert.deepEqual(snapshot(), before, command);
  }
  cli(['prune'], {
    env: { ...process.env, BRAID_HOME: '.relative-home' },
    code: 1,
    errorPattern: repair,
  });
  assert.deepEqual(snapshot(), before, 'prune with relative home');
  for (const [mode, file, message] of [
    ['auto', missing, repair],
    ['js', binding, /JS core has been retired/iu],
  ]) {
    process.env.BRAID_CORE_BACKEND = mode;
    process.env.BRAID_RUST_NODE_PATH = file;
    cli(['status'], { code: 1, errorPattern: message });
    smoke[mode] = await blocked(() => loadState(), message);
    assert.deepEqual(snapshot(), before);
  }
  delete process.env.BRAID_CORE_BACKEND;
  assert.match(cli(['status']), /No braid jobs/u);
  assert.deepEqual(loadState().jobs, []);
  const { backend } = getNativeCoreStatus();
  assert.equal(backend, 'rust');
  if (process.platform === 'win32') {
    // Warm up PowerShell CIM once on cold Windows CI runners so worker tree cleanup never hits a
    // cold-start probe timeout.
    spawnSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        'Get-CimInstance Win32_Process -Filter "ProcessId=$PID" | Out-Null',
      ],
      { windowsHide: true, timeout: 20_000 }
    );
  }
  const tools = mcp();
  assert.equal(tools.length, 14);
  const called = [];
  const call = (name, args) => {
    const result = mcp({ name, arguments: { cwd, ...args } });
    const text = result.content[0].text;
    assert.equal(result.isError, false, `${name}: ${text}`);
    called.push(name);
    return text;
  };
  const job = { to: 'codex', readonly: true, prompt: 'smoke' };
  const { job_id: id } = JSON.parse(call('braid_send', job));
  assert.match(call('braid_wait', { id, timeout: '40s' }), /exit_code=0 status=done/u);
  await until(() => count(`settled:${id}`) === 1, 'MCP worker exit');
  call('braid_status', { id });
  call('braid_observe', { id });
  assert.match(call('braid_result', { id }), /smoke/u);
  call('braid_cancel', { id });
  await settle(JSON.parse(call('braid_continue', { id, prompt: 'again' })).job_id);
  await settle(JSON.parse(call('braid_restart', { id })).job_id);
  await settle(JSON.parse(call('braid_handoff', { id, to: 'claude', readonly: true })).job_id);
  call('braid_ask', job);
  call('braid_models', { target: 'codex', fast: true });
  call('braid_worktree', { action: 'list' });
  call('braid_route', { scenario: 'review' });
  const flowId = launchFlow({ stages: [stage('check', {}, { requiresApproval: true })] }, {});
  await settle(flowId, 5);
  call('braid_flow', { action: 'status', id: flowId });
  assert.deepEqual(called.sort(), tools.sort());
  smoke.rust = { backend, tools: called.length };
  return smoke;
}

const git = (cwd, ...args) => run('git', args, { cwd }).trim();
const events = () => read(process.env.P6_LOG).split('\n').filter(Boolean);
const starts = () => events().filter((s) => ['exec', 'resume', 'claude'].includes(s));
const count = (name) => events().filter((s) => s === name).length;
const write = (file, value) => fs.writeFileSync(file, value);

// Observe the fake target, not just the number of successful CLI responses.
function prepareFakes() {
  for (const [name, file] of Object.entries(FAKE_FILES)) {
    fs.copyFileSync(file, path.join(sandbox, `${name}.mjs`));
  }
  write(
    path.join(sandbox, 'observer.mjs'),
    `
    import { appendFileSync } from 'node:fs';
    const [, file, cmd, arg] = process.argv;
    const log = (event) => appendFileSync(process.env.P6_LOG, event + '\\n');
    if (file === process.env.CODEX_BIN && cmd === 'exec' && !process.argv.includes('--help')) {
      log(arg === 'resume' ? 'resume' : 'exec');
    }
    if (file === process.env.CLAUDE_BIN && process.argv.includes('--output-format')) log('claude');
    if (file === process.env.BRAID_BIN) {
      if (cmd === 'cancel' || cmd === '_flow_worker') log(cmd);
      if (cmd === '_worker' || cmd === '_flow_worker') {
        process.on('exit', () => log('settled:' + arg));
      }
    }
  `
  );
}

function fixture(name) {
  const dir = path.join(clean, name);
  isolate(dir);
  Object.assign(process.env, {
    P6_LOG: path.join(dir, 'actions'),
    BRAID_BIN: bin,
    NODE_OPTIONS: `--import=${pathToFileURL(path.join(sandbox, 'observer.mjs')).href}`,
  });
  for (const target of Object.keys(FAKE_FILES)) {
    process.env[`${target.toUpperCase()}_BIN`] = path.join(sandbox, `${target}.mjs`);
  }
  write(process.env.P6_LOG, '');
  const root = path.join(dir, 'repo');
  git(dir, 'init', '-q', root);
  process.chdir(root);
  return root;
}

async function until(check, label) {
  const end = Date.now() + 15_000;
  while (!check()) {
    assert.ok(Date.now() < end, `timed out: ${label}`);
    await delay(30);
  }
}

function hold(label) {
  const ready = path.join(process.env.BRAID_HOME, `${label}.ready`);
  const release = `${ready}.release`;
  return {
    env: { ...process.env, FAKE_CODEX_READY_FILE: ready, FAKE_CODEX_RELEASE_FILE: release },
    ready: () => until(() => fs.existsSync(ready), label),
    release: () => write(release, 'go'),
  };
}

function send(prompt, { env, args = [] } = {}) {
  const cmd = ['send', '--to', 'codex', '--readonly', '--raw', '--prompt', prompt, '--json'];
  return JSON.parse(cli([...cmd, ...args], { env })).job_id;
}

async function settle(id, code = 0, round = 1) {
  cli(['wait', id, '--timeout', '40s'], { code });
  await until(() => count(`settled:${id}`) === round, `worker exit ${id}`);
}

async function routing(root, store) {
  const { executeControlAction } = await load('control-actions');
  const { dispatchAutoSafeRoute } = await load('routing');
  const { readRoutingState } = await load('routing-state');
  const other = path.join(path.dirname(root), 'other');
  git(root, 'init', '-q', other);
  const project = path.join(root, 'braid.config.json');
  write(project, JSON.stringify({ routing: { mode: 'off' } }));
  const patch = {
    routing: {
      mode: 'auto_safe',
      candidates: ['codex'],
      autoSafeScenarios: ['review'],
      maxAutoDelegatesPerSession: 1,
    },
  };
  const saved = await executeControlAction({
    action: 'settings:patch',
    workspace: root,
    payload: { scope: 'global', patch },
  });
  assert.equal(saved.body.config.routing.mode, 'off');
  assert.equal(json(saved.body.path).routing.mode, 'auto_safe');
  const input = { scenario: 'review', prompt: 'review', sessionId: 'last' };
  const used = () => readRoutingState().sessions.last?.count ?? 0;
  const { body } = await executeControlAction({
    action: 'routing:preview',
    workspace: other,
    payload: input,
  });
  assert.equal(body.decision, 'auto_safe');
  assert.equal(body.remaining_budget, 1);
  assert.deepEqual(store.loadState(other).jobs, []);
  const preview = starts().length;
  assert.equal(preview, 0);
  const budget = [used()];
  const request = { ...input, cwd: other, execute: true };
  let claims = 0;
  let fail;
  const dispatchSend = () => {
    claims++;
    return new Promise((_, reject) => {
      fail = reject;
    });
  };
  // Keep the first reservation in flight until the competing call has returned.
  const first = dispatchAutoSafeRoute(request, { dispatchSend });
  budget.push(used());
  const rival = await dispatchAutoSafeRoute(request, {
    dispatchSend() {
      claims++;
      throw new Error('unexpected second claim');
    },
  });
  assert.equal(rival.reason, 'session_budget_exhausted');
  assert.equal(claims, 1);
  fail(new Error('not started'));
  const failed = await first;
  assert.equal(failed.reason, 'launch_failed');
  budget.push(used());
  const retry = await dispatchAutoSafeRoute(request);
  assert.equal(retry.dispatched, true, retry.error);
  budget.push(used());
  assert.deepEqual(budget, [0, 1, 0, 1]);
  process.chdir(other);
  await settle(retry.job.id);
  assert.deepEqual(starts(), ['exec']);
  const { jobs } = store.loadState(other);
  assert.equal(jobs.length, 1);
  return {
    turn: jobs[0],
    input: { ...input, project: json(project).routing.mode, global: patch.routing.mode },
    output: { decision: body.decision, rival: rival.reason, first: failed.reason },
    disk: { budget, jobs: jobs.length },
    actions: { preview, claims, starts: starts() },
  };
}

async function lifecycle(root, store) {
  const { executeControlAction } = await load('control-actions');
  const { steerExecutionId } = await load('steer');
  const gate = hold('initial');
  const id = send('first', gate);
  await gate.ready();
  // The fake signals readiness before its thread.started event reaches the worker's state lock.
  await until(() => store.loadState(root).sessions[id]?.conversation_id, 'thread persisted');
  const before = store.loadState(root);
  const [old] = before.jobs;
  const wait = mcp({ name: 'braid_wait', arguments: { id, cwd: root, timeout: '1s' } });
  assert.equal(wait.isError, false);
  const [header, text] = wait.content[0].text.split('\n');
  assert.match(header, /exit_code=2 status=running/u);
  const snapshot = JSON.parse(text);
  assert.equal(snapshot.job_id, id);
  assert.equal(snapshot.started_at, old.started_at);
  assert.deepEqual(store.loadState(root), before);
  const payload = { id, executionId: steerExecutionId(old) };
  const view = await executeControlAction({ action: 'detail', workspace: root, payload });
  assert.equal(view.body.job.id, id);
  assert.equal(view.body.job.execution_id, payload.executionId);
  // Windows may report a cleanup timeout just before the worker exits. Don't signal twice.
  cli(['cancel', id], { transient: /\bcleanup_timeout\b/u });
  await settle(id, 4);
  const next = hold('restart');
  const newer = JSON.parse(cli(['restart', id, '--json'], { env: next.env })).job_id;
  await next.ready();
  const current = store.loadState(root).jobs.find((j) => j.id === newer);
  assert.equal(current.restarted_from, id);
  assert.equal(current.status, 'running');
  assert.notEqual(steerExecutionId(current), payload.executionId);
  const late = (key) =>
    store.finishJob(key, 'late', { status: 'done' }, root, { expectedWorker: old });
  assert.equal(late(id), null);
  assert.equal(late(newer), null);
  next.release();
  await settle(newer);
  const jobs = store.loadState(root).jobs;
  const status = jobs.map((j) => j.status);
  assert.deepEqual(status, ['canceled', 'done']);
  assert.match(read(jobs[1].result_file), /prompt_echo=first/u);
  assert.deepEqual(starts(), ['exec', 'exec']);
  assert.equal(count('cancel'), 1);
  return {
    turn: jobs[1],
    input: { prompt: 'first', timeout: '1s', restart: id },
    output: { exit: Number(header.match(/exit_code=(\d+)/u)[1]), id: snapshot.job_id, newer },
    disk: { status, late: false },
    actions: { starts: starts(), cancels: count('cancel') },
  };
}

function stage(key, task = {}, options = {}) {
  const base = { key: 'task', target: 'codex', prompt: key, readonly: true };
  return { key, tasks: [{ ...base, ...task }], ...options };
}

function launchFlow(definition, gate) {
  const file = path.resolve('staged.mjs');
  write(file, `export const workflow = ${JSON.stringify(definition)};\n`);
  const cmd = ['flow', file, '--json', '--prompt', 'check'];
  return JSON.parse(cli(cmd, { env: gate.env })).flow_id;
}

function advanceHead(cwd, parent) {
  const tree = git(cwd, 'write-tree');
  const args = parent ? ['-p', parent] : [];
  const sha = git(
    cwd,
    '-c',
    'user.name=P6',
    '-c',
    'user.email=p6@example.invalid',
    'commit-tree',
    tree,
    ...args,
    '-m',
    'fixture'
  );
  git(cwd, 'update-ref', 'HEAD', sha);
  return sha;
}

async function nested(outer, store) {
  const { cleanupManagedWorktree } = await load('worktree');
  const { computeVerificationFreshness } = await load('verify-runner');
  const root = path.join(outer, 'inner');
  git(outer, 'init', '-q', root);
  process.chdir(root);
  const base = advanceHead(root);
  const gate = hold('verify');
  const verify = 'git rev-parse HEAD';
  const stages = [
    stage('build', { worktree: 'nested', verify, readonly: false }),
    stage('ship', {}, { requiresApproval: true, verifyGate: 'required' }),
  ];
  const id = launchFlow({ stages }, gate);
  await gate.ready();
  const parent = () => store.loadState(root).jobs.find((j) => j.id === id);
  const childId = parent().workflow.tasks['build/task'].job_id;
  const child = () => store.lookupJob(childId, root).job;
  const wt = child().worktree_path;
  assert.ok(wt.startsWith(path.join(process.env.BRAID_HOME, 'worktrees') + path.sep));
  assert.equal(git(wt, 'rev-parse', 'HEAD'), base);
  assert.equal(store.loadState(outer).jobs.length, 0);
  const active = cleanupManagedWorktree(root, wt, { force: true });
  assert.deepEqual(active.active_jobs, [childId]);
  assert.ok(fs.existsSync(wt));
  gate.release();
  await settle(id, 5);
  const turn = child();
  const evidence = turn.verification;
  assert.equal(evidence.ok, true);
  assert.equal(evidence.git_head, base);
  assert.equal(computeVerificationFreshness(evidence, wt), 'current');
  const changed = advanceHead(wt, base);
  assert.notEqual(changed, base);
  assert.equal(computeVerificationFreshness(evidence, wt), 'stale');
  cli(['flow', 'approve', id, 'ship', '--json'], { code: 1, errorPattern: /verify_gate_blocked/u });
  assert.equal(parent().workflow.phase, 'waiting_approval');
  assert.deepEqual(starts(), ['exec']);
  cli(['flow', 'cancel', id, '--json']);
  assert.equal(parent().status, 'canceled');
  // Interrupt between Git's worktree removal and branch cleanup; retry through Braid.
  git(root, 'worktree', 'remove', wt);
  // Rust refuses to delete an unregistered branch. Restore the verified checkout before retry.
  assert.equal(cleanupManagedWorktree(root, wt, { force: true }).ok, false);
  assert.equal(git(root, 'rev-parse', 'refs/heads/braid/nested'), changed);
  git(root, 'worktree', 'add', wt, 'braid/nested');
  assert.equal(git(wt, 'rev-parse', 'HEAD'), changed);
  const retry = cleanupManagedWorktree(root, wt, { force: true });
  assert.ok(retry.ok && retry.branch_deleted, JSON.stringify(retry));
  assert.equal(git(root, 'branch', '--list', 'braid/nested'), '');
  assert.equal(git(root, 'rev-parse', 'HEAD'), base);
  return {
    turn,
    input: { verify, worktree: 'inner/nested', interruption: 'before branch removal' },
    output: { gate: 'verify_gate_blocked', active: active.active_jobs.length },
    disk: { head_changed: base !== changed, branch_deleted: retry.branch_deleted },
    actions: { starts: starts(), approvals: count('_flow_worker') - 1, cleanup_retries: 1 },
  };
}

async function flow(root, store) {
  const { callTool } = await load('mcp/tools');
  const { dispatchJobCallbacks } = await load('job-callbacks');
  const { loadFlowTrace } = await load('flow/trace');
  const { saveWorkflowCheckpoint } = await load('flow/checkpoint');
  const stages = [
    stage('slow', {}, { dependsOn: [] }),
    stage('fast', { target: 'claude' }, { dependsOn: [] }),
    stage('ship', {}, { dependsOn: ['slow', 'fast'], requiresApproval: true }),
  ];
  const gate = hold('slow');
  const id = launchFlow({ parallelStages: true, stages }, gate);
  const jobs = () => store.loadState(root).jobs;
  const parent = () => jobs().find((j) => j.id === id);
  const task = (key) => parent().workflow.tasks[`${key}/task`];
  await gate.ready();
  await until(() => task('fast').phase === 'done', 'fast branch');
  assert.equal(task('slow').phase, 'running');
  gate.release();
  await settle(id, 5);
  const preserved = task('fast');
  const [first, second] = jobs().filter((j) => j.flow_id === id && j.id !== id);
  assert.equal(first.flow_stage, 'slow');
  assert.ok(second.completed_seq < first.completed_seq);

  const approvals = count('_flow_worker');
  await withoutBinding('approval', () => {
    cli(['flow', 'approve', id, 'ship', '--json'], { code: 1, errorPattern: repair });
  });
  const ship = hold('ship');
  // A competing native claim can lose the snapshot race before it sees already_running.
  const vote = (text, failed) => {
    if (!failed) return JSON.parse(text);
    assert.equal(text.trim(), 'braid error: Flow execution changed. Refresh the flow.');
    return { conflict: true };
  };
  const votes = await Promise.all([
    promisify(execFile)(process.execPath, [bin, 'flow', 'approve', id, 'ship', '--json'], {
      env: ship.env,
      windowsHide: true,
      timeout: 30_000,
    }).then(
      ({ stdout }) => vote(stdout, false),
      (error) => {
        if (error.code !== 1) throw error;
        return vote(error.stderr, true);
      }
    ),
    callTool(bin, 'braid_flow', { id, cwd: root, action: 'approve', stage: 'ship' }, ship).then(
      (result) => vote(result.content[0].text, result.isError)
    ),
  ]).finally(ship.release);
  assert.equal(votes.filter((v) => v.ok && v.pid).length, 1);
  assert.equal(votes.filter((v) => v.already_running || v.conflict).length, 1);
  await settle(id, 0, 2);
  const admitted = count('_flow_worker') - approvals;
  assert.equal(admitted, 1);
  const previous = parent();
  assert.equal(previous.workflow.execution_seq, 2);
  const priorTrace = loadFlowTrace(id, root).steps;
  assert.equal(priorTrace.length, 3);
  let ack;
  let callbacks = 0;
  const pending = dispatchJobCallbacks(previous, {
    root,
    config: { callbacks: { events: ['done'], webhookUrl: 'https://example.invalid/notify' } },
    fetchImpl: () => {
      callbacks++;
      return new Promise((resolve) => {
        ack = resolve;
      });
    },
  });
  assert.equal(parent().callback_receipts[0].status, 'pending');
  const next = hold('rerun');
  const cmd = ['flow', 'rerun', id, '--from', 'slow', '--json'];
  const rerun = JSON.parse(cli(cmd, { env: next.env }));
  assert.deepEqual(rerun.preserved_stages, ['fast']);
  await next.ready();
  assert.equal(parent().status, 'running');
  const expectedSeq = previous.workflow.execution_seq;
  assert.equal(store.finishJob(id, 'obsolete', { status: 'done' }, root, { expectedSeq }), null);
  assert.ok(saveWorkflowCheckpoint(id, previous.workflow, root, { expectedSeq }).stale);
  ack({ ok: true, status: 200 });
  // The native claim belongs to the archived generation; a late ACK cannot settle it.
  assert.deepEqual(await pending, []);
  assert.equal(callbacks, 1);
  next.release();
  await settle(id, 5, 3);
  const current = parent();
  assert.equal(current.workflow.execution_seq, 3);
  assert.deepEqual(task('fast'), preserved);
  assert.equal(task('slow').execution_seq, 3);
  assert.notEqual(task('slow').job_id, first.id);
  assert.equal(task('ship').job_id, null);
  assert.equal(current.callback_receipts, undefined);
  assert.equal(current.callback_receipt_history.at(-1).execution_seq, 2);
  assert.equal(current.callback_receipt_history.at(-1).status, 'pending');
  assert.match(read(current.result_file), /paused before stage "ship"/u);
  assert.ok(!read(current.result_file).includes('obsolete'));
  const trace = loadFlowTrace(id, root);
  assert.deepEqual(trace.graph.waitingStages, ['ship']);
  assert.deepEqual(trace.steps.slice(0, 3), priorTrace);
  assert.deepEqual(
    trace.steps.slice(3).map((s) => s.jobId),
    [task('slow').job_id]
  );
  assert.deepEqual(starts().sort(), ['claude', 'exec', 'exec', 'exec']);
  return {
    turn: jobs().find((job) => job.id === task('slow').job_id),
    input: {
      completed: [second.flow_stage, first.flow_stage],
      approve: ['cli', 'mcp'],
      from: 'slow',
    },
    output: { waiting: trace.graph.waitingStages, preserved: rerun.preserved_stages },
    disk: {
      generation: current.workflow.execution_seq,
      trace: trace.steps.length,
      archived: expectedSeq,
    },
    actions: { starts: starts(), approvals: admitted, callbacks },
  };
}

async function delivery(root, store) {
  const { queueDshReportReinject, reconcileDshReportReinject } = await load('dsh-report-reinject');
  const session = 'p6-session';
  const id = send('delivery', { args: ['--caller-host', 'dsh', '--caller-session', session] });
  await settle(id);
  const [job] = store.loadState(root).jobs;
  const resultText = read(job.result_file);
  const before = cli(['result', id]);
  assert.match(before, /prompt_echo=delivery/u);
  const config = { dshReportReinject: true };
  const queued = queueDshReportReinject(job, { config, resultText, root });
  assert.equal(queued.status, 'pending');
  const received = [];
  await withoutBinding('delivery', () =>
    blocked(() =>
      reconcileDshReportReinject({
        workspace: root,
        injectReport: (payload) => received.push(payload),
      })
    )
  );
  assert.deepEqual(received, []);
  const attempt = await reconcileDshReportReinject({
    workspace: root,
    injectReport(payload) {
      received.push(payload);
      throw new Error('disconnected after receipt');
    },
  });
  assert.equal(attempt.unknown.length, 1);
  assert.deepEqual(
    received.map((r) => r.sessionId),
    [session]
  );
  assert.match(received[0].text, /delivery/u);
  // Restart in a separate process: in-memory deduplication must not hide a bad receipt.
  const restart = `
    import { reconcileDshReportReinject } from '@ricardozengg/braid/src/dsh-report-reinject.mjs';
    import { reconcileDeletedHostSessions } from '@ricardozengg/braid/src/host-session-sync.mjs';
    const workspace = process.cwd();
    let sends = 0;
    const probes = [];
    await reconcileDshReportReinject({ workspace, injectReport() { sends++; } });
    const { deleted } = await reconcileDeletedHostSessions({
      workspace, host: 'dsh',
      probeDeleted(id) { probes.push(id); throw new Error('offline'); },
    });
    console.log(JSON.stringify({ sends, probes, deleted }));
  `;
  const after = JSON.parse(node(['--input-type=module', '-e', restart]));
  assert.deepEqual(after, { sends: 0, probes: [session], deleted: [] });
  const [saved] = store.loadState(root).jobs;
  assert.equal(saved.report_reinject.status, 'unknown');
  assert.equal(saved.report_reinject.key, queued.key);
  assert.equal(read(saved.result_file), resultText);
  assert.equal(cli(['result', id]), before);
  assert.deepEqual(starts(), ['exec']);
  return {
    turn: saved,
    input: { session, ack: 'lost', probe: 'offline' },
    output: { resends: after.sends, result_bytes: Buffer.byteLength(resultText) },
    disk: { receipt: saved.report_reinject.status, status: saved.status },
    actions: {
      starts: starts(),
      injections: received.length,
      probes: after.probes.length,
      deletions: after.deleted.length,
    },
  };
}

// Read the installed package in a fresh process, independent of the script's module cache.
function readTurn() {
  const script = `
    import { loadState } from '@ricardozengg/braid/src/job-store.mjs';
    import { readJobEventTimeline } from '@ricardozengg/braid/src/job-events-stream.mjs';
    import * as core from '@ricardozengg/braid/src/native-core.mjs';
    const [job] = loadState().jobs;
    const timeline = readJobEventTimeline(job.events_file);
    const { backend, handshake } = core.getNativeCoreStatus();
    const status = core.invokeNativeReadonlyQuery('query.status', {
      root: process.cwd(), home: process.env.BRAID_HOME, id: job.id,
    });
    const { id, status: state } = status;
    console.log(JSON.stringify({ backend, handshake, id, state, timeline }));
  `;
  return JSON.parse(node(['--input-type=module', '-e', script]));
}

async function verifyCompatibility() {
  const root = fixture('compatibility');
  const store = await load('job-store');
  const { planArtifactCleanup } = await load('job-artifacts');
  const id = send('before');
  await settle(id);
  const { workspaceTrajectoryDir } = await load('config');
  const dir = workspaceTrajectoryDir(root);
  assert.equal(path.dirname(dir), path.join(process.env.HOME, '.braid', 'trajectories'));
  const state = path.join(dir, 'state.json');
  const [first] = json(state).jobs;
  assert.equal(first.id, id);
  assert.equal(first.status, 'done');
  const files = [
    first.events_file,
    first.spec_file,
    first.result_file,
    first.result_file + '.status.json',
  ];
  for (const file of files) assert.equal(path.dirname(file), path.join(dir, 'jobs'));
  assert.equal(json(first.spec_file).target, 'codex');
  assert.equal(json(first.result_file + '.status.json').status, 'done');
  const rows = read(first.events_file).trimEnd().split(/\r?\n/u);
  for (const line of rows) assert.ok(JSON.parse(line).type);
  const hashes = files.map(sha256);
  const rust = readTurn();
  assert.equal(rust.backend, 'rust');
  assert.equal(rust.handshake.version, 1);
  assert.equal(rust.id, id);
  assert.equal(rust.state, 'done');
  assert.ok(rust.timeline.items.length > 0);
  assert.equal(rust.timeline.byte_offset, fs.statSync(first.events_file).size);
  // Stage an interrupted cleanup for a retired artifact, never a live turn's files.
  const orphan = path.join(dir, 'jobs', 'obsolete.log');
  write(orphan, 'expired');
  const plan = planArtifactCleanup(dir, [{ id: 'expired', log_file: orphan }]);
  assert.equal(plan.length, 1);
  store.updateState((s) => {
    s.pending_artifacts = plan;
  }, root);
  assert.deepEqual(starts(), ['exec']);
  const args = ['continue', '--id', id, '--prompt', 'after', '--json'];
  await withoutBinding('dispatch and cleanup', async () => {
    cli(args, { code: 1, errorPattern: repair });
    cli(['prune'], { code: 1, errorPattern: repair });
    await blocked(() => store.retryArtifactCleanup(dir));
  });
  assert.deepEqual(readTurn(), rust);
  assert.match(cli(['result', id]), /prompt_echo=before/u);
  const next = JSON.parse(cli(args)).job_id;
  await settle(next);
  const cleanup = store.retryArtifactCleanup(dir);
  assert.deepEqual(cleanup.removed, [orphan]);
  assert.equal(store.retryArtifactCleanup(dir), null);
  const saved = json(state);
  assert.equal(saved.pending_artifacts, undefined);
  assert.deepEqual(
    saved.jobs.map((job) => job.id),
    [id, next]
  );
  assert.equal(saved.jobs[1].continued_from, id);
  assert.equal(saved.jobs[1].conversation_id, first.conversation_id);
  assert.equal(saved.jobs[1].status, 'done');
  assert.match(cli(['result', next]), /resumed=true[\s\S]*prompt_echo=after/u);
  assert.deepEqual(files.map(sha256), hashes);
  assert.deepEqual(starts(), ['exec', 'resume']);
  return {
    actual_backend: rust.backend,
    protocol: rust.handshake.version,
    binding_sha256: sha256(binding),
    binding_bytes: fs.statSync(binding).size,
    events_bytes: rust.timeline.byte_offset,
    events: rows.length,
    starts: starts(),
    kept: saved.jobs.length,
    cleaned: cleanup.removed.length,
  };
}

async function retirementReview(smoke) {
  const { scanInventory, checkMapping } = await import('./p0-contracts.mjs');
  const inventory = scanInventory();
  checkMapping(inventory);
  const modules = [
    'config',
    'routing',
    'job-store',
    'job-events-stream',
    'dispatch-service',
    'job-worker',
    'worktree',
    'flow/checkpoint',
    'flow/staged-runner',
    'job-callbacks',
    'dsh-report-reinject',
    'host-session-sync',
    'native-core',
  ];
  for (const name of modules) {
    const file = `src/${name}.mjs`;
    assert.equal(sha256(path.join(ROOT_DIR, file)), sha256(path.join(installed, file)));
  }
  const audit = node([path.join(ROOT_DIR, 'scripts/migration/p6-02-entry-audit.mjs')]);
  assert.match(audit, /unassigned=0\b/u);
  const counts = audit.match(/Rust bridge=(\d+) adapter=(\d+) JS transition=(\d+)/u);
  assert.ok(counts);
  const totals = {
    rust: Number(counts[1]),
    adapter: Number(counts[2]),
    transition: Number(counts[3]),
  };
  assert.deepEqual(totals, { rust: 114, adapter: 125, transition: 0 });
  const unavailable = { category: 'capability_unavailable', effect: 'not_applied' };
  assert.deepEqual(smoke.js, unavailable);
  assert.deepEqual(smoke.auto, unavailable);
  for (const operation of ['status', 'observe', 'send', 'result', 'prune']) {
    assert.deepEqual(smoke.missing[operation], unavailable);
  }
  const workflow = read(path.join(ROOT_DIR, '.github/workflows/rust-core-release.yml'));
  const runners = [...workflow.matchAll(/os: ([\w.-]+), arch: (x64|arm64)/gu)];
  const versions = workflow.match(/node: \[([^\]]+)\]/u)[1].match(/\d+/gu);
  const host = `${process.platform}/${process.arch}/node${process.versions.node.split('.')[0]}`;
  const matrix = runners.flatMap(([, runner, arch]) => {
    const os = { windows: 'win32', ubuntu: 'linux', macos: 'darwin' }[runner.split('-')[0]];
    assert.ok(os, runner);
    return versions.map((major) => `${os}/${arch}/node${major}`);
  });
  assert.equal(new Set(matrix).size, 10);
  return {
    inventory: Object.fromEntries(Object.entries(inventory).map(([k, list]) => [k, list.length])),
    totals,
    retired: true,
    forced_js_blocked: true,
    missing_binding_fail_closed: true,
    pending_elsewhere: matrix.filter((key) => key !== host),
    approved: false,
  };
}

async function scenario(runCase) {
  const root = fixture(runCase.name);
  const store = await load('job-store');
  const { getNativeCoreStatus } = await load('native-core');
  const { readJobEventTimeline } = await load('job-events-stream');
  try {
    const { turn, ...report } = await runCase(root, store);
    assert.equal(turn.status, 'done');
    const timeline = readJobEventTimeline(turn.events_file);
    assert.ok(timeline.items.length > 0);
    assert.equal(timeline.byte_offset, fs.statSync(turn.events_file).size);
    const { backend } = getNativeCoreStatus();
    assert.equal(backend, 'rust');
    return {
      name: runCase.name,
      actual_backend: backend,
      events_bytes: timeline.byte_offset,
      ...report,
    };
  } finally {
    for (const job of store.loadState(process.cwd()).jobs) {
      if (job.status === 'running') cli(['cancel', job.id]);
    }
  }
}

try {
  assert.ok(
    fs.statSync(binding, { throwIfNoEntry: false })?.isFile(),
    'Set BRAID_RUST_NODE_PATH to braid_node.node'
  );
  isolate(clean);
  const pack = packAndInstall();
  prepareFakes();
  const smoke = await smokeTest();
  const scenarios = [];
  for (const check of [routing, lifecycle, nested, flow, delivery]) {
    scenarios.push(await scenario(check));
  }
  const compatibility = await verifyCompatibility();
  const retirement = await retirementReview(smoke);
  const host = { os: process.platform, arch: process.arch, node: process.version };
  console.log(JSON.stringify({ host, pack, smoke, scenarios, compatibility, retirement }, null, 2));
} finally {
  process.chdir(ROOT_DIR);
  fs.rmSync(sandbox, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
