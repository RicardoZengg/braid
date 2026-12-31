import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { ROOT_DIR } from '../helpers/paths.mjs';
import * as flow from '../../src/flow/index.mjs';
import { validateStagedWorkflowDefinition } from '../../src/flow/staged.mjs';
import { FlowError } from '../../src/flow/errors.mjs';
import {
  getNativeCoreStatus,
  invokeNativeFlowOp,
  resetNativeCoreForTest,
} from '../../src/native-core.mjs';

const nodePath =
  process.env.BRAID_RUST_NODE_PATH || path.join(ROOT_DIR, 'rust/target/release/braid_node.node');
const release = { skip: !fs.existsSync(nodePath) && process.env.BRAID_REQUIRE_RUST_NODE !== '1' };
const source = JSON.stringify({
  stages: [{ key: 'a', tasks: [{ key: 't', target: 'codex', prompt: 'test' }] }],
});
const invoke = (op, payload) => invokeNativeFlowOp(op, payload, { mode: 'rust', nodePath });
test.afterEach(resetNativeCoreForTest);

test('refine keeps callback-only sessions without a persisted job id usable', async () => {
  const session = {
    kind: 'agent',
    sessionId: 'session',
    target: 'codex',
    continue: async () => session,
  };
  let checks = 0;
  const result = await flow.refine(session, {
    evaluator: () => ({ pass: ++checks === 2 }),
    maxRounds: 1,
  });
  assert.equal(result.verdict, 'pass');
  assert.equal(result.rounds, 1);
});

test(
  'Flow handshake is independent of the read channel and preserves legacy canonical bytes',
  release,
  () => {
    const { initial } = invoke('normalize_staged', { source });
    assert.equal(initial.definition_hash, 'dbd1f222c6b243aa');
    const { backend, handshake } = getNativeCoreStatus();
    assert.equal(backend, 'rust');
    for (const name of [
      'discover',
      'list',
      'init_plan',
      'validate_schema',
      'normalize_staged',
      'functional_step',
      'orchestrate_spawn',
      'staged_step',
      'staged_retry_decision',
      'checkpoint_read',
      'checkpoint_save',
      'checkpoint_control',
      'approval_evidence',
      'status_snapshot',
      'trace_snapshot',
    ])
      assert.ok(handshake.operations.includes(name), name);
    assert.throws(() => invoke('query.status', {}), { category: 'capability_unavailable' });
    assert.throws(
      () =>
        invoke('init_plan', {
          root: ROOT_DIR,
          home: ROOT_DIR,
          name: '../escape',
          template: 'pr-review',
        }),
      { category: 'invalid_input' }
    );
  }
);

test(
  'flow entrypoints preserve public exports, nested key order and error evidence',
  release,
  () => {
    assert.deepEqual(Object.keys(flow), ['agent', 'orchestrate', 'refine', 'synthesize']);
    const raw = JSON.parse(source);
    raw.pools = { z: 1, a: 2 };
    raw.stages[0].tasks[0].schema = {
      type: 'object',
      properties: { z: { type: 'integer' }, a: { type: 'string' } },
    };
    const before = process.env.BRAID_CORE_BACKEND;
    try {
      process.env.BRAID_CORE_BACKEND = 'js';
      assert.throws(() => validateStagedWorkflowDefinition(raw), {
        category: 'capability_unavailable',
        effect: 'not_applied',
      });
    } finally {
      if (before === undefined) delete process.env.BRAID_CORE_BACKEND;
      else process.env.BRAID_CORE_BACKEND = before;
    }
    const actual = validateStagedWorkflowDefinition(raw);
    assert.equal(getNativeCoreStatus().backend, 'rust');
    assert.equal(actual.definitionHash, '7f1261f0ba2337ac');
    assert.deepEqual(Object.keys(actual.pools), ['z', 'a']);
    assert.deepEqual(Object.keys(actual.stages[0].tasks[0].schema.properties), ['z', 'a']);
    const normalized = invoke('normalize_staged', { source: JSON.stringify(raw) });
    assert.equal(normalized.initial.definition_hash, actual.definitionHash);
    assert.equal(normalized.canonical, JSON.stringify({ ...actual, definitionHash: undefined }));
    assert.throws(() => validateStagedWorkflowDefinition({ stages: [] }), FlowError);
  }
);

test('staged approval, status and trace describe the same paused stage', release, () => {
  const raw = JSON.parse(source);
  raw.stages[0].requiresApproval = true;
  const definition = JSON.stringify(raw);
  const { initial } = invoke('normalize_staged', { source: definition });
  const { next, toDispatch } = invoke('staged_step', {
    source: definition,
    snapshot: initial,
    obs: {},
    options: {},
    now: '2026-12-31T00:00:00Z',
  });
  assert.deepEqual(toDispatch, []);
  const job = { id: 'flow-pause', status: 'attention', workflow: next };
  const evidence = invoke('approval_evidence', {
    source: definition,
    job,
    jobs: [],
    outputs: {},
    live: {},
  });
  const status = invoke('status_snapshot', { source: definition, view: { job, evidence } });
  const graph = invoke('trace_snapshot', { source: definition, workflow: next });
  assert.equal(evidence.approvals[0].waiting_stage.key, 'a');
  assert.deepEqual(graph.waitingStages, ['a']);
  assert.deepEqual(status.waiting_stages, graph.waitingStages);
  assert.deepEqual(status.workflow_approval_evidence, evidence);
});
