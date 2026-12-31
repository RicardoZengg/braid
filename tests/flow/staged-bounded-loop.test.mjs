import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  evaluateTaskRetryDecision,
  normalizeRetryErrorSignature,
  readTrustedContextPercent,
  reduceStagedWorkflow,
  validateStagedWorkflowDefinition,
} from '../../src/flow/staged.mjs';
import {
  claimStagedTaskRetry,
  markStagedTaskRunning,
  recordStagedTaskStop,
} from '../../src/flow/checkpoint.mjs';
import { loadState, updateState, workspaceStateDir } from '../helpers/state.mjs';
import { runBraidInHome, withTempWorkspace } from '../helpers/sidebar.mjs';
import { BRAID_BIN } from '../helpers/paths.mjs';

const braidInHome = (args, options = {}) =>
  runBraidInHome(args, { ...options, env: { BRAID_BIN, ...options.env } });

function saveFlowJob(repo, id, overrides = {}) {
  const dir = path.join(workspaceStateDir(repo), 'jobs');
  fs.mkdirSync(dir, { recursive: true });
  const specFile = path.join(dir, `${id}.spec.json`);
  fs.writeFileSync(specFile, '{}');
  const job = {
    id,
    target: 'flow',
    status: 'running',
    cwd: repo,
    started_at: new Date(Date.now() - 60_000).toISOString(),
    spec_file: specFile,
    result_file: path.join(dir, `${id}.result.md`),
    log_file: path.join(dir, `${id}.log`),
    workflow: overrides.workflow || { phase: 'running', execution_seq: 1, stages: [], tasks: {} },
    ...overrides,
  };
  updateState((state) => state.jobs.push(job), repo);
  return job;
}

function retryTask(overrides = {}) {
  return {
    key: 't',
    target: 'codex',
    prompt: 'fix it',
    verify: 'npm test',
    timeout: '2m',
    retry: { maxRounds: 2 },
    ...overrides,
  };
}

test('retry validation enforces bounds, modes and the finite timeout guard', () => {
  const build = (task) =>
    validateStagedWorkflowDefinition({ stages: [{ key: 's', tasks: [task] }] });
  const withRetry = (retry, timeout) => {
    const task = { key: 't', target: 'codex', prompt: 'x', verify: 'v', retry };
    if (timeout !== undefined) task.timeout = timeout;
    return task;
  };

  assert.throws(() => build(withRetry({ maxRounds: 2 })), /no explicit timeout/u);
  assert.throws(() => build(withRetry({ maxRounds: 2 }, 'none')), /not allowed here|finite/u);
  assert.throws(() => build(withRetry({ maxRounds: 2 }, '0')), /invalid|finite/u);
  assert.throws(() => build(withRetry({ maxRounds: 2 }, 'soon')), /invalid|finite/u);
  assert.throws(() => build(withRetry({ maxRounds: 0 }, '2m')), /maxRounds must be an integer/u);
  assert.throws(() => build(withRetry({ maxRounds: 6 }, '2m')), /maxRounds must be an integer/u);
  assert.throws(() => build(withRetry({ maxRounds: 2, onFail: 'nope' }, '2m')), /onFail/u);
  assert.throws(
    () => build(withRetry({ maxRounds: 2, handoffContextPercent: 40 }, '2m')),
    /handoffContextPercent/u
  );
  assert.throws(
    () => build(withRetry({ maxRounds: 2, handoffContextPercent: 120 }, '2m')),
    /handoffContextPercent/u
  );
  assert.throws(
    () => build(withRetry({ maxRounds: 2, handoffTo: 'not-a-target' }, '2m')),
    /handoffTo/u
  );

  // A valid retry block normalizes onto the task; maxRounds: 1 needs no finite timeout.
  const valid = build({
    key: 't',
    target: 'codex',
    prompt: 'x',
    verify: 'v',
    timeout: '2m',
    retry: { maxRounds: 3, onFail: 'handoff', handoffContextPercent: 80, handoffTo: 'agy' },
  });
  assert.deepEqual(valid.stages[0].tasks[0].retry, {
    maxRounds: 3,
    onFail: 'handoff',
    handoffContextPercent: 80,
    handoffTo: 'agy',
  });
  const single = build({ key: 't', target: 'codex', prompt: 'x', retry: { maxRounds: 1 } });
  assert.equal(single.stages[0].tasks[0].retry.maxRounds, 1);
});

test('tasks without retry keep an identical definitionHash and single-shot behavior', () => {
  const raw = {
    stages: [{ key: 's', tasks: [{ key: 't', target: 'codex', prompt: 'x', verify: 'v' }] }],
  };
  const withUndefined = {
    stages: [
      {
        key: 's',
        tasks: [{ key: 't', target: 'codex', prompt: 'x', verify: 'v', retry: undefined }],
      },
    ],
  };
  const def = validateStagedWorkflowDefinition(raw);
  assert.deepEqual(
    validateStagedWorkflowDefinition(withUndefined).definitionHash,
    def.definitionHash
  );
  assert.equal(Object.hasOwn(def.stages[0].tasks[0], 'retry'), false);

  // Adding retry changes the hash (schema change is intentional only when retry is configured).
  const withRetry = validateStagedWorkflowDefinition({
    stages: [
      {
        key: 's',
        tasks: [
          {
            key: 't',
            target: 'codex',
            prompt: 'x',
            verify: 'v',
            timeout: '2m',
            retry: { maxRounds: 2 },
          },
        ],
      },
    ],
  });
  assert.notEqual(withRetry.definitionHash, def.definitionHash);

  // Single-shot: a done observation still marks the task done.
  const wf = {
    version: 1,
    definition_hash: def.definitionHash,
    phase: 'running',
    waiting_stage: null,
    execution_seq: 1,
    pools: {},
    stages: [
      { key: 's', title: 's', requires_approval: false, phase: 'pending', approved_at: null },
    ],
    tasks: { 's/t': { phase: 'running', job_id: 'child' } },
  };
  const reduced = reduceStagedWorkflow(def, wf, { 's/t': { status: 'done', job_id: 'child' } });
  assert.equal(reduced.next.tasks['s/t'].phase, 'done');
  assert.equal(reduced.next.phase, 'done');
});

test('normalizeRetryErrorSignature is deterministic across volatile digits', () => {
  const a = normalizeRetryErrorSignature({
    status: 'done',
    verification: {
      ok: false,
      command: 'npm test',
      exit_code: 1,
      stdout_tail: 'Error 0xDEADBEEF at 2026-12-18T10:00:00Z',
    },
  });
  const b = normalizeRetryErrorSignature({
    status: 'done',
    verification: {
      ok: false,
      command: 'npm test',
      exit_code: 1,
      stdout_tail: 'error 0xfeedface at 2026-12-19T11:22:33Z',
    },
  });
  assert.equal(a, b);
  assert.match(a, /^verify:npm test:exit=1:/u);

  assert.match(
    normalizeRetryErrorSignature({
      status: 'running',
      stuck_notice: { pattern: 'repeated_error' },
    }),
    /^stuck:/u
  );
  assert.equal(
    normalizeRetryErrorSignature({ status: 'crashed', error: 'Boom' }),
    'error:crashed:boom'
  );
});

test('readTrustedContextPercent only trusts complete telemetry', () => {
  assert.equal(readTrustedContextPercent(null), null);
  assert.equal(readTrustedContextPercent({}), null);
  assert.equal(readTrustedContextPercent({ context_window: { percent: 85 } }), null);
  assert.equal(
    readTrustedContextPercent({
      context_window: { percent: 85, used_tokens: 0, limit_tokens: 200 },
    }),
    null
  );
  assert.equal(
    readTrustedContextPercent({
      context_window: { percent: 85, used_tokens: 170, limit_tokens: 0 },
    }),
    null
  );
  assert.equal(
    readTrustedContextPercent({
      context_window: { percent: 85, used_tokens: 170, limit_tokens: 200 },
    }),
    85
  );
  // A progress snapshot wins over the job record and is equally validated.
  assert.equal(
    readTrustedContextPercent(
      { context_window: { percent: 10, used_tokens: 1, limit_tokens: 100 } },
      { context_window: { percent: 85, used_tokens: 170, limit_tokens: 200 } }
    ),
    85
  );
});

test('evaluateTaskRetryDecision stops and retries according to policy', () => {
  const taskDef = { ...retryTask({ retry: { maxRounds: 3, handoffTo: 'agy' } }) };
  const failedObs = {
    status: 'done',
    job_id: 'j1',
    target: 'codex',
    conversation_id: 'conv-1',
    verification: { ok: false, command: 'npm test', exit_code: 1, stdout_tail: 'boom' },
  };

  assert.equal(evaluateTaskRetryDecision({}, {}, failedObs), null);
  assert.equal(
    evaluateTaskRetryDecision({ ...taskDef, retry: { maxRounds: 1 } }, {}, failedObs),
    null
  );
  assert.equal(
    evaluateTaskRetryDecision(
      taskDef,
      { round: 1 },
      { status: 'done', verification: { ok: true } }
    ),
    null
  );

  assert.equal(
    evaluateTaskRetryDecision(taskDef, {}, { ...failedObs, status: 'canceled' }).stop_reason,
    'canceled'
  );
  assert.equal(
    evaluateTaskRetryDecision(taskDef, {}, { ...failedObs, stuck_notice: { pattern: 'x' } })
      .stop_reason,
    'stuck_detector'
  );
  assert.equal(
    evaluateTaskRetryDecision(
      taskDef,
      { attempts: [{ job_id: 'j0', error_sig: normalizeRetryErrorSignature(failedObs) }] },
      failedObs
    ).stop_reason,
    'duplicate_error'
  );

  const retry = evaluateTaskRetryDecision(taskDef, { round: 1 }, failedObs);
  assert.equal(retry.action, 'retry');
  assert.equal(retry.next_round, 2);
  assert.equal(retry.mode, 'continue');
  assert.equal(retry.reason, 'continue_fix');

  const atMax = evaluateTaskRetryDecision(taskDef, { round: 3 }, failedObs);
  assert.equal(atMax.action, 'stop');
  assert.equal(atMax.stop_reason, 'max_rounds_reached');

  assert.equal(
    evaluateTaskRetryDecision(
      { ...taskDef, retry: { maxRounds: 3, onFail: 'handoff', handoffTo: 'agy' } },
      { round: 1 },
      failedObs
    ).mode,
    'handoff'
  );
  const watermark = evaluateTaskRetryDecision(
    { ...taskDef, retry: { maxRounds: 3, handoffContextPercent: 80, handoffTo: 'agy' } },
    { round: 1 },
    failedObs,
    { contextPercent: 85 }
  );
  assert.equal(watermark.mode, 'handoff');
  assert.equal(watermark.reason, 'context_watermark');
  assert.equal(watermark.target, 'agy');
  // Untrusted context never forces a handoff.
  assert.equal(
    evaluateTaskRetryDecision(
      { ...taskDef, retry: { maxRounds: 3, handoffContextPercent: 80 } },
      { round: 1 },
      failedObs,
      { contextPercent: null }
    ).mode,
    'continue'
  );
  const noConversation = evaluateTaskRetryDecision(
    { ...taskDef, retry: { maxRounds: 3, handoffTo: 'agy' } },
    { round: 1 },
    { ...failedObs, conversation_id: null }
  );
  assert.equal(noConversation.mode, 'handoff');
  assert.equal(noConversation.reason, 'no_conversation_handoff');
});

test('claimStagedTaskRetry and recordStagedTaskStop respect the execution generation', async () => {
  await withTempWorkspace(async ({ repo }) => {
    saveFlowJob(repo, 'flow-loop', {
      workflow: {
        phase: 'running',
        execution_seq: 5,
        stages: [],
        tasks: { 's/t': { phase: 'running', job_id: 'old' } },
      },
    });

    // A stale generation must never overwrite a newer checkpoint.
    const stale = claimStagedTaskRetry(
      'flow-loop',
      's',
      't',
      'codex',
      { expectedSeq: 4, round: 2, mode: 'continue', previousAttempt: { job_id: 'old', round: 1 } },
      repo
    );
    assert.deepEqual(stale, { claimed: false, stale: true });
    assert.equal(
      loadState(repo).jobs.find((j) => j.id === 'flow-loop').workflow.tasks['s/t'].phase,
      'running'
    );

    const claim = claimStagedTaskRetry(
      'flow-loop',
      's',
      't',
      'codex',
      { expectedSeq: 5, round: 2, mode: 'continue', previousAttempt: { job_id: 'old', round: 1 } },
      repo
    );
    assert.equal(claim.claimed, true);
    assert.ok(claim.jobId);
    const afterClaim = loadState(repo).jobs.find((j) => j.id === 'flow-loop').workflow.tasks['s/t'];
    assert.equal(afterClaim.phase, 'claimed');
    assert.equal(afterClaim.round, 2);
    assert.equal(afterClaim.retry_mode, 'continue');
    assert.equal(afterClaim.active_target, 'codex');
    assert.deepEqual(
      afterClaim.attempts.map((a) => a.job_id),
      ['old']
    );

    const staleStop = recordStagedTaskStop(
      'flow-loop',
      's',
      't',
      { expectedSeq: 4, attempt: { job_id: 'x' }, stopReason: 'duplicate_error', error: 'e' },
      repo
    );
    assert.deepEqual(staleStop, { ok: false, stale: true });

    const stop = recordStagedTaskStop(
      'flow-loop',
      's',
      't',
      {
        expectedSeq: 5,
        attempt: { job_id: claim.jobId, round: 2 },
        stopReason: 'duplicate_error',
        error: 'e',
      },
      repo
    );
    assert.equal(stop.ok, true);
    const afterStop = loadState(repo).jobs.find((j) => j.id === 'flow-loop').workflow.tasks['s/t'];
    assert.equal(afterStop.phase, 'failed');
    assert.equal(afterStop.stop_reason, 'duplicate_error');
    assert.deepEqual(
      afterStop.attempts.map((a) => a.job_id),
      ['old', claim.jobId]
    );
  });
});

test('markStagedTaskRunning rejects a late write from an older generation', async () => {
  await withTempWorkspace(async ({ repo }) => {
    saveFlowJob(repo, 'flow-late', {
      workflow: {
        phase: 'canceled',
        execution_seq: 6,
        stages: [],
        tasks: { 's/t': { phase: 'canceled', job_id: 'old' } },
      },
    });

    // A worker from generation 5 finishing after cancel/rerun must not revive the task.
    const stale = markStagedTaskRunning('flow-late', 's', 't', 'late-job', repo, {
      expectedSeq: 5,
    });
    assert.deepEqual(stale, { stale: true });
    const afterStale = loadState(repo).jobs.find((j) => j.id === 'flow-late').workflow.tasks['s/t'];
    assert.equal(afterStale.phase, 'canceled');
    assert.equal(afterStale.job_id, 'old');

    // The current generation still owns the slot and may advance it.
    const marked = markStagedTaskRunning('flow-late', 's', 't', 'new-job', repo, {
      expectedSeq: 6,
    });
    assert.equal(marked.phase, 'running');
    assert.equal(marked.job_id, 'new-job');
  });
});

test('a recorded stuck_detector stop fails the workflow and never reaches done', () => {
  const def = validateStagedWorkflowDefinition({
    stages: [{ key: 'fix', tasks: [retryTask()] }],
  });
  const snapshot = {
    version: 1,
    definition_hash: def.definitionHash,
    phase: 'running',
    waiting_stage: null,
    execution_seq: 1,
    pools: {},
    stages: [
      { key: 'fix', title: 'fix', requires_approval: false, phase: 'running', approved_at: null },
    ],
    tasks: {
      'fix/t': {
        phase: 'failed',
        job_id: 'j1',
        attempts: [{ job_id: 'j1', round: 1, error_sig: 'stuck:repeated_error 3 shell' }],
        stop_reason: 'stuck_detector',
        error: 'loop detected',
      },
    },
  };
  const reduced = reduceStagedWorkflow(def, snapshot, {
    'fix/t': { status: 'failed', job_id: 'j1' },
  });
  assert.equal(reduced.next.phase, 'failed');
  assert.equal(reduced.next.stages[0].phase, 'failed');
  assert.notEqual(reduced.next.phase, 'done');
});

// --- End-to-end bounded loops through the real staged runner ---

function writeVerifyScript(repo, name, body) {
  fs.writeFileSync(path.join(repo, name), body);
}

function writeFlowFile(repo, name, stageTasks, retry) {
  const flowPath = path.join(repo, name);
  fs.writeFileSync(
    flowPath,
    [
      'export const workflow = {',
      '  stages: [',
      '    {',
      "      key: 'fix',",
      '      tasks: [',
      '        {',
      "          key: 'code',",
      "          target: 'codex',",
      "          prompt: 'Fix {{prompt}}',",
      `          verify: '${stageTasks.verify}',`,
      "          timeout: '2m',",
      `          retry: ${JSON.stringify(retry)},`,
      '        },',
      '      ],',
      '    },',
      '  ],',
      '};',
      '',
    ].join('\n')
  );
  return flowPath;
}

async function runFlow(repo, home, flowPath) {
  const started = braidInHome(['flow', flowPath, '--json', '--prompt', 'bounded loop'], {
    cwd: repo,
    home,
  });
  const flowId = JSON.parse(started.stdout).flow_id;
  const waited = braidInHome(['wait', flowId, '--timeout', '90s'], { cwd: repo, home });
  return { flowId, waited };
}

test('verify failure -> continue round 2 fixes -> done with both rounds', async () => {
  await withTempWorkspace(async ({ repo, home }) => {
    writeVerifyScript(
      repo,
      'verify-flip.mjs',
      "import fs from 'node:fs';\n" +
        "let n = 0; try { n = Number(fs.readFileSync('.verify-flip', 'utf8')) || 0; } catch {}\n" +
        'n += 1; fs.writeFileSync(".verify-flip", String(n));\n' +
        'process.stdout.write(`flip attempt ${n}\\n`);\n' +
        'process.exit(n >= 2 ? 0 : 1);\n'
    );
    const flowPath = writeFlowFile(
      repo,
      'retry-flip.mjs',
      { verify: 'node verify-flip.mjs' },
      {
        maxRounds: 2,
      }
    );
    const { flowId, waited } = await runFlow(repo, home, flowPath);
    assert.equal(waited.code, 0, waited.stderr);
    const flow = loadState(repo).jobs.find((j) => j.id === flowId);
    assert.equal(flow.workflow.phase, 'done');
    const task = flow.workflow.tasks['fix/code'];
    assert.deepEqual(
      task.attempts.map((a) => a.verify_ok),
      [false, true]
    );
    assert.equal(task.attempts[0].round, 1);
    assert.equal(task.attempts[1].round, 2);
    const traceOut = braidInHome(['flow', 'trace', flowId, '--json'], { cwd: repo, home });
    assert.equal(traceOut.code, 0, traceOut.stderr);
    const steps = JSON.parse(traceOut.stdout).steps;
    assert.equal(steps.length, 2, 'round 1 fail + round 2 pass should produce 2 clean trace steps');
    assert.deepEqual(
      steps.map((s) => ({ round: s.round, status: s.status })),
      [
        { round: 1, status: 'error' },
        { round: 2, status: 'done' },
      ]
    );
  });
});

test('a duplicate verification error stops early and the workflow never reaches done', async () => {
  await withTempWorkspace(async ({ repo, home }) => {
    writeVerifyScript(
      repo,
      'verify-same.mjs',
      "process.stdout.write('same failure\\n'); process.exit(1);\n"
    );
    const flowPath = writeFlowFile(
      repo,
      'retry-same.mjs',
      { verify: 'node verify-same.mjs' },
      {
        maxRounds: 3,
      }
    );
    const { flowId, waited } = await runFlow(repo, home, flowPath);
    assert.notEqual(waited.code, 0, 'a failed workflow must not exit 0');
    const flow = loadState(repo).jobs.find((j) => j.id === flowId);
    assert.equal(flow.workflow.phase, 'failed');
    const task = flow.workflow.tasks['fix/code'];
    assert.equal(task.stop_reason, 'duplicate_error');
    assert.equal(task.attempts.length, 2);
  });
});

test('maxRounds exhaustion stops the loop and the workflow ends failed', async () => {
  await withTempWorkspace(async ({ repo, home }) => {
    writeVerifyScript(
      repo,
      'verify-count.mjs',
      "import fs from 'node:fs';\n" +
        'let n = 0; try { n = Number(fs.readFileSync(".verify-count", "utf8")) || 0; } catch {}\n' +
        'n += 1; fs.writeFileSync(".verify-count", String(n));\n' +
        'process.stdout.write(`count fail ${n}\\n`);\n' +
        'process.exit(1);\n'
    );
    const flowPath = writeFlowFile(
      repo,
      'retry-count.mjs',
      { verify: 'node verify-count.mjs' },
      {
        maxRounds: 2,
      }
    );
    const { flowId, waited } = await runFlow(repo, home, flowPath);
    assert.notEqual(waited.code, 0, 'a failed workflow must not exit 0');
    const flow = loadState(repo).jobs.find((j) => j.id === flowId);
    assert.equal(flow.workflow.phase, 'failed');
    assert.equal(flow.workflow.tasks['fix/code'].stop_reason, 'max_rounds_reached');
  });
});
