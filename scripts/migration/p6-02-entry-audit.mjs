// Read-only, source-level ownership audit. A reachable bridge is not proof of native execution.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as cli from '../../src/cli.mjs';
import * as flow from '../../src/flow/index.mjs';
import { syncDshClient } from '../../src/ui/sync-dsh-client.mjs';
import { ROOT_DIR } from '../../tests/helpers/paths.mjs';
import { checkMapping, scanInventory } from './p0-contracts.mjs';

const read = (file) => fs.readFileSync(path.join(ROOT_DIR, file), 'utf8');
const matches = (text, re) => Array.from(text.matchAll(re), (m) => m[1]);
const inventory = scanInventory();
checkMapping(inventory); // P0-01 six-column contract, both directions, no replay or writes.

function same(label, actual, expected) {
  const extra = actual.filter((key) => !expected.includes(key));
  const missing = expected.filter((key) => !actual.includes(key));
  assert.ok(
    !extra.length && !missing.length,
    `${label}: unassigned=${extra.join(', ')} missing=${missing.join(', ')}`
  );
  assert.equal(actual.length, new Set(actual).size, `${label}: duplicate`);
}

function checkSdk() {
  const pkg = JSON.parse(read('package.json'));
  assert.equal(pkg.bin.braid, './bin/braid.mjs');
  same('CLI bin', Object.keys(pkg.bin), ['braid']);
  assert.equal(pkg.exports['.'], './src/cli.mjs');
  assert.equal(pkg.exports['./flow'], './src/flow/index.mjs');
  same('package exports', Object.keys(pkg.exports), ['.', './flow', './*']);
  same('CLI exports', Object.keys(cli), [
    'JOB_EXIT_CODES',
    'durationToMs',
    'main',
    'parseCliArgs',
    'repoRoot',
    'workspaceStateDir',
  ]);
  same('Flow exports', Object.keys(flow), inventory.flow);
  const loader = read('src/flow/loader.mjs');
  const specifiers = loader.match(/const flowSpecifiers = new Set\(\[([^\]]+)\]/u);
  same('Flow specifiers', matches(specifiers[1], /'([^']+)'/gu), [
    'braid/flow',
    `${pkg.name}/flow`,
  ]);
  console.log(`SDK: CLI=${Object.keys(cli).length} Flow=${inventory.flow.length} specifiers=2`);
}

function checkUi() {
  const dir = 'src/ui/parts';
  const files = fs.readdirSync(path.join(ROOT_DIR, dir)).filter((name) => name.endsWith('.js'));
  const manifest = read('src/ui/sync-dsh-client.mjs').split('const JS_PARTS = [')[1].split('];')[0];
  same('UI parts', files, matches(manifest, /'([^']+)'/gu));
  const contract = read(`${dir}/ui-bridge-contract.js`)
    .split('const adapter = {')[1]
    .split('\n  };')[0];
  const methods = matches(contract, /^ {4}(?:async )?(\w+)[:(]/gmu);
  assert.equal(methods.length, inventory.control.length + 1, 'one method per action plus host');
  const host = [
    'getInitialState',
    'steerScope',
    'subscribe',
    'subscribeEvents',
    'prefillInput',
    'openSettings',
    'openWorkspacePicker',
    'openDispatch',
    'openDispatchModal',
    'onOpenDispatch',
  ];
  const sources = {
    parts: files.map((name) => read(`${dir}/${name}`)).join('\n'),
    board: read('src/ui/braid-board.js'),
    dsh: read('dsh/client.js'),
  };
  for (const [source, text] of Object.entries(sources)) {
    const calls = matches(text, /\b(?:rd|wr|gr|gw)\(\s*([^,)]+)/gu);
    same(
      source,
      calls.map((arg) => /^'([^']+)'$/u.exec(arg)?.[1] ?? arg),
      inventory.control
    );
    for (const name of matches(text, /\badapter\??\.(\w+)/gu)) {
      assert.ok(
        methods.includes(name) || host.includes(name),
        `${source}: unassigned adapter.${name}`
      );
    }
    for (const key of matches(text, /\badapter(?:\?\.)?\[([^\]]+)\]/gu)) {
      assert.ok(['name', 'method', 'methodName'].includes(key), `${source}: unknown adapter key`);
    }
    for (const op of matches(text, /\b(?:invoke|inv|wrInv)\(\s*'([^']+)'/gu)) {
      assert.ok(inventory.control.includes(op), `${source}: unassigned invoke ${op}`);
    }
  }
  const view = read('src/mcp/codex-view.mjs');
  for (const action of matches(view, /\b(?:invoke|run)\(\s*'([^']+)'/gu)) {
    assert.ok(inventory.codex.includes(action), `Codex view: unassigned ${action}`);
  }
  const hosts = read('dsh/client-bridge.js') + read('src/sidecar/sidecar-bridge.js');
  for (const action of matches(hosts, /\baction\s*(?:===|!==|:)\s*'([^']+)'/gu)) {
    assert.ok(inventory.control.includes(action), `Host bridge: unassigned ${action}`);
  }
  assert.equal(syncDshClient({ write: false }).changed, false, 'UI bundle drift');
  console.log(`UI: parts=${files.length} board+dsh=2 control=${inventory.control.length} drift=0`);
}

// P0 checks named background call sites. Also catch new timer/worker modules and lazy entry paths.
function checkTriggers() {
  const timers = [
    'codex-board',
    'commands/admin',
    'commands/cancel-tree',
    'commands/dispatch',
    'commands/flow',
    'commands/lifecycle',
    'dsh-report-reinject',
    'flow/runtime',
    'job-callbacks',
    'mcp/codex-view',
    'process-probe',
    'process-tree',
    'repo-family',
    'sidecar/routes',
    'sidecar/sse',
    'sidecar/sse-watch',
    'steer-runtime',
    'stream-worker',
    'targets',
    'update-check',
    'watch-wait',
    'win-job',
    'worker-shared',
  ];
  const dynamic = [];
  const timed = [];
  let imports = 0;
  for (const root of ['bin', 'src', 'dsh']) {
    for (const name of fs.readdirSync(path.join(ROOT_DIR, root), { recursive: true })) {
      if (!name.endsWith('.mjs')) continue;
      const file = `${root}/${name.replaceAll('\\', '/')}`;
      const text = read(file);
      if (/\b(?:setTimeout|setInterval|fork|new Worker)\s*\(/u.test(text)) timed.push(file);
      const lazy = matches(text, /\bimport\(\s*('[^']+'|pathToFileURL\(.+?\)\.href)\s*\)/gu);
      assert.equal(lazy.length, text.match(/\bimport\(/gu)?.length ?? 0, `unknown import: ${file}`);
      for (const arg of lazy) {
        imports++;
        const target = /^'([^']+)'$/u.exec(arg)?.[1];
        if (!target) dynamic.push(`${file}:${arg}`);
        else if (target !== 'node:module') {
          assert.ok(
            fs.existsSync(path.join(ROOT_DIR, path.dirname(file), target)),
            `${file}: ${target}`
          );
        }
      }
    }
  }
  same(
    'timer/worker modules',
    timed,
    timers.map((name) => `src/${name}.mjs`)
  );
  same('computed imports', dynamic, [
    'src/flow/loader.mjs:pathToFileURL(flowFile).href',
    'src/mcp/codex-app.mjs:pathToFileURL(modulePath).href',
    'src/mcp/in-process.mjs:pathToFileURL(path.join(srcDir, relPath)).href',
    'src/mcp/in-process.mjs:pathToFileURL(runtime.adapter).href',
  ]);
  console.log(
    `Triggers: timer/worker modules=${timed.length} imports=${imports} computed=${dynamic.length}`
  );
}

// Only count literal production calls backed by a braid-node table entry. Never use P0's plan
// column as evidence. The same decision may be reached via several protocol projections.
const bridges = new Set();
function registered(file, name) {
  const text = read(`rust/crates/braid-node/src/${file}.rs`);
  const table = text.split(`const ${name}:`)[1].split('];')[0];
  return matches(table, /^\s*\("([^"]+)",/gmu);
}

const actions = registered('actions', 'ACTIONS');
const queries = registered('lib', 'QUERIES');
function verifyBridge(file, operations) {
  const text = read(`src/${file}.mjs`);
  const calls = text.matchAll(/\binvokeNative(CoreAction|ReadonlyQuery)\(\s*'([^']+)'/gu);
  const found = [];
  for (const [, method, op] of calls) {
    assert.ok((method === 'CoreAction' ? actions : queries).includes(op), `${file}: ${op}`);
    found.push(op);
    bridges.add(op);
  }
  same(file, found, operations.split(' '));
}

verifyBridge('job-store', 'query.result');
assert.match(read('src/commands/lifecycle.mjs'), /\bhasCurrentResult\(job\)/u);
assert.match(read('src/mcp/in-process.mjs'), /\bhasCurrentResult\(job\)/u);
verifyBridge('control-actions', 'dispatch_plan recovery_selection callback_retry_policy');
verifyBridge('installer-hosts', 'install_plan registration_receipt uninstall_scope');
verifyBridge('installer-codex-cache', 'codex_cache_policy');
verifyBridge('contract-check', 'cli_contract');
verifyBridge('dsh-config-drift', 'dsh_drift');
verifyBridge('update-check', 'compare_version update_policy update_mode');

// Count surface keys, not distinct operations. JS side effects may still run after a Rust plan.
const owners = new Map();
const totals = { rust: 0, adapter: 0, transition: 0 };
const details = [];
function claim(kind, surface, keys, reason) {
  if (kind === 'rust') for (const op of reason.split(' ')) assert.ok(bridges.has(op), op);
  const names = typeof keys === 'string' ? keys.split('|') : keys;
  for (const name of names) {
    const key = `${surface}/${name}`;
    assert.ok(!owners.has(key), `duplicate owner: ${key}`);
    owners.set(key, kind);
  }
  totals[kind] += names.length;
  details.push(`${kind} ${surface} (${names.length}): ${names.join(', ')} -> ${reason}`);
}

claim('rust', 'cli', 'result', 'query.result');
claim('rust', 'cli', 'install', 'install_plan registration_receipt codex_cache_policy');
claim('rust', 'cli', 'uninstall', 'uninstall_scope');
claim('rust', 'cli', 'doctor', 'cli_contract dsh_drift update_policy');
claim('rust', 'cli', 'update', 'update_policy update_mode compare_version');
claim('rust', 'cli', '_update_check', 'update_policy');
claim('adapter', 'cli', 'ui', 'launch sidecar and browser');
claim('adapter', 'extra', 'help|--help|-h|--version|-v', 'help and version formatting');
claim('transition', 'cli', 'flow|_flow_worker', 'P6-01 Flow runner');
claim(
  'transition',
  'cli',
  'send|ask|continue|restart|handoff|fork|steer|_worker',
  'P5 dispatch/runtime'
);
claim('transition', 'cli', 'wait|observe|status|cancel|callback', 'lifecycle and delivery');
claim(
  'transition',
  'cli',
  'worktree|route|models|config|usage|prune',
  'workspace, policy and retention'
);
claim(
  'transition',
  'extra',
  'callback retry|config set|config --init',
  'delivery and config writes'
);
claim('transition', 'extra', 'route cooldown|route reset|route --execute', 'routing state');
const flowCommands =
  'run start init list validate trace status spawn repair approve resume cancel rerun';
claim(
  'transition',
  'extra',
  flowCommands.split(' ').map((x) => `flow ${x}`),
  'P6-01 Flow commands'
);
const worktree = 'list cleanup remove rm preflight summary'.split(' ').map((x) => `worktree ${x}`);
claim('transition', 'extra', worktree, 'worktree and Git operations');
claim('transition', 'flow', 'agent|synthesize|orchestrate|refine', 'P6-01 SDK primitives');

claim('rust', 'control', 'send', 'dispatch_plan');
claim('rust', 'control', 'continue|restart|handoff|fork', 'recovery_selection dispatch_plan');
claim('rust', 'control', 'callback:retry', 'recovery_selection callback_retry_policy');
claim('rust', 'control', 'cancel|delete|flow:approve|flow:cancel|flow:rerun', 'recovery_selection');
claim('rust', 'control', 'settings:get|update:check', 'update_policy update_mode');
claim('rust', 'control', 'update:apply', 'update_mode');
claim('rust', 'control', 'doctor', 'dsh_drift');
claim('adapter', 'control', 'open-config', 'open file in system editor');
claim(
  'transition',
  'control',
  'list|trajectory:jobs|detail|usage|trajectories:list',
  'board reads'
);
claim(
  'transition',
  'control',
  'diff|export-markdown|handoff-summary',
  'shared delivery and redaction'
);
claim('transition', 'control', 'steer:preview|steer:receipt|steer', 'steer runtime and receipts');
claim('transition', 'control', 'session:note|archive|trajectory:delete', 'state and retention');
claim('transition', 'control', 'worktree:list|worktree:cleanup|worktree:preflight', 'workspace');
claim('transition', 'control', 'models|config|settings:patch', 'discovery and config');
claim('transition', 'control', 'routing:status|routing:preview|routing:reset', 'routing state');

claim('rust', 'fast', 'braid_result', 'query.result');
claim('transition', 'fast', 'braid_status|braid_observe|braid_flow', 'shared job and Flow readers');
claim(
  'transition',
  'fast',
  'braid_models|braid_route|braid_worktree',
  'model, routing and Git readers'
);
const tools = 'send ask wait observe status result continue restart cancel handoff models route';
const mcp = `${tools} worktree flow`.split(' ').map((cmd) => `braid_${cmd}`);
claim('adapter', 'mcp', mcp, 'tool schema and CLI/fast transport; see cli and fast');
claim('adapter', 'apps', inventory.mcp, 'standard tool projection');
claim('adapter', 'apps', 'braid_global|braid_thread|braid_board', 'Apps resources and board RPC');
const mcpActions = [
  ...['status', 'approve', 'cancel', 'rerun'].map((a) => `braid_flow ${a}`),
  ...['list', 'preflight', 'cleanup'].map((a) => `braid_worktree ${a}`),
];
claim('adapter', 'actions', mcpActions, 'MCP enum to flow/worktree arguments');
const omitted = ['trajectory:jobs', 'trajectory:delete', 'usage', 'open-config'];
const codex = ['context', ...inventory.control.filter((a) => !omitted.includes(a))];
claim('adapter', 'codex', codex, 'thread scope and control action projection');
claim('adapter', 'dsh', 'skills|tools|commands|connection', 'host registration and lifecycle');
claim(
  'adapter',
  'dsh',
  'braid-ctl|POST /api/braid/ctl|GET /api/braid/events',
  'control RPC and SSE'
);
const assets = ['/', '/sidebar', '/board.css', '/board.js', '/sidecar-bridge.js'];
const files = assets.flatMap((url) => [`GET ${url}`, `HEAD ${url}`]);
claim('adapter', 'sidecar', files, 'static assets and HTTP metadata');
const reads = 'board job diff export-markdown trajectories doctor usage models settings';
const writes = 'cancel delete trajectory/delete archive continue restart handoff worktree/cleanup';
const gets = reads.split(' ').map((url) => `GET /api/${url}`);
const posts = `${writes} config settings open-config`.split(' ').map((url) => `POST /api/${url}`);
claim('adapter', 'sidecar', [...gets, ...posts, 'POST /api/ctl'], 'HTTP to control actions');
claim('adapter', 'sidecar', 'GET /api/events', 'SSE transport');
claim('rust', 'background', 'triggerUpdateCheckOnce', 'update_policy');
claim(
  'adapter',
  'background',
  'scheduleNextPoll|deliveryStamp|refreshBoard',
  'UI refresh/invalidation'
);
claim(
  'adapter',
  'background',
  'refreshAgySessionsInBackground|createPendingDirPoller',
  'SSE sources'
);
claim('transition', 'background', 'watchWorkerDelivery|recoverWorkerExit', 'worker exit recovery');
claim('transition', 'background', 'dispatchJobCallbacks|queueDshReportReinject', 'delivery queue');
claim('transition', 'background', 'watchDshReportReinject|reinjectFinishedReports', 'DSH delivery');
claim(
  'transition',
  'background',
  'syncDeletedSessions|scheduleCodexDeletedReconcile|scheduleDeletedAgySync',
  'session reconciliation'
);
claim(
  'transition',
  'implicit',
  'writeProbeCache|reconcileDeletedHostSessions|pruneOldJobs',
  'cache, session and retention writes'
);

const actual = Object.entries(inventory).flatMap(([group, keys]) =>
  keys.map((k) => `${group}/${k}`)
);
same('P0-01 ownership', actual, [...owners.keys()]);
checkSdk();
checkTriggers();
checkUi();
if (process.argv.includes('--details')) console.log(details.join('\n'));
for (const [surface, names] of Object.entries(inventory)) {
  const counts = Object.keys(totals).map((kind) => {
    const count = names.filter((name) => owners.get(`${surface}/${name}`) === kind).length;
    return `${kind}=${count}`;
  });
  console.log(`${surface} (${names.length}): ${counts.join(' ')}`);
}
console.log(
  `P0-01: ${Object.keys(inventory).length} surfaces, ${actual.length} entries, unassigned=0`
);
console.log(
  `Rust bridge=${totals.rust} adapter=${totals.adapter} JS transition=${totals.transition} ` +
    '(--details: operations and reasons; static ownership only)'
);
