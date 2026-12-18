import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  DECISION_LIMITS,
  boundPendingDecision,
  derivePendingDecision,
  findWaitEarlyExit,
  parseDecisionBlock,
} from '../../src/pending-decision.mjs';
import { boundSnapshot, bytes, createActivityTracker } from '../../src/observation.mjs';
import { buildPromptEnvelope } from '../../src/envelope.mjs';
import { buildCompactHandoffSummary } from '../../src/handoff.mjs';
import { updateState, workspaceStateDir } from '../../src/job-store.mjs';
import { runBraidInHome, withTempWorkspace } from '../helpers/sidebar.mjs';

function decisionTag(payload) {
  return `<braid-decision>${JSON.stringify(payload)}</braid-decision>`;
}

function seedJob(repo, fields) {
  const jobsDir = path.join(workspaceStateDir(repo), 'jobs');
  fs.mkdirSync(jobsDir, { recursive: true });
  const paths = {
    spec_file: path.join(jobsDir, `${fields.id}.spec.json`),
    log_file: path.join(jobsDir, `${fields.id}.log`),
    result_file: path.join(jobsDir, `${fields.id}.result.md`),
    progress_file: path.join(jobsDir, `${fields.id}.progress.json`),
    events_file: path.join(jobsDir, `${fields.id}.events.jsonl`),
  };
  updateState((state) => {
    state.jobs.push({
      target: 'codex',
      cwd: repo,
      readonly: false,
      started_at: new Date(Date.now() - 30_000).toISOString(),
      ...paths,
      ...fields,
    });
  }, repo);
  return { id: fields.id, ...paths };
}

function writeProgress(job, snapshot) {
  fs.writeFileSync(job.progress_file, JSON.stringify(snapshot));
}

function runBraid(repo, home, args) {
  return runBraidInHome(args, { cwd: repo, home, env: { BRAID_STALL_WARN_MS: '' } });
}

test('parseDecisionBlock reads a blocked child decision and clips every protocol cap', () => {
  const payload = {
    kind: 'plan',
    summary: 'S'.repeat(DECISION_LIMITS.summary + 120),
    options: Array.from(
      { length: DECISION_LIMITS.options + 2 },
      (_, i) => `${i}: ${'O'.repeat(200)}`
    ),
  };
  const parsed = parseDecisionBlock(`thinking...\n${decisionTag(payload)}\nready`);
  assert.equal(parsed.kind, 'plan');
  assert.equal(Array.from(parsed.summary).length, DECISION_LIMITS.summary);
  assert.equal(parsed.options.length, DECISION_LIMITS.options);
  for (const option of parsed.options) {
    assert.equal(Array.from(option).length, DECISION_LIMITS.option);
  }
  assert.equal(parsed.truncated, true);
  assert.equal(parseDecisionBlock('no decision in this output'), null);
  assert.equal(parseDecisionBlock(undefined), null);
});

test('parseDecisionBlock never throws on malformed payloads', () => {
  for (const raw of ['{oops', '{"kind":', 'null', '[]', '{"summary":""}', '']) {
    const parsed = parseDecisionBlock(`<braid-decision>${raw}</braid-decision>`);
    if (parsed) {
      assert.ok(parsed.summary.length > 0);
      assert.ok(parsed.options.length <= DECISION_LIMITS.options);
      assert.ok(Array.from(parsed.summary).length <= DECISION_LIMITS.summary);
    }
  }
  assert.equal(
    parseDecisionBlock('<braid-decision>{oops</braid-decision>', { strict: true }),
    null
  );
  assert.equal(parseDecisionBlock('<braid-decision>{"summary":""}</braid-decision>'), null);
});

test('boundPendingDecision rejects unusable payloads and normalizes options', () => {
  assert.equal(boundPendingDecision(null), null);
  assert.equal(boundPendingDecision('summary only'), null);
  assert.equal(boundPendingDecision({ options: ['A'] }), null);
  const bounded = boundPendingDecision({
    kind: 'gate',
    summary: 'Pick a transport',
    options: ['A: HTTP', { text: 'B: stdio' }, { label: 'C: ignore' }],
  });
  assert.deepEqual(bounded.options, ['A: HTTP', 'B: stdio', 'C: ignore']);
  assert.equal(bounded.truncated, undefined);
  assert.ok(boundPendingDecision({ kind: 'k'.repeat(60), summary: 'Pick one' }).kind.length <= 24);
  // Byte caps are what keeps a CJK payload honest when the observe ladder is tight.
  const cjk = boundPendingDecision(
    { summary: '决定'.repeat(150), options: ['选项'.repeat(80)] },
    { summaryBytes: 300, optionBytes: 160 }
  );
  assert.ok(Buffer.byteLength(cjk.summary, 'utf8') <= 300);
  assert.ok(Buffer.byteLength(cjk.options[0], 'utf8') <= 160);
  assert.equal(cjk.truncated, true);
});

test('a maximal decision payload keeps observe inside the 8 KiB bound', () => {
  const tracker = createActivityTracker();
  tracker.updateText({ key: 'm1', text: 'working' });
  const payload = {
    kind: 'option',
    summary: 'S'.repeat(DECISION_LIMITS.summary),
    options: Array.from(
      { length: DECISION_LIMITS.options },
      (_, i) => `${i}: ${'O'.repeat(160 - 3)}`
    ),
  };
  tracker.updateText({ key: 'm2', text: decisionTag(payload) });
  const snapshot = tracker.snapshot();
  assert.ok(snapshot.pending_decision, 'the tracker records the decision block');
  const bounded = boundSnapshot({
    ...snapshot,
    active_tool: { name: 'tool'.repeat(100), summary: 'summary '.repeat(500) },
    latest_text: { text: 'tail '.repeat(20_000), truncated: true },
    recent_activities: Array.from({ length: 5 }, (_, i) => ({
      step: i,
      tool: 'bash',
      summary: 'activity '.repeat(200),
    })),
  });
  assert.ok(bytes(bounded) + 1 <= 8192, `observe body was ${bytes(bounded)} bytes`);
  assert.equal(Array.from(bounded.pending_decision.summary).length, DECISION_LIMITS.summary);
  assert.equal(bounded.pending_decision.options.length, DECISION_LIMITS.options);
});

test('a CJK-heavy decision is clipped by bytes, not dropped, and the flags stay honest', () => {
  const tracker = createActivityTracker();
  tracker.updateText({
    key: 'm1',
    text: decisionTag({
      kind: 'option',
      summary: '决定'.repeat(150),
      options: Array.from({ length: 6 }, (_, i) => `${i}: ${'选项'.repeat(80)}`),
    }),
  });
  const bounded = boundSnapshot({
    ...tracker.snapshot(),
    latest_text: { text: '尾'.repeat(4000), truncated: true },
    recent_activities: Array.from({ length: 5 }, () => ({ summary: '活动'.repeat(200) })),
  });
  assert.ok(bytes(bounded) + 1 <= 8192, `observe body was ${bytes(bounded)} bytes`);
  const decision = bounded.pending_decision;
  assert.ok(decision, 'clipping keeps a decision rather than silently dropping it');
  assert.equal(decision.truncated, true);
  assert.ok(Array.from(decision.summary).length <= DECISION_LIMITS.summary);
  for (const option of decision.options) {
    assert.ok(Array.from(option).length <= DECISION_LIMITS.option);
  }
});

test('the decision probe reassembles a tag split across stream deltas', () => {
  const tracker = createActivityTracker();
  tracker.updateText({ key: 'm1', text: '<braid-dec', delta: true });
  tracker.updateText({
    key: 'm1',
    text: `ision>{"kind":"plan","summary":"Ship it?"}</braid-decision>`,
    delta: true,
  });
  assert.deepEqual(tracker.snapshot().pending_decision, {
    kind: 'plan',
    summary: 'Ship it?',
    options: [],
  });
});

test('the delegation envelope tells the child how to hand a decision back', () => {
  const envelope = buildPromptEnvelope({
    cwd: process.cwd(),
    branch: 'main',
    readonly: false,
    preExistingPorcelain: '',
  });
  assert.match(envelope.header, /never wait on stdin/iu);
  assert.match(envelope.header, /<braid-decision>/u);
  const raw = buildPromptEnvelope({ cwd: process.cwd(), raw: true });
  assert.equal(raw.header, '');
  const continuation = buildPromptEnvelope({
    cwd: process.cwd(),
    isContinuation: true,
    raw: false,
  });
  assert.match(continuation.header, /<braid-decision>/u);
});

test('an echoed envelope never registers as a pending decision', () => {
  const envelope = buildPromptEnvelope({ cwd: process.cwd(), branch: 'main', readonly: true });
  assert.equal(parseDecisionBlock(envelope.header), null);
  const tracker = createActivityTracker();
  tracker.updateText({ key: 'm1', text: envelope.header });
  const snapshot = tracker.snapshot();
  assert.equal(snapshot.pending_decision, null);
  assert.equal(derivePendingDecision({ id: 'job-2' }, snapshot), null);
});

test('findWaitEarlyExit reports decision, loop notice and sustained stall reasons', () => {
  const job = { id: 'job-1', target: 'codex' };
  const decision = findWaitEarlyExit(
    job,
    { pending_decision: { kind: 'option', summary: 'Pick one', options: ['A: HTTP'] } },
    { stallMs: 180_000 }
  );
  assert.equal(decision.reason, 'pending_decision');
  assert.equal(decision.exitCode, 5);
  assert.equal(decision.decision.resume, 'braid continue --id job-1');

  const notice = findWaitEarlyExit(
    job,
    { live_state: 'tool_running', stuck_notice: { pattern: 'repeated_error', count: 3 } },
    { stallMs: 180_000 }
  );
  assert.equal(notice.reason, 'stuck_notice');
  assert.equal(notice.decision, null);

  const stale = new Date(Date.now() - 400_000).toISOString();
  const reconnect = {
    live_state: 'stalled',
    last_event_at: new Date().toISOString(),
    last_progress_at: stale,
  };
  assert.equal(findWaitEarlyExit(job, reconnect, { stallMs: 180_000 })?.reason, 'stalled');
  assert.equal(findWaitEarlyExit(job, { ...reconnect, active_tool: { name: 'bash' } }), null);
  assert.equal(
    findWaitEarlyExit(job, { live_state: 'stalled', last_event_at: stale }, { stallMs: 180_000 })
      .reason,
    'stalled'
  );
  assert.equal(
    findWaitEarlyExit(
      job,
      { live_state: 'stalled', last_event_at: new Date().toISOString() },
      { stallMs: 180_000 }
    ),
    null,
    'a fresh stall notice keeps waiting inside the threshold'
  );
  assert.equal(findWaitEarlyExit(job, { live_state: 'thinking' }), null);
});

test('a staged approval derives an approval decision with the flow approve resume', () => {
  const decision = derivePendingDecision(
    {
      id: 'flow-9',
      target: 'flow',
      workflow: { phase: 'waiting_approval', waiting_stage: 'ship' },
    },
    {}
  );
  assert.equal(decision.kind, 'approval');
  assert.equal(decision.resume, 'braid flow approve flow-9 ship');
  assert.ok(decision.summary.includes('ship'));
  assert.equal(decision.options.length, 2);
});

test('braid wait exits 5 on a pending decision and prints the resume instruction', async () => {
  await withTempWorkspace(async ({ repo, home }) => {
    const job = seedJob(repo, { id: 'decision-1', status: 'running', pid: process.pid });
    writeProgress(job, {
      live_state: 'responding',
      last_event_at: new Date().toISOString(),
      latest_text: {
        text: `I need a choice.\n${decisionTag({
          kind: 'option',
          summary: 'Which transport should the client use?',
          options: ['A: HTTP/2', 'B: stdio'],
        })}\nEnding my turn here.`,
      },
    });

    const res = runBraid(repo, home, ['wait', 'decision-1', '--timeout', '30s']);
    assert.equal(res.code, 5, `${res.stdout}\n${res.stderr}`);
    assert.ok(Buffer.byteLength(res.stdout, 'utf8') <= 8192, 'wait body stays bounded');
    const body = JSON.parse(res.stdout);
    assert.equal(body.early_exit, true);
    assert.equal(body.early_exit_reason, 'pending_decision');
    assert.equal(body.pending_decision.kind, 'option');
    assert.deepEqual(body.pending_decision.options, ['A: HTTP/2', 'B: stdio']);
    assert.equal(body.pending_decision.resume, 'braid continue --id decision-1');
    assert.match(body.hint, /braid continue --id decision-1/u);
  });
});

test('batch wait names the pending decision of a running sibling', async () => {
  await withTempWorkspace(async ({ repo, home }) => {
    const decider = seedJob(repo, { id: 'batch-decision-1', status: 'running', pid: process.pid });
    const other = seedJob(repo, { id: 'batch-normal-1', status: 'running', pid: process.pid });
    writeProgress(decider, {
      live_state: 'responding',
      last_event_at: new Date().toISOString(),
      pending_decision: {
        kind: 'option',
        summary: 'Which branch should the release ship from?',
        options: ['A: main', 'B: release'],
      },
    });
    writeProgress(other, {
      live_state: 'thinking',
      last_event_at: new Date().toISOString(),
    });

    const res = runBraid(repo, home, [
      'wait',
      'batch-decision-1',
      'batch-normal-1',
      '--timeout',
      '30s',
    ]);
    assert.equal(res.code, 5, `${res.stdout}\n${res.stderr}`);
    const body = JSON.parse(res.stdout);
    assert.equal(body.early_exit, true);
    assert.equal(body.early_exit_reason, 'pending_decision');
    assert.deepEqual(body.trigger_job_ids, ['batch-decision-1']);
    assert.equal(body.pending_decisions[0].job_id, 'batch-decision-1');
    assert.equal(body.pending_decisions[0].kind, 'option');
    assert.equal(body.pending_decisions[0].resume, 'braid continue --id batch-decision-1');
  });
});

test('braid wait exits 5 on a stuck notice and on a sustained stall', async () => {
  await withTempWorkspace(async ({ repo, home }) => {
    const noticed = seedJob(repo, { id: 'stuck-1', status: 'running', pid: process.pid });
    writeProgress(noticed, {
      live_state: 'tool_running',
      last_event_at: new Date().toISOString(),
      stuck_notice: { pattern: 'repeated_error', count: 3, tool: 'bash' },
    });
    const notice = runBraid(repo, home, ['wait', 'stuck-1', '--timeout', '30s']);
    assert.equal(notice.code, 5, `${notice.stdout}\n${notice.stderr}`);
    assert.equal(JSON.parse(notice.stdout).early_exit_reason, 'stuck_notice');

    const stalled = seedJob(repo, { id: 'stalled-1', status: 'running', pid: process.pid });
    writeProgress(stalled, {
      live_state: 'stalled',
      last_event_at: new Date(Date.now() - 400_000).toISOString(),
    });
    const stall = runBraid(repo, home, ['wait', 'stalled-1', '--timeout', '30s']);
    assert.equal(stall.code, 5, `${stall.stdout}\n${stall.stderr}`);
    assert.equal(JSON.parse(stall.stdout).early_exit_reason, 'stalled');
  });
});

test('a normal running job keeps the plain wait budget without an early exit', async () => {
  await withTempWorkspace(async ({ repo, home }) => {
    const job = seedJob(repo, { id: 'normal-1', status: 'running', pid: process.pid });
    writeProgress(job, {
      live_state: 'thinking',
      last_event_at: new Date().toISOString(),
      latest_text: { text: 'working on the task' },
    });
    const res = runBraid(repo, home, ['wait', 'normal-1', '--timeout', '1200ms']);
    assert.equal(res.code, 2, `${res.stdout}\n${res.stderr}`);
    const body = JSON.parse(res.stdout);
    assert.equal(body.status, 'running');
    assert.equal(body.early_exit, undefined);
    assert.equal(body.pending_decision, undefined);
  });
});

test('observe carries the pending decision for a paused staged flow', async () => {
  await withTempWorkspace(async ({ repo, home }) => {
    const job = seedJob(repo, {
      id: 'flow-paused-1',
      target: 'flow',
      status: 'running',
      pid: process.pid,
      workflow: { phase: 'waiting_approval', waiting_stage: 'ship' },
    });
    writeProgress(job, { live_state: 'waiting_approval', last_event_at: new Date().toISOString() });

    const res = runBraid(repo, home, ['observe', 'flow-paused-1']);
    assert.equal(res.code, 2, `${res.stdout}\n${res.stderr}`);
    assert.ok(Buffer.byteLength(res.stdout, 'utf8') <= 8192, 'observe body stays bounded');
    const body = JSON.parse(res.stdout);
    assert.equal(body.pending_decision.kind, 'approval');
    assert.equal(body.pending_decision.resume, 'braid flow approve flow-paused-1 ship');
  });
});

test('a settled job keeps its exit code when its deliverable raised a decision', async () => {
  await withTempWorkspace(async ({ repo, home }) => {
    const job = seedJob(repo, { id: 'settled-1', status: 'done', pid: 0 });
    fs.writeFileSync(
      job.result_file,
      `Status: DONE_WITH_CONCERNS\nWaiting for a human.\n${decisionTag({
        kind: 'option',
        summary: 'Roll back or keep the migration?',
        options: ['A: roll back', 'B: keep'],
      })}\n`
    );
    fs.writeFileSync(`${job.result_file}.status.json`, JSON.stringify({ status: 'done' }));

    const res = runBraid(repo, home, ['wait', 'settled-1', '--timeout', '10s']);
    assert.equal(res.code, 0, `${res.stdout}\n${res.stderr}`);
    const res2 = runBraid(repo, home, ['observe', 'settled-1']);
    const body = JSON.parse(res2.stdout);
    assert.equal(body.status, 'done');
    assert.equal(body.pending_decision.kind, 'option');
    assert.equal(body.pending_decision.resume, 'braid continue --id settled-1');
  });
});

test('buildCompactHandoffSummary keeps huge jobs strictly under the 2 KiB cap', async () => {
  await withTempWorkspace(async ({ repo }) => {
    const specFile = path.join(repo, 'huge.spec.json');
    const resultFile = path.join(repo, 'huge.result.md');
    fs.writeFileSync(specFile, JSON.stringify({ prompt: `Implement ${'goal '.repeat(6000)}` }));
    fs.writeFileSync(resultFile, `Conclusion line. ${'reply '.repeat(6000)}`);
    const files = Array.from(
      { length: 40 },
      (_, i) => `M src/very/deep/nested/path/component-${i}/long-file-name-${i}.mjs`
    );
    const job = {
      id: 'huge-1',
      target: 'codex',
      model: 'gpt-5.1-codex',
      effort: 'high',
      status: 'done',
      conversation_id: 'conv-1',
      spec_file: specFile,
      result_file: resultFile,
      workspace_delta: files,
      verification: { ok: true, command: 'npm test', exit_code: 0 },
      branch: 'feat/huge',
      worktree_name: 'wt-huge',
    };
    const res = buildCompactHandoffSummary({ job, root: repo });
    assert.equal(res.ok, true);
    assert.ok(res.bytes <= 2048, `bytes=${res.bytes}`);
    assert.equal(res.bytes, Buffer.byteLength(res.summary, 'utf8'));
    assert.equal(res.truncated, true);
    assert.match(res.summary, /Handoff Summary: huge-1/u);
    assert.match(res.summary, /Verification: PASS/u);
    assert.match(res.summary, /\(\+\d+ more\)/u);
    assert.match(res.summary, /braid continue --id huge-1/u);
    assert.match(res.summary, /braid handoff huge-1 --to/u);
  });
});

test('buildCompactHandoffSummary redacts secrets from goal, reply and commands', async () => {
  await withTempWorkspace(async ({ repo }) => {
    const specFile = path.join(repo, 'secret.spec.json');
    const resultFile = path.join(repo, 'secret.result.md');
    const githubToken = `ghp_${'a'.repeat(30)}`;
    const apiKey = `sk-proj-${'b'.repeat(24)}`;
    const awsKey = `AKIA${'C'.repeat(16)}`;
    const bearerToken = 'd'.repeat(24);
    fs.writeFileSync(
      specFile,
      JSON.stringify({ prompt: `Ship ${githubToken} and ${apiKey} safely.` })
    );
    fs.writeFileSync(resultFile, `Authorization: Bearer ${bearerToken}\nAWS ${awsKey}\nDone.`);
    const job = {
      id: 'secret-1',
      target: 'codex',
      status: 'done',
      spec_file: specFile,
      result_file: resultFile,
      verification: { ok: true, command: `npm test --token ${apiKey}`, exit_code: 0 },
      reason: `token leaked ${githubToken}`,
    };
    const res = buildCompactHandoffSummary({ job, root: repo });
    for (const secret of [githubToken, apiKey, awsKey, bearerToken]) {
      assert.equal(res.summary.includes(secret), false, `secret leaked: ${secret}`);
    }
    assert.match(res.summary, /\[REDACTED:/u);
    assert.ok(res.bytes <= 2048);
  });
});

test('buildCompactHandoffSummary never drops FAIL/timeout/NOT RUN verification', async () => {
  await withTempWorkspace(async ({ repo }) => {
    const specFile = path.join(repo, 'verify.spec.json');
    const resultFile = path.join(repo, 'verify.result.md');
    fs.writeFileSync(specFile, JSON.stringify({ prompt: 'goal '.repeat(9000) }));
    fs.writeFileSync(resultFile, 'brief result '.repeat(3000));
    const base = {
      id: 'verify-1',
      target: 'codex',
      status: 'error',
      reason: 'target_error',
      spec_file: specFile,
      result_file: resultFile,
      workspace_delta: Array.from({ length: 30 }, (_, i) => `src/file-${i}.mjs`),
    };
    const cases = [
      [{ ok: false, timed_out: true, command: 'npm test' }, /FAIL \(timeout\)/u],
      [{ ok: false, timed_out: false, command: 'npm test', exit_code: 1 }, /Verification: FAIL/u],
      [undefined, /Verification: NOT RUN/u],
    ];
    for (const [verification, pattern] of cases) {
      const res = buildCompactHandoffSummary({
        job: { ...base, verification },
        root: repo,
        maxBytes: 512,
      });
      assert.ok(res.bytes <= 512, `bytes=${res.bytes}`);
      assert.match(res.summary, pattern);
      assert.match(res.summary, /braid continue --id verify-1/u);
    }
    const missing = buildCompactHandoffSummary({
      job: { ...base, verification: undefined, verify_cmd: undefined },
      root: repo,
    });
    assert.match(missing.summary, /NOT RUN \(not configured\)/u);
  });
});
