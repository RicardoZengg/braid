import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { ROOT_DIR } from '../helpers/paths.mjs';

let summary;
test.before(() => {
  const script = 'scripts/migration/p6-03-e2e-and-package.mjs';
  const run = spawnSync(process.execPath, [script], {
    cwd: ROOT_DIR,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 180_000,
  });
  assert.equal(run.status, 0, run.error?.message || run.stderr);
  summary = JSON.parse(run.stdout);
});

test('P6-03: installed CLI and all MCP tools require Rust and fail closed', () => {
  const { pack, smoke } = summary;
  assert.ok(pack.files > 0 && pack.unpacked > pack.bytes && pack.bytes > 0);
  assert.equal(pack.native, 0);
  assert.deepEqual(smoke.rust, { backend: 'rust', tools: 14 });
  assert.deepEqual(Object.keys(smoke.missing), ['status', 'observe', 'send', 'result', 'prune']);
  for (const failure of [...Object.values(smoke.missing), smoke.auto, smoke.js]) {
    assert.deepEqual(failure, { category: 'capability_unavailable', effect: 'not_applied' });
  }
});

test('P6-03: isolated routing, late completion, stale verification, rerun and lost ACK', () => {
  const { scenarios } = summary;
  assert.equal(scenarios.length, 5);
  for (const row of scenarios) {
    assert.equal(row.actual_backend, 'rust');
    assert.ok(row.input && row.disk && row.output && row.actions);
  }
  const [quota, wait, nested, flow, receipt] = scenarios;
  assert.deepEqual(quota.disk.budget, [0, 1, 0, 1]);
  assert.equal(quota.actions.claims, 1);
  assert.equal(quota.actions.preview, 0);
  assert.equal(wait.output.exit, 2);
  assert.deepEqual(wait.actions.starts, ['exec', 'exec']);
  assert.equal(wait.actions.cancels, 1);
  assert.equal(nested.output.gate, 'verify_gate_blocked');
  assert.equal(nested.disk.branch_deleted, true);
  assert.equal(flow.actions.starts.length, 4);
  assert.equal(flow.actions.approvals, 1);
  assert.equal(flow.disk.generation, 3);
  assert.equal(receipt.disk.receipt, 'unknown');
  assert.equal(receipt.actions.injections, 1);
  assert.equal(receipt.actions.deletions, 0);
});

test('P6-03: standard JSON/NDJSON trajectories survive binding loss and repair', () => {
  const { compatibility } = summary;
  assert.equal(compatibility.actual_backend, 'rust');
  assert.equal(compatibility.protocol, 1);
  assert.ok(compatibility.events_bytes > 0 && compatibility.events > 0);
  assert.deepEqual(compatibility.starts, ['exec', 'resume']);
  assert.equal(compatibility.kept, 2);
  assert.equal(compatibility.cleaned, 1);
});

test('P6-03: no JS transition entries or fallback switches; release approval is separate', () => {
  const { host, retirement } = summary;
  assert.equal(retirement.inventory.control, 39);
  assert.equal(retirement.inventory.mcp, 14);
  assert.deepEqual(retirement.totals, { rust: 114, adapter: 125, transition: 0 });
  assert.equal(retirement.retired, true);
  assert.equal(retirement.forced_js_blocked, true);
  assert.equal(retirement.missing_binding_fail_closed, true);
  const here = `${host.os}/${host.arch}/node${host.node.slice(1).split('.')[0]}`;
  const targets = ['win32/x64', 'darwin/arm64', 'darwin/x64', 'linux/x64', 'linux/arm64'];
  const matrix = targets.flatMap((p) => [`${p}/node20`, `${p}/node22`]);
  assert.deepEqual(retirement.pending_elsewhere.sort(), matrix.filter((p) => p !== here).sort());
  assert.equal(retirement.approved, false);
});
