import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { appTools } from '../../src/mcp/codex-app.mjs';
import { runInProcess } from '../../src/mcp/in-process.mjs';
import { callTool, TOOLS } from '../../src/mcp/tools.mjs';
import { BRAID_BIN, FAKE_FILES, ROOT_DIR } from '../../tests/helpers/paths.mjs';

const read = (file) => fs.readFileSync(path.join(ROOT_DIR, file), 'utf8');
const matches = (text, pattern) => Array.from(text.matchAll(pattern), (match) => match[1]);
const quoted = (text) => matches(text, /'([^']+)'/gu);
const unique = (items) => [...new Set(items)];

// Only the baseline's declarative tables are supported. Fail closed on unfamiliar member syntax.
function keys(text, table) {
  const block = text.split(`const ${table} = {`)[1]?.split(/^\};/mu)[0];
  assert.ok(block, table);
  return matches(block, /^ {2}(?![})])(\S.*)/gmu).map((line) => {
    const member = /^(?:'([^']+)'|(\w+)):/u.exec(line);
    assert.ok(member, `${table}: ${line}`);
    return member[1] || member[2];
  });
}

function scanExtra(cli) {
  const args = read('src/cli-args.mjs');
  const flow = read('src/commands/flow.mjs');
  const worktree = read('src/commands/worktree.mjs');
  const lifecycle = read('src/commands/lifecycle.mjs');
  const route = read('src/commands/route.mjs');
  const admin = read('src/commands/admin.mjs');
  return [
    ...matches(cli, /subcmd === '(\w+)'/gu),
    ...matches(args, /^ {2}'(-[^']+)': '(?:version|help)'/gmu),
    ...matches(flow, /first === '(\w+)'/gu).map((key) => `flow ${key}`),
    ...matches(worktree, /action === '(\w+)'/gu).map((key) => `worktree ${key}`),
    ...matches(lifecycle, /action !== '(\w+)'/gu).map((key) => `callback ${key}`),
    ...matches(route, /opts\._\[0\] === '(\w+)'/gu).map((key) => `route ${key}`),
    ...matches(admin, /opts\._\[0\] === '(\w+)'/gu).map((key) => `config ${key}`),
    ...matches(route, /if \(opts\.(execute) === true/gu).map((key) => `route --${key}`),
    ...matches(admin, /if \(opts\.(init)\)/gu).map((key) => `config --${key}`),
  ];
}

function scanCodex(control) {
  const board = read('src/codex-board.mjs');
  const steer = control.match(/function isSteerAction[^}]+/u)[0];
  assert.match(board, /isSteerAction\(action\)/u);
  return unique([
    ...matches(board, /action === '([^']+)'/gu),
    ...quoted(board.match(/const SETTINGS_ACTIONS = new Set\(\[[^\]]+/u)[0]),
    ...quoted(board.match(/const allowed = \[[^\]]+/u)[0]),
    ...matches(board, /allowed\.push\('([^']+)'/gu),
    ...quoted(steer),
  ]);
}

function scanSidecar() {
  const routes = read('src/sidecar/routes.mjs');
  const server = read('src/sidecar/server.mjs');
  const assets = read('src/sidecar/static-cache.mjs');
  const [get, post] = routes.split('const POST_ROUTE_ACTIONS =');
  const pathname = /(?:url\.pathname|\bp) === '(\/[^']*)'/gu;
  const files = [...matches(assets, pathname), ...keys(assets, 'STATIC_FILES')];
  assert.match(server, /req.method === 'HEAD'/u);
  return [
    ...unique([...matches(get + server, pathname), ...files]).map((key) => `GET ${key}`),
    ...files.map((key) => `HEAD ${key}`),
    ...[...keys(routes, 'POST_ROUTE_ACTIONS'), ...matches(post, pathname)].map(
      (key) => `POST ${key}`
    ),
  ];
}

function callSites(files) {
  return Object.entries(files).flatMap(([file, names]) => {
    const source = read(`src/${file}`);
    return names.map((name) => {
      assert.match(source, new RegExp(`(?<!function )\\b${name}\\(`, 'u'), `${file}: ${name}`);
      return name;
    });
  });
}

export function scanInventory() {
  const cli = read('src/cli.mjs');
  const control = read('src/control-actions.mjs');
  const dsh = read('dsh/index.mjs');
  const dshHooks = /(?:=> |await |= )(watchDsh\w+|syncDeleted\w+|reinjectFinished\w+)\(/gu;
  const sdk = read('src/flow/index.mjs');
  assert.match(read('src/host-session-sync.mjs'), /await deleteSessionJobs\(groups, sessions\)/u);
  assert.match(read('src/worker-shared.mjs'), /new URL\('\.\/worker-delivery-watch\.mjs'/u);
  const inventory = {
    cli: keys(cli, 'SUBCOMMAND_HANDLERS'),
    extra: scanExtra(cli),
    control: keys(control, 'CONTROL_ACTION_HANDLERS'),
    mcp: TOOLS.map((tool) => tool.name),
    apps: appTools.map((tool) => tool.name),
    fast: keys(read('src/mcp/in-process.mjs'), 'FAST_RUNNERS'),
    actions: TOOLS.flatMap(({ name, inputSchema }) =>
      (inputSchema.properties.action?.enum || []).map((key) => `${name} ${key}`)
    ),
    codex: scanCodex(control),
    dsh: [
      ...matches(dsh, /ctx\.inject\(\['(\w+)'/gu),
      ...matches(dsh, /name: '(braid-[^']+)'/gu),
      ...Array.from(dsh.matchAll(/path: '([^']+)',\s+methods: \['(\w+)'/gu), (m) => {
        return `${m[2]} ${m[1]}`;
      }),
    ],
    sidecar: scanSidecar(),
    flow: matches(sdk, /export\s*\{([^}]+)\}/gu).flatMap((names) => names.trim().split(/,\s*/u)),
    background: [
      ...unique(matches(dsh, dshHooks)),
      ...callSites({
        'worker-shared.mjs': [
          'watchWorkerDelivery',
          'dispatchJobCallbacks',
          'queueDshReportReinject',
        ],
        'worker-delivery-watch.mjs': ['recoverWorkerExit'],
        'codex-board.mjs': ['scheduleCodexDeletedReconcile'],
        'sidecar/routes.mjs': ['refreshAgySessionsInBackground', 'scheduleDeletedAgySync'],
        'sidecar/sse.mjs': ['createPendingDirPoller'],
        'mcp/braid-mcp.mjs': ['triggerUpdateCheckOnce'],
        'ui/parts/board-poll.js': ['scheduleNextPoll', 'deliveryStamp'],
        'ui/parts/workbench.js': ['refreshBoard'],
      }),
    ],
    implicit: callSites({
      'model-catalog.mjs': ['writeProbeCache'],
      'sidecar/routes.mjs': ['reconcileDeletedHostSessions'],
      'job-store.mjs': ['pruneOldJobs'],
    }),
  };
  for (const [surface, names] of Object.entries(inventory)) {
    assert.equal(unique(names).length, names.length, `duplicate ${surface} entry`);
    names.sort();
  }
  const handlers = matches(read('src/mcp/tools.mjs'), /^ {2}async (braid_\w+)\(/gmu);
  assert.deepEqual(handlers.sort(), inventory.mcp);
  return inventory;
}

export function checkMapping(inventory) {
  const documented = {};
  let surfaces;
  for (const line of read('docs/migration/p0-01-contracts.md').split(/\r?\n/u)) {
    if (line.startsWith('### ')) surfaces = line.slice(4).split(' + ');
    if (!line.startsWith('| `')) continue;
    const cells = line
      .slice(1, -1)
      .split('|')
      .map((cell) => cell.trim());
    assert.equal(cells.length, 6, line);
    assert.ok(cells.every(Boolean) && cells[4].includes('/'), line);
    for (const name of surfaces) {
      documented[name] ??= [];
      documented[name].push(cells[0].slice(1, -1));
    }
  }
  for (const names of Object.values(documented)) names.sort();
  assert.deepEqual(documented, inventory);
}

const script = fileURLToPath(import.meta.url);
const systemKeys = ['PATH', 'PATHEXT', 'SystemRoot', 'ComSpec', 'WINDIR', 'TEMP', 'TMP', 'TMPDIR'];

function node(args, options = {}) {
  const result = spawnSync(process.execPath, args, {
    windowsHide: true,
    encoding: 'utf8',
    input: '',
    maxBuffer: 4 * 1024 * 1024,
    ...options,
  });
  if (result.error) throw result.error;
  assert.equal(result.signal, null);
  return { exitCode: result.status, stdout: result.stdout, stderr: result.stderr };
}

// The preload observes real process boundaries, including CLI codes hidden by MCP's text wrapper.
const observer = `import fs from 'node:fs';
const [, file, command, mode] = process.argv;
const log = (event) => fs.appendFileSync(process.env.P0_LOG, event + '\\n');
if (file === process.env.CODEX_BIN && command === 'exec') {
  log(mode === 'resume' ? 'resume' : 'exec');
}
if (file === process.env.P0_CLI && command === '_worker') {
  process.on('exit', () => log('settled:' + mode));
}
if (file === process.env.P0_CLI && !command.startsWith('_') && command !== 'wait') {
  process.on('exit', (code) => log('exit:' + code));
}
`;

function isolate(root) {
  for (const key of Object.keys(process.env)) {
    if (!systemKeys.some((name) => name.toLowerCase() === key.toLowerCase())) {
      delete process.env[key];
    }
  }
  const cwd = path.join(root, 'workspace');
  const home = path.join(root, 'home');
  const preload = path.join(root, 'observe.mjs');
  fs.mkdirSync(cwd);
  fs.mkdirSync(home);
  fs.writeFileSync(preload, observer);
  process.chdir(cwd);
  Object.assign(process.env, {
    HOME: root,
    USERPROFILE: root,
    TMPDIR: root,
    TMP: root,
    TEMP: root,
    BRAID_HOME: home,
    BRAID_CONFIG_DIR: home,
    BRAID_NO_UPDATE_CHECK: '1',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
    P0_LOG: path.join(root, 'observer.log'),
    P0_CLI: BRAID_BIN,
    NODE_OPTIONS: `--import=${pathToFileURL(preload).href}`,
  });
  for (const [target, file] of Object.entries(FAKE_FILES)) {
    assert.ok(fs.existsSync(file), target);
    process.env[`${target.toUpperCase()}_BIN`] = file;
  }
  fs.writeFileSync(process.env.P0_LOG, '');
  return { cwd, home };
}

function tree(root) {
  const entries = new Map();
  function visit(dir) {
    for (const name of fs.readdirSync(dir)) {
      const file = path.join(dir, name);
      if (file === process.env.P0_LOG) continue;
      const stat = fs.lstatSync(file, { bigint: true });
      const key = path.relative(root, file).split(path.sep).join('/');
      if (stat.isDirectory()) {
        entries.set(`${key}/`, 'dir');
        visit(file);
      } else {
        entries.set(key, `${stat.mtimeNs}:${fs.readFileSync(file, 'base64')}`);
      }
    }
  }
  visit(root);
  return entries;
}

function changes(before, after) {
  const result = [];
  for (const key of unique([...before.keys(), ...after.keys()])) {
    if (!before.has(key)) result.push(`+${key}`);
    else if (!after.has(key)) result.push(`-${key}`);
    else if (before.get(key) !== after.get(key)) result.push(`~${key}`);
  }
  return result.sort();
}

function normalize(records, root, trajectory) {
  const aliases = new Map();
  const counts = {};
  function alias(value, kind) {
    if (!aliases.has(value)) {
      counts[kind] = (counts[kind] || 0) + 1;
      aliases.set(value, `<${kind}_${counts[kind]}>`);
    }
    return aliases.get(value);
  }
  const ids = {
    revision: 'REV',
    approval_revision: 'APPROVAL',
    execution_id: 'EXEC',
    executionId: 'EXEC',
    etag: 'ETAG',
  };
  const times =
    /"(?:(?:worker_|execution_)?started_at|cancel_requested_at|finished_at|born)":\s*"([^"]+)"/gu;
  const text = JSON.stringify(records, (key, value) => {
    if (typeof value !== 'string' || !value) return value;
    if (Object.hasOwn(ids, key)) return alias(value, ids[key]);
    if (key === 'updated_at' || key === 'checked_at') return alias(value, 'TIME');
    const safe = value
      .replaceAll(JSON.stringify(root).slice(1, -1), '<TMP_ROOT>')
      .replaceAll(root, '<TMP_ROOT>')
      .replaceAll(root.toLowerCase(), '<TMP_ROOT>')
      .replaceAll(root.replaceAll('\\', '/'), '<TMP_ROOT>')
      .replace(/codex-\d{12}-[0-9a-f]{6}/gu, (id) => alias(id, 'JOB'))
      .replace(/(?<=\(pid )\d+(?=\))/gu, (id) => alias(id, 'PID'))
      .replace(/("(?:pid|target_pid|parent|group)":\s*)(\d+)/gu, (_, prefix, pid) => {
        return `${prefix}"${alias(pid, 'PID')}"`;
      })
      .replace(/("linux_start":\s*")([^"]+)(")/gu, (_, prefix, val, suffix) => {
        return `${prefix}${alias(val, 'START')}${suffix}`;
      })
      .replace(times, (match, time) => match.replace(time, alias(time, 'TIME')))
      .replaceAll(path.basename(trajectory), '<TRAJ_1>');
    return safe;
  });
  const leaked = text.toLowerCase().includes(path.basename(root).toLowerCase());
  assert.ok(!leaked, 'temporary root leaked');
  return JSON.parse(text);
}

async function lifecycle({ capture, cli, fallback, cwd, state, events }) {
  const { loadState } = await import('../../src/job-store.mjs');
  const jobs = () => loadState(cwd).jobs;
  const wait = (id) => {
    const input = ['wait', id, '--timeout', '30s'];
    return { input, ...cli(input) };
  };
  async function awaitExit(id) {
    const deadline = Date.now() + 10000;
    while (!events().includes(`settled:${id}`) && Date.now() < deadline) await delay(25);
    assert.ok(events().includes(`settled:${id}`), `worker not settled: ${id}`);
  }
  async function settle(id) {
    const result = wait(id);
    await awaitExit(id);
    const job = jobs().find((item) => item.id === id);
    const { status, conversation_id, continued_from, restarted_from } = job;
    return { wait: result, job: { id, status, conversation_id, continued_from, restarted_from } };
  }

  fs.writeFileSync(state, JSON.stringify({ jobs: [], sessions: {} }));
  try {
    const args = ['send', '--to', 'codex', '--readonly', '--raw', '--prompt', 'first', '--json'];
    const canceled = await capture('cancel', 'cli', args, async () => {
      const ready = path.join(cwd, 'ready');
      const send = node([BRAID_BIN, ...args], {
        env: {
          ...process.env,
          FAKE_CODEX_READY_FILE: ready,
          FAKE_CODEX_RELEASE_FILE: path.join(cwd, 'hold'),
        },
      });
      assert.equal(send.exitCode, 0, send.stderr);
      const id = JSON.parse(send.stdout).job_id;
      const deadline = Date.now() + 15000;
      while (!fs.existsSync(ready) && Date.now() < deadline) await delay(25);
      assert.ok(fs.existsSync(ready), 'fake codex did not start');
      const cancel = ['cancel', id];
      const result = cli(cancel);
      await awaitExit(id);
      const status = ['status', id];
      return { send, cancel, ...result, status: { input: status, ...cli(status) } };
    });
    const restart = ['restart', JSON.parse(canceled.send.stdout).job_id, '--json'];
    const restarted = await capture('restart', 'cli', restart, async () => {
      const res = cli(restart);
      assert.equal(res.exitCode, 0, res.stderr);
      return { ...res, ...(await settle(JSON.parse(res.stdout).job_id)) };
    });
    const followup = {
      name: 'braid_continue',
      args: { cwd, id: restarted.job.id, prompt: 'next' },
    };
    await capture('followup', 'fallback', followup, async () => {
      const { output } = await fallback(followup);
      assert.equal(output.isError, false, output.content[0].text);
      return { output, ...(await settle(JSON.parse(output.content[0].text).job_id)) };
    });
  } finally {
    // Also cover failures between the launch and decoding its ID.
    for (const job of jobs()) {
      if (job.status === 'running') {
        cli(['cancel', job.id]);
        assert.notEqual(wait(job.id).exitCode, 2, 'worker did not settle');
      }
      await awaitExit(job.id);
    }
  }
}

async function maintenance(capture, cwd, state) {
  const { discoverTargetModels } = await import('../../src/model-catalog.mjs');
  const { reconcileDeletedHostSessions } = await import('../../src/host-session-sync.mjs');
  const { loadState, updateState } = await import('../../src/job-store.mjs');
  const now = Date.parse('2026-01-01T00:00:00Z');
  const probe = { status: 0, stdout: 'fixture-high\tFixture (High)\n' };
  for (const refresh of [true, false]) {
    const input = { target: 'agy', now, refresh, probe };
    await capture('maintenance', refresh ? 'models' : 'cached', input, () => ({
      output: discoverTargetModels(input.target, {
        now,
        refresh,
        deps: { resolveBinary: () => FAKE_FILES.agy, run: () => probe },
      }),
    }));
  }
  const gone = {
    id: 'gone',
    target: 'codex',
    status: 'done',
    caller_host: 'dsh',
    caller_session_id: 'deleted-session',
  };
  fs.writeFileSync(state, JSON.stringify({ jobs: [gone], sessions: {}, workspace_root: cwd }));
  const sync = { host: 'dsh', workspace: cwd, nowMs: now, deleted: gone.caller_session_id };
  await capture('maintenance', 'sync', sync, async () => ({
    output: await reconcileDeletedHostSessions({
      ...sync,
      probeDeleted: (id) => id === sync.deleted,
    }),
  }));
  const expired = { id: 'expired', status: 'done', finished_at: '2001-01-01T00:00:00Z' };
  fs.writeFileSync(state, JSON.stringify({ jobs: [expired] }));
  const keep = { id: 'keep', status: 'done' };
  await capture('maintenance', 'retention', { expired, keep }, () => {
    updateState((draft) => draft.jobs.push(keep), cwd);
    return { output: loadState(cwd).jobs.map((job) => job.id) };
  });
}

async function record(root) {
  const { cwd, home } = isolate(root);
  const { workspaceTrajectoryDir } = await import('../../src/config.mjs');
  const { executeControlAction } = await import('../../src/control-actions.mjs');
  const trajectory = workspaceTrajectoryDir(cwd);
  const state = path.join(trajectory, 'state.json');
  const cli = (args) => node([BRAID_BIN, ...args]);
  const events = () => fs.readFileSync(process.env.P0_LOG, 'utf8').split('\n').filter(Boolean);
  const records = {};

  async function capture(scenario, surface, input, run) {
    const before = tree(root);
    const offset = events().length;
    const response = await run(input);
    const observed = events().slice(offset);
    const launches = observed.filter((event) => event === 'exec' || event === 'resume');
    const codes = observed.filter((event) => event.startsWith('exit:'));
    if (surface === 'fallback') {
      assert.equal(codes.length, 1, `expected one CLI fallback: ${scenario}`);
      response.exitCode = Number(codes[0].slice(5));
    }
    if (surface === 'fast') assert.deepEqual(codes, []);
    const entry = {
      input,
      ...response,
      changes: changes(before, tree(root)),
      dispatches: launches.length,
      launches,
    };
    if (!records[scenario]) records[scenario] = {};
    records[scenario][surface] = entry;
    return entry;
  }

  const control = async (input) => {
    try {
      return await executeControlAction({ workspace: cwd, ...input });
    } catch (error) {
      return { error: error.message, type: error.name };
    }
  };
  const fallback = async ({ name, args }) => ({
    output: await callTool(BRAID_BIN, name, args, {
      // A different spelling of the same isolated directory deliberately bypasses the fast path.
      env: { BRAID_CONFIG_DIR: home + path.sep },
    }),
  });
  async function query(scenario, id) {
    const input = { name: 'braid_status', args: { cwd, ...(id && { id }) } };
    await capture(scenario, 'cli', id ? ['status', id] : ['status'], cli);
    await capture(scenario, 'fast', input, async ({ name, args }) => {
      const raw = await runInProcess(BRAID_BIN, name, args, cwd);
      if (!raw) return { fallthrough: true };
      return { ...raw, output: await callTool(BRAID_BIN, name, args) };
    });
    await capture(scenario, 'fallback', input, fallback);
    const list = await capture(scenario, 'list', { action: 'list' }, control);
    if (id) {
      const item = list.body?.jobs.find((job) => job.id === id);
      const payload = { id, trajectoryId: item?.trajectory_id, executionId: item?.execution_id };
      await capture(scenario, 'detail', { action: 'detail', payload }, control);
    }
  }

  await query('empty');
  await query('missing', 'absent');
  assert.ok(!fs.existsSync(path.join(home, 'trajectories')));
  fs.mkdirSync(path.join(trajectory, 'jobs'), { recursive: true });
  fs.writeFileSync(state, '{"jobs":');
  await query('invalid');
  fs.writeFileSync(state, '[]');
  await query('corrupt');
  const old = { id: 'old', target: 'codex', status: 'done', cwd };
  fs.writeFileSync(state, JSON.stringify({ jobs: [old] }));
  await query('legacy', old.id);

  const flow = {
    id: 'flow-review',
    target: 'flow',
    cwd,
    status: 'attention',
    reason: 'waiting_approval',
    workflow: {
      phase: 'waiting_approval',
      waiting_stage: 'ship',
      stages: [{ key: 'ship', title: 'Ship', phase: 'waiting_approval', requires_approval: true }],
      tasks: {},
    },
  };
  fs.writeFileSync(state, JSON.stringify({ jobs: [flow], workspace_root: cwd }));
  await query('approval', flow.id);
  const { payload } = records.approval.detail.input;
  const stale = { ...payload, stageKey: 'ship', recoveryRevision: 'stale' };
  await capture('approval', 'stale', { action: 'flow:approve', payload: stale }, control);
  await maintenance(capture, cwd, state);
  await lifecycle({ capture, cli, fallback, cwd, state, events });
  return normalize(records, root, trajectory);
}

export function recordContracts() {
  const env = Object.fromEntries(systemKeys.map((key) => [key, process.env[key]]));
  const result = node([script, '--snapshot'], { env });
  assert.equal(result.exitCode, 0, result.stderr);
  return JSON.parse(result.stdout);
}

export function verifyContracts() {
  const records = recordContracts();
  assert.deepEqual(recordContracts(), records);
  return { records, runs: 2, differences: 0 };
}

if (process.argv[1] === script) {
  if (process.argv[2] === '--snapshot') {
    const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'braid-p0-')));
    const original = process.cwd();
    try {
      process.stdout.write(JSON.stringify(await record(root)));
    } finally {
      process.chdir(original);
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  } else {
    const inventory = scanInventory();
    const report = process.argv.includes('--verify')
      ? verifyContracts()
      : { records: recordContracts(), runs: 1 };
    if (process.argv.includes('--json')) {
      console.log(JSON.stringify({ baseline: 'f3d6f1e', inventory, ...report }, null, 2));
    } else {
      for (const [key, names] of Object.entries(inventory)) console.log(`${key}: ${names.length}`);
      console.log(`${report.runs} run(s), ${Object.keys(report.records).length} scenarios`);
      if (report.runs === 2) console.log('0 unexplained differences');
    }
  }
}
