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

const tables = {
  CoreAction: registered('actions', 'ACTIONS'),
  ReadonlyQuery: registered('lib', 'QUERIES'),
  StateOp: registered('state_ops', 'OPS'),
  FlowOp: registered('flow_ops', 'OPS'),
  RuntimeOp: registered('runtime_ops', 'RUNTIME_OPS'),
  DispatchOp: registered('dispatch_ops', 'DISPATCH_OPS'),
};
function verifyBridge(file, operations) {
  const text = read(`src/${file}.mjs`);
  const calls = text.matchAll(
    /\b(?:invokeNative(CoreAction|ReadonlyQuery|StateOp|FlowOp|RuntimeOp|DispatchOp)|(nativeFlow)|(queryInspectedJob))\(\s*'([^']+)'/gu
  );
  const found = new Set();
  for (const [, method, flowHelper, queryHelper, op] of calls) {
    const channel = flowHelper ? 'FlowOp' : queryHelper ? 'ReadonlyQuery' : method;
    assert.ok(tables[channel].includes(op), `${file}: ${op} not in ${channel}`);
    found.add(op);
    bridges.add(op);
  }
  same(file, [...found], operations.split(' '));
}

verifyBridge(
  'job-store',
  'state_read query.result retention_prune atomic_write artifact_cleanup job_publish_result'
);
assert.match(read('src/commands/lifecycle.mjs'), /\bhasCurrentResult\(job\)/u);
assert.match(read('src/mcp/in-process.mjs'), /\bhasCurrentResult\(job\)/u);
verifyBridge('control-actions', 'recovery_selection dispatch_plan callback_retry_policy');
verifyBridge('installer-hosts', 'install_plan registration_receipt uninstall_scope');
verifyBridge('installer-codex-cache', 'codex_cache_policy');
verifyBridge('contract-check', 'cli_contract');
verifyBridge('dsh-config-drift', 'dsh_drift');
verifyBridge('update-check', 'compare_version update_policy update_mode');
verifyBridge('job-diagnostics', 'query.observe query.status');
verifyBridge('board-cache', 'policy.effective query.detail');
verifyBridge('sidebar-state', 'query.board');
verifyBridge('sidebar-detail', 'query.trajectories query.detail query.context recovery.preview');
verifyBridge('usage-ledger', 'query.usage');
verifyBridge('job-diff', 'query.diff');
verifyBridge('export-markdown', 'query.export');
verifyBridge('handoff', 'query.handoff');
verifyBridge('routing', 'policy.route');
verifyBridge('routing-state', 'routing_cooldown routing_reserve routing_release routing_reset');
verifyBridge('config', 'config_load');
verifyBridge('config-patch', 'config_patch');
verifyBridge('model-catalog', 'probe_cache_write');
verifyBridge('state-lock', 'session_note_set atomic_write lock_acquire lock_release');
verifyBridge('job-manage', 'job_archive');
verifyBridge('trajectory-manage', 'trajectory_delete_plan trajectory_delete');
verifyBridge('doctor-hygiene', 'doctor_fix_plan');
verifyBridge('host-session-sync', 'host_sync_reconcile');
verifyBridge('worktree', 'worktree_create worktree_preflight worktree_plan_cleanup');
verifyBridge('batch-wait', 'wait_ids_and_exit');
verifyBridge('watch-wait', 'batch_wait wait_job');
verifyBridge('commands/cancel-tree', 'cancel_tree');
verifyBridge('commands/lifecycle', 'budget_resolve');
verifyBridge('worker-delivery-watch', 'worker_delivery_recover');
verifyBridge('job-worker', 'worker_finalize_plan worker_record_target budget_resolve');
verifyBridge('stream-worker', 'worker_stream_finalize');
verifyBridge('dispatch-service', 'dispatch_auto_plan dispatch_plan');
verifyBridge('commands/dispatch', 'ask_timeout_and_run');
verifyBridge('steer', 'steer_execution_id steer_execute steer_preview');
verifyBridge('steer-runtime', 'steer_execute');
verifyBridge('commands/steer', 'steer_execute');
verifyBridge('job-callbacks', 'callback_dispatch');
verifyBridge('dsh-report-reinject', 'dsh_report_queue dsh_report_reinject');
verifyBridge('flow/approval-evidence', 'approval_evidence');
verifyBridge(
  'flow/checkpoint',
  'normalize_staged checkpoint_read checkpoint_save checkpoint_control'
);
verifyBridge('flow/loader', 'discover list');
verifyBridge('flow/primitives', 'functional_step');
verifyBridge('flow/runtime', 'functional_step');
verifyBridge('flow/schema', 'validate_schema');
verifyBridge('flow/staged', 'normalize_staged staged_retry_decision staged_step');
verifyBridge('flow/status', 'status_snapshot');
verifyBridge('flow/templates', 'init_plan');
verifyBridge('flow/trace', 'trace_snapshot');
verifyBridge('flow/validate', 'validate_flow');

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
claim('rust', 'cli', 'doctor', 'cli_contract dsh_drift update_policy doctor_fix_plan');
claim('rust', 'cli', 'update', 'update_policy update_mode compare_version');
claim('rust', 'cli', '_update_check', 'update_policy');
claim('adapter', 'cli', 'ui', 'launch sidecar and browser');
claim('adapter', 'extra', 'help|--help|-h|--version|-v', 'help and version formatting');
claim('rust', 'cli', 'flow|_flow_worker', 'discover staged_step checkpoint_save');
claim('rust', 'cli', 'send|continue|restart|handoff|fork', 'dispatch_plan');
claim('rust', 'cli', 'ask', 'ask_timeout_and_run');
claim('rust', 'cli', 'steer', 'steer_preview steer_execute');
claim('rust', 'cli', '_worker', 'worker_record_target worker_finalize_plan worker_stream_finalize');
claim('rust', 'cli', 'wait', 'wait_job batch_wait wait_ids_and_exit budget_resolve');
claim('rust', 'cli', 'observe', 'query.observe');
claim('rust', 'cli', 'status', 'query.status');
claim('rust', 'cli', 'cancel', 'cancel_tree');
claim('rust', 'cli', 'callback', 'callback_dispatch');
claim('rust', 'cli', 'worktree', 'worktree_create worktree_preflight worktree_plan_cleanup');
claim('rust', 'cli', 'route', 'policy.route');
claim('rust', 'cli', 'models', 'probe_cache_write config_load');
claim('rust', 'cli', 'config', 'config_load config_patch');
claim('rust', 'cli', 'usage', 'query.usage');
claim('rust', 'cli', 'prune', 'retention_prune artifact_cleanup');
claim('rust', 'extra', 'callback retry', 'callback_dispatch');
claim('rust', 'extra', 'config set|config --init', 'config_patch config_load');
claim('rust', 'extra', 'route cooldown', 'routing_cooldown');
claim('rust', 'extra', 'route reset', 'routing_reset');
claim('rust', 'extra', 'route --execute', 'dispatch_auto_plan routing_reserve routing_release');
claim('rust', 'extra', 'flow run|flow start', 'discover staged_step functional_step');
claim('rust', 'extra', 'flow init', 'init_plan');
claim('rust', 'extra', 'flow list', 'list');
claim('rust', 'extra', 'flow validate', 'validate_flow validate_schema');
claim('rust', 'extra', 'flow trace', 'trace_snapshot');
claim('rust', 'extra', 'flow status', 'status_snapshot');
claim('rust', 'extra', 'flow spawn', 'normalize_staged checkpoint_save');
claim(
  'rust',
  'extra',
  'flow repair|flow approve|flow resume|flow cancel|flow rerun',
  'checkpoint_control approval_evidence'
);
const worktree = 'list cleanup remove rm preflight summary'.split(' ').map((x) => `worktree ${x}`);
claim('rust', 'extra', worktree, 'worktree_preflight worktree_plan_cleanup');
claim('rust', 'flow', 'agent|synthesize|orchestrate|refine', 'functional_step');

claim('rust', 'control', 'send', 'dispatch_plan');
claim('rust', 'control', 'continue|restart|handoff|fork', 'recovery_selection dispatch_plan');
claim('rust', 'control', 'callback:retry', 'recovery_selection callback_retry_policy');
claim('rust', 'control', 'cancel|delete|flow:approve|flow:cancel|flow:rerun', 'recovery_selection');
claim('rust', 'control', 'settings:get|update:check', 'update_policy update_mode');
claim('rust', 'control', 'update:apply', 'update_mode');
claim('rust', 'control', 'doctor', 'dsh_drift doctor_fix_plan');
claim('adapter', 'control', 'open-config', 'open file in system editor');
claim('rust', 'control', 'list|trajectory:jobs', 'query.board query.trajectories');
claim('rust', 'control', 'detail', 'query.detail query.context recovery.preview');
claim('rust', 'control', 'usage', 'query.usage');
claim('rust', 'control', 'trajectories:list', 'query.trajectories');
claim('rust', 'control', 'diff', 'query.diff');
claim('rust', 'control', 'export-markdown', 'query.export');
claim('rust', 'control', 'handoff-summary', 'query.handoff');
claim('rust', 'control', 'steer:preview', 'steer_preview');
claim('rust', 'control', 'steer:receipt|steer', 'steer_execute steer_execution_id');
claim('rust', 'control', 'session:note', 'session_note_set');
claim('rust', 'control', 'archive', 'job_archive');
claim('rust', 'control', 'trajectory:delete', 'trajectory_delete_plan trajectory_delete');
claim(
  'rust',
  'control',
  'worktree:list|worktree:cleanup|worktree:preflight',
  'worktree_preflight worktree_plan_cleanup'
);
claim('rust', 'control', 'models', 'probe_cache_write config_load');
claim('rust', 'control', 'config|settings:patch', 'config_load config_patch');
claim('rust', 'control', 'routing:status|routing:preview', 'policy.route config_load');
claim('rust', 'control', 'routing:reset', 'routing_reset');

claim('rust', 'fast', 'braid_result', 'query.result');
claim('rust', 'fast', 'braid_status', 'query.status');
claim('rust', 'fast', 'braid_observe', 'query.observe');
claim('rust', 'fast', 'braid_flow', 'status_snapshot checkpoint_read');
claim('rust', 'fast', 'braid_models', 'probe_cache_write config_load');
claim('rust', 'fast', 'braid_route', 'policy.route');
claim('rust', 'fast', 'braid_worktree', 'worktree_preflight');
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
claim('rust', 'background', 'watchWorkerDelivery|recoverWorkerExit', 'worker_delivery_recover');
claim('rust', 'background', 'dispatchJobCallbacks', 'callback_dispatch');
claim('rust', 'background', 'queueDshReportReinject', 'dsh_report_queue');
claim(
  'rust',
  'background',
  'watchDshReportReinject|reinjectFinishedReports',
  'dsh_report_reinject'
);
claim(
  'rust',
  'background',
  'syncDeletedSessions|scheduleCodexDeletedReconcile|scheduleDeletedAgySync',
  'host_sync_reconcile'
);
claim('rust', 'implicit', 'writeProbeCache', 'probe_cache_write');
claim('rust', 'implicit', 'reconcileDeletedHostSessions', 'host_sync_reconcile');
claim('rust', 'implicit', 'pruneOldJobs', 'retention_prune');

const actual = Object.entries(inventory).flatMap(([group, keys]) =>
  keys.map((k) => `${group}/${k}`)
);
same('P0-01 ownership', actual, [...owners.keys()]);
assert.equal(totals.transition, 0, 'JS transition must be 0 after full Rust cutover');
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
