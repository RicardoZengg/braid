import test from 'node:test';
import assert from 'node:assert/strict';
import { collectText, flushMicrotasks, withFakeBoardEnv } from '../helpers/fake-dom.mjs';

// v1.3 Wave 1: the live telemetry strip, the fine-grained live state + 1s local clock, the context
// watermark meter, the reconnecting/stalled/certainty notices and the callback settings.
const NOW = '2026-12-09T00:00:00Z';

function boardJob(over = {}) {
  return {
    id: 'job-1',
    target: 'dsh',
    status: 'running',
    model: 'deepseek-v4-flash',
    effort: 'low',
    caller_host: 'dsh',
    caller_session_id: 'sess-a',
    caller_session_title: 'Parent session',
    caller_match: true,
    prompt_preview: 'Stream a long task',
    started_at: NOW,
    last_event_at: NOW,
    elapsed_ms: 0,
    ...over,
  };
}

function makeAdapter(jobs, detail = {}, opts = {}) {
  const calls = { settings: 0, models: 0, patches: [], diff: 0, cancel: 0, restart: 0 };
  const config = opts.config || { ui: {} };
  const adapter = {
    host: 'agy',
    getInitialState: () => ({ workspaceLabel: '/repo/braid', sessionId: 'sess-a' }),
    fetchBoard: async () => ({ workspace: '/repo/braid', caller_session_id: 'sess-a', jobs }),
    fetchDetail: async (id) => ({
      ok: true,
      job_id: id,
      job: jobs.find((job) => job.id === id) || null,
      prompt: 'Stream a long task',
      result_text: 'Answer.',
      timeline: { items: [{ kind: 'thinking', text: 'planning' }], byte_offset: 10 },
      progress: { activities: [], touched_files: [] },
      ...detail,
    }),
    fetchDiff: async () => {
      calls.diff += 1;
      return { ok: true, is_git: true, files: [], diff: '' };
    },
    getSettings: async () => {
      calls.settings += 1;
      return { ok: true, config, enabled_agents: {} };
    },
    patchSettings: async (patch) => {
      calls.patches.push(patch);
      if (patch.callbacks) {
        config.callbacks = { ...(config.callbacks || {}), ...patch.callbacks };
      }
      if (typeof patch.dshReportReinject === 'boolean') {
        config.dshReportReinject = patch.dshReportReinject;
      }
      return { ok: true, config, enabled_agents: {} };
    },
    listModels: async () => {
      calls.models += 1;
      return { ok: true, targets: {}, defaults: {} };
    },
    cancelJob: async () => {
      calls.cancel += 1;
      return { ok: true };
    },
    restartJob: async () => {
      calls.restart += 1;
      return { ok: true, job_id: 'job-restarted' };
    },
  };
  return { adapter, calls };
}

function tickTimer(timeouts) {
  return [...timeouts.entries()].find(([, entry]) => entry.interval && entry.ms === 1000) || null;
}

test('telemetry strip stays quiet when idle and counts busy jobs', async () => {
  await withFakeBoardEnv(async ({ BraidBoard, container }) => {
    const idle = makeAdapter([boardJob({ status: 'done', finished_at: NOW })]);
    const idleWb = BraidBoard.mountWorkbench(container, idle.adapter);
    await flushMicrotasks();
    const idleStrip = container.querySelector('[data-telemetry-strip="true"]');
    assert.ok(idleStrip, 'the strip host is mounted even while idle');
    assert.equal(idleStrip.hidden, true, 'idle is silent: no visual clutter');
    assert.equal(idleStrip.children.length, 0);
    idleWb.destroy();

    const busy = makeAdapter([
      boardJob({ id: 'run-a', target: 'dsh', status: 'running' }),
      boardJob({ id: 'run-b', target: 'dsh', status: 'running' }),
      boardJob({ id: 'run-c', target: 'codex', status: 'queued' }),
      boardJob({ id: 'wait-1', target: 'claude', status: 'attention', finished_at: NOW }),
    ]);
    const wb = BraidBoard.mountWorkbench(container, busy.adapter);
    await flushMicrotasks();
    const strip = container.querySelector('[data-telemetry-strip="true"]');
    assert.equal(strip.hidden, false);
    assert.ok(container.querySelector('.braid-telemetry-row'));
    const active = container.querySelector('.braid-telemetry-count');
    assert.match(collectText(active), /3/);
    assert.ok(container.querySelector('[data-telemetry-harness="dsh"]'));
    assert.match(collectText(container.querySelector('[data-telemetry-harness="dsh"]')), /2/);
    assert.match(collectText(container.querySelector('[data-telemetry-harness="codex"]')), /1/);
    const needsYou = container.querySelector('[data-telemetry-needs-you="true"]');
    assert.ok(needsYou, 'the attention pill is rendered');
    assert.match(collectText(needsYou), /1/);
    needsYou.click();
    await flushMicrotasks();
    assert.ok(
      container.querySelector('[data-wb-nav="needs_you"]').classList.contains('is-active'),
      'clicking the attention pill jumps to the needs-you bucket'
    );
    wb.destroy();
  });
});

// A continued/restarted round supersedes its parent: the old round is done, so its settled
// attention/crashed must not ghost into "needs you" on the strip.
test('telemetry strip ignores superseded rounds of continued and restarted threads', async () => {
  const threadJobs = (latestStatus) => [
    boardJob({ id: 'round-1', status: 'attention', finished_at: NOW }),
    boardJob({ id: 'round-2', status: latestStatus, continued_from: 'round-1', finished_at: NOW }),
    boardJob({ id: 'restart-1', status: 'crashed', finished_at: NOW }),
    boardJob({
      id: 'restart-2',
      status: latestStatus,
      restarted_from: 'restart-1',
      finished_at: NOW,
    }),
  ];

  await withFakeBoardEnv(async ({ BraidBoard, container }) => {
    const { adapter } = makeAdapter(threadJobs('done'));
    const wb = BraidBoard.mountWorkbench(container, adapter);
    await flushMicrotasks();
    const strip = container.querySelector('[data-telemetry-strip="true"]');
    assert.ok(strip, 'the strip host is mounted');
    assert.equal(strip.hidden, true, 'settled old rounds never ghost into the strip');
    assert.equal(container.querySelector('[data-telemetry-needs-you="true"]'), null);
    wb.destroy();
  });

  for (const latestStatus of ['attention', 'error']) {
    await withFakeBoardEnv(async ({ BraidBoard, container }) => {
      const jobs = threadJobs(latestStatus);
      jobs[3].status = 'done'; // one thread settles, the other still needs you
      const { adapter } = makeAdapter(jobs);
      const wb = BraidBoard.mountWorkbench(container, adapter);
      await flushMicrotasks();
      const needsYou = container.querySelector('[data-telemetry-needs-you="true"]');
      assert.ok(needsYou, `${latestStatus}: the newest round is still surfaced`);
      assert.match(collectText(needsYou), /1/, `${latestStatus}: only the newest round counts`);
      wb.destroy();
    });
  }
});

test('a 1s tick rewrites the live clock and heartbeat age, pausing while hidden', async () => {
  await withFakeBoardEnv(async ({ BraidBoard, container, doc, timeouts }) => {
    const realNow = Date.now;
    let clock = Date.parse(NOW);
    Date.now = () => clock;
    try {
      const { adapter } = makeAdapter([boardJob()], {
        progress: {
          activities: [],
          touched_files: [],
          live_state: 'thinking',
          last_event_at: NOW,
        },
      });
      const wb = BraidBoard.mountWorkbench(container, adapter);
      await flushMicrotasks();

      const statusLabel = container.querySelector('.braid-live-head-status-label');
      const beatLabel = container.querySelector('.braid-live-heartbeat-label');
      assert.ok(statusLabel, 'the running process head carries the live state');
      assert.ok(beatLabel, 'the running process head carries a heartbeat chip');
      assert.equal(beatLabel.dataset.heartbeatAge, 'true');
      assert.doesNotMatch(statusLabel.textContent, /5/);
      assert.equal(beatLabel.classList.contains('is-warn'), false);

      const entry = tickTimer(timeouts);
      assert.ok(entry, 'a 1s interval is armed while the job runs');
      clock += 65_000;
      entry[1].cb();
      assert.match(statusLabel.textContent, /5/, 'the elapsed clock ticked in place');
      assert.match(beatLabel.textContent, /65/);
      assert.equal(beatLabel.classList.contains('is-warn'), true, '>= 60s is a warn heartbeat');

      doc.hidden = true;
      doc.emit('visibilitychange');
      assert.equal(tickTimer(timeouts), null, 'hiding the tab clears the interval');

      doc.hidden = false;
      doc.emit('visibilitychange');
      await flushMicrotasks();
      assert.ok(tickTimer(timeouts), 'revealing the tab re-arms the interval');

      // `ensureDetail` can settle the job in place: the next tick must stop the timer itself.
      adapter.fetchDetail = async (id) => ({
        ok: true,
        job_id: id,
        job: { ...boardJob(), status: 'done', finished_at: NOW },
        prompt: 'p',
        result_text: 'Answer.',
        timeline: { items: [{ kind: 'thinking', text: 'done' }], byte_offset: 20 },
        progress: { activities: [], touched_files: [] },
      });
      const poll = [...timeouts.entries()].find(([, item]) => !item.interval && item.ms === 1500);
      assert.ok(poll, 'the fallback live poll is armed without SSE');
      poll[1].cb();
      await flushMicrotasks();
      const settledTick = tickTimer(timeouts);
      assert.ok(settledTick, 'the interval is still armed until its next tick');
      settledTick[1].cb();
      assert.equal(tickTimer(timeouts), null, 'a job settled in place stops the tick');

      wb.destroy();
      assert.equal(tickTimer(timeouts), null, 'destroy clears the interval');
    } finally {
      Date.now = realNow;
    }
  });
});

test('the context watermark pill opens its ratio popover and handoff', async () => {
  await withFakeBoardEnv(async ({ BraidBoard, container }) => {
    const calm = makeAdapter([
      boardJob({
        status: 'done',
        finished_at: NOW,
        context_window: {
          used_tokens: 124_000,
          limit_tokens: 200_000,
          percent: 62,
          suggest_handoff: false,
        },
      }),
    ]);
    const calmWb = BraidBoard.mountWorkbench(container, calm.adapter);
    await flushMicrotasks();
    const row = container.querySelector('[data-metrics-row="true"]');
    assert.ok(row, 'the aside renders the watermark capsule');
    assert.equal(row.getAttribute('data-context-watermark'), 'true');
    assert.equal(row.classList.contains('is-high'), false);
    assert.match(
      collectText(row.querySelector('[data-metric-pill="context"]')),
      /62% · 124\.0k\/200\.0k/u
    );
    assert.equal(
      container.querySelector('[data-metric-popover="context"]'),
      null,
      'the ratio stays closed until the capsule is clicked'
    );
    calmWb.destroy();

    const high = makeAdapter([
      boardJob({
        status: 'done',
        finished_at: NOW,
        context_window: {
          used_tokens: 168_000,
          limit_tokens: 200_000,
          percent: 84,
          suggest_handoff: true,
        },
      }),
    ]);
    const highWb = BraidBoard.mountWorkbench(container, high.adapter);
    await flushMicrotasks();
    const highRow = container.querySelector('[data-metrics-row="true"]');
    assert.equal(highRow.getAttribute('data-context-watermark'), 'true');
    assert.equal(highRow.classList.contains('is-high'), true);
    const pill = highRow.querySelector('[data-metric-pill="context"]');
    pill.click();
    await flushMicrotasks();
    const pop = container.querySelector('[data-metric-popover="context"]');
    assert.ok(pop, 'clicking the capsule opens the ratio popover');
    assert.equal(
      container.querySelector('[data-metric-pill="context"]').getAttribute('aria-expanded'),
      'true'
    );
    assert.match(collectText(pop), /handoff/iu);
    const handoff = pop.querySelector('[data-action="context-handoff"]');
    assert.ok(handoff, 'a high watermark offers the one-click handoff');
    handoff.click();
    await flushMicrotasks();
    assert.ok(
      container.querySelector('[data-handoff-agent="codex"]'),
      'the click opens the inspector handoff menu'
    );
    highWb.destroy();
  });
});

test('a stalled stream shows separate transport and progress clocks', async (t) => {
  await withFakeBoardEnv(async ({ BraidBoard, container, timeouts }) => {
    let now = Date.parse(NOW);
    t.mock.method(Date, 'now', () => now);
    const job = boardJob({
      live_state: 'stalled',
      last_event_at: new Date(now - 2000).toISOString(),
      last_progress_at: new Date(now - 210_000).toISOString(),
    });
    const wb = BraidBoard.mountWorkbench(container, makeAdapter([job]).adapter);
    await flushMicrotasks();
    const notice = container.querySelector('[data-live-notice="stalled"]');
    assert.match(collectText(notice), /210/);
    assert.match(collectText(container.querySelector('.braid-live-heartbeat-label')), /2/);
    now += 1000;
    tickTimer(timeouts)[1].cb();
    assert.match(collectText(notice), /211/);
    wb.destroy();
  });
});

test('H03: an execution-bound stall offers evidence, not cancel-and-restart', async () => {
  await withFakeBoardEnv(async ({ BraidBoard, container }) => {
    const job = boardJob({
      stale_busy: true,
      worker_state: 'matched',
      trajectory_id: 'test-trajectory',
      execution_id: 'test-execution',
      recovery: {
        reasons: ['execution'],
        revision: 'initial',
        verification: 'none',
        delivery: 'none',
      },
    });
    const { adapter, calls } = makeAdapter([job], { recovery: { actions: {}, checked_at: NOW } });
    const wb = BraidBoard.mountWorkbench(container, adapter);
    try {
      await flushMicrotasks();
      const strip = container.querySelector('[data-live-notice="stalled"]');
      assert.ok(container.querySelector('[data-recovery-center="execution"]'));
      assert.equal(strip.querySelector('[data-action="stalled-cancel-retry"]'), null);
      assert.equal(strip.querySelector('[data-action="stalled-handoff"]'), null);
      strip.querySelector('[data-action="stalled-view-log"]').click();
      await flushMicrotasks();
      assert.equal(calls.cancel + calls.restart + calls.diff, 0);
    } finally {
      wb.destroy();
    }
  });
});

test('reconnecting, stalled and definite/unknown recovery notices stay distinct', async () => {
  await withFakeBoardEnv(async ({ BraidBoard, container }) => {
    const reconnecting = makeAdapter([boardJob()], {
      progress: { activities: [], touched_files: [], live_state: 'reconnecting' },
    });
    reconnecting.adapter.fetchDetail = async (id) => ({
      ok: true,
      job_id: id,
      job: { ...boardJob(), live_state: 'reconnecting', reconnect_attempt: 2 },
      prompt: 'p',
      result_text: 'Answer.',
      timeline: { items: [{ kind: 'thinking', text: 'retrying' }], byte_offset: 10 },
      progress: {
        activities: [],
        touched_files: [],
        live_state: 'reconnecting',
        reconnect_attempt: 2,
      },
    });
    const recWb = BraidBoard.mountWorkbench(container, reconnecting.adapter);
    await flushMicrotasks();
    const notice = container.querySelector('[data-live-notice="reconnecting"]');
    assert.ok(notice, 'a reconnect renders its own calm notice');
    assert.match(collectText(notice), /2/);
    assert.equal(container.querySelector('[data-live-notice="stalled"]'), null);
    recWb.destroy();

    const stalled = makeAdapter([boardJob({ stale_busy: true, heartbeat_age_seconds: 240 })]);
    const stalledWb = BraidBoard.mountWorkbench(container, stalled.adapter);
    await flushMicrotasks();
    const strip = container.querySelector('[data-live-notice="stalled"]');
    assert.ok(strip, 'a stale running job gets the intervention strip');
    assert.ok(strip.querySelector('[data-action="stalled-view-log"]'));
    assert.ok(strip.querySelector('[data-action="stalled-handoff"]'));
    const retryBtn = strip.querySelector('[data-action="stalled-cancel-retry"]');
    assert.ok(retryBtn);
    retryBtn.click();
    retryBtn.click();
    await flushMicrotasks();
    assert.equal(stalled.calls.cancel, 1, 'cancel runs once: a double click is ignored');
    assert.equal(stalled.calls.restart, 1);

    // A refused cancel must never fall through to restart: that would spawn a second worker.
    stalled.adapter.cancelJob = async () => {
      stalled.calls.cancel += 1;
      return { ok: false, error: 'cancel refused' };
    };
    container.querySelector('[data-action="stalled-cancel-retry"]').click();
    await flushMicrotasks();
    assert.equal(stalled.calls.cancel, 2);
    assert.equal(stalled.calls.restart, 1, 'no restart after a failed cancel');
    stalledWb.destroy();

    const definite = makeAdapter([
      boardJob({ status: 'error', finished_at: NOW, failure_certainty: 'definite' }),
    ]);
    const definiteWb = BraidBoard.mountWorkbench(container, definite.adapter);
    await flushMicrotasks();
    const definiteBox = container.querySelector('[data-failure-certainty="definite"]');
    assert.ok(definiteBox, 'a definite failure is tagged');
    assert.match(collectText(definiteBox), /workspace|工作区/u);
    const primary = container
      .querySelector('.braid-rec-actions')
      .children.find((node) => String(node.className).includes('is-primary'));
    assert.ok(primary, 'the definite rerun is the primary action');
    assert.equal(container.querySelector('[data-action="recovery-view-diff"]'), null);
    definiteWb.destroy();

    const unknown = makeAdapter([
      boardJob({ status: 'error', finished_at: NOW, failure_certainty: 'unknown' }),
    ]);
    const unknownWb = BraidBoard.mountWorkbench(container, unknown.adapter);
    await flushMicrotasks();
    const unknownBox = container.querySelector('[data-failure-certainty="unknown"]');
    assert.ok(unknownBox, 'an unknown failure is tagged');
    assert.match(collectText(unknownBox), /Diff/u);
    const viewDiff = container.querySelector('[data-action="recovery-view-diff"]');
    assert.ok(viewDiff, 'the unknown card offers the inline diff check');
    viewDiff.click();
    await flushMicrotasks();
    assert.equal(unknown.calls.diff > 0, true, 'the diff tab loads on demand');
    unknownWb.destroy();
  });
});

test('the aside reports reinject/callback receipts and patches callbacks', async () => {
  await withFakeBoardEnv(async ({ BraidBoard, container }) => {
    const { adapter } = makeAdapter([
      boardJob({
        status: 'done',
        finished_at: NOW,
        report_reinject: { status: 'delivered', target_session: 'sess-a' },
        callback_receipts: { count: 2, delivered: 2, failed: 0, status: 'delivered' },
      }),
    ]);
    const wb = BraidBoard.mountWorkbench(container, adapter);
    await flushMicrotasks();
    assert.ok(container.querySelector('[data-reinject-status="delivered"]'));
    assert.ok(container.querySelector('[data-callback-status="delivered"]'));
    assert.equal(container.querySelector('[data-setting-input="callback-webhook"]'), null);
    wb.destroy();

    const dropped = makeAdapter([
      boardJob({
        status: 'done',
        finished_at: NOW,
        report_reinject: { status: 'dropped', reason: 'no_session' },
        callback_receipts: { count: 2, delivered: 1, failed: 1, status: 'partial' },
      }),
    ]);
    const droppedWb = BraidBoard.mountWorkbench(container, dropped.adapter);
    await flushMicrotasks();
    const droppedRow = container.querySelector('[data-reinject-status="dropped"]');
    assert.ok(droppedRow);
    assert.match(collectText(droppedRow), /no_session/u);
    assert.ok(container.querySelector('[data-callback-status="partial"]'));
    droppedWb.destroy();

    // The runtime tab is the only place the callback settings are built: lazyInit stays intact.
    const settings = makeAdapter(
      [boardJob({ status: 'done', finished_at: NOW })],
      {},
      {
        config: {
          ui: {},
          callbacks: { webhookUrl: 'https://old.example/hook', command: 'echo hi' },
        },
      }
    );
    const settingsWb = BraidBoard.mountWorkbench(container, settings.adapter);
    await flushMicrotasks();
    assert.equal(container.querySelector('[data-setting-input="callback-webhook"]'), null);
    container.querySelector('[data-wb-nav="settings"]').click();
    await flushMicrotasks();
    container.querySelector('[data-settings-tab="runtime"]').click();
    await flushMicrotasks();

    const webhook = container.querySelector('[data-setting-input="callback-webhook"]');
    const command = container.querySelector('[data-setting-input="callback-command"]');
    assert.ok(webhook, 'the runtime tab renders the webhook field');
    assert.ok(command, 'the runtime tab renders the local command field');
    assert.equal(webhook.value, 'https://old.example/hook');

    webhook.value = 'https://new.example/hook';
    webhook.emit('change');
    await flushMicrotasks();
    assert.deepEqual(settings.calls.patches.at(-1), {
      callbacks: { webhookUrl: 'https://new.example/hook' },
    });

    const cleared = container.querySelector('[data-setting-input="callback-webhook"]');
    cleared.value = '   ';
    cleared.emit('change');
    await flushMicrotasks();
    assert.deepEqual(settings.calls.patches.at(-1), { callbacks: { webhookUrl: null } });

    const cmd = container.querySelector('[data-setting-input="callback-command"]');
    cmd.value = '';
    cmd.emit('change');
    await flushMicrotasks();
    assert.deepEqual(
      settings.calls.patches.at(-1),
      { callbacks: { command: null } },
      'a cleared command sends null, never an empty string'
    );

    container.querySelector('[data-setting-toggle="dsh-report-reinject"]').click();
    await flushMicrotasks();
    assert.deepEqual(settings.calls.patches.at(-1), { dshReportReinject: true });
    settingsWb.destroy();
  });
});

// Slice 3C: a detected loop is advisory. It reuses the stalled strip (zero new CSS) and clears
// itself as soon as effective progress arrives; nothing is canceled or force-failed.
test('a loop notice reuses the stalled strip and clears in place', async () => {
  await withFakeBoardEnv(async ({ BraidBoard, container, timeouts }) => {
    const notice = { pattern: 'repeated_error', count: 3, tool: 'bash', detected_at: NOW };
    const { adapter, calls } = makeAdapter([boardJob({ stuck_notice: notice })], {
      progress: {
        activities: [],
        touched_files: [],
        live_state: 'thinking',
        stuck_notice: notice,
      },
    });
    const wb = BraidBoard.mountWorkbench(container, adapter);
    await flushMicrotasks();

    const strip = container.querySelector('[data-live-notice="stuck"]');
    assert.ok(strip, 'a detected loop renders the house intervention strip');
    assert.ok(strip.classList.contains('is-stalled'), 'zero new CSS: the stalled tone is reused');
    assert.equal(container.querySelector('[data-live-notice="stalled"]'), null);
    assert.match(collectText(strip), /bash/);
    assert.match(collectText(strip), /3/);
    assert.ok(strip.querySelector('[data-action="stalled-view-log"]'));
    assert.ok(strip.querySelector('[data-action="stalled-cancel-retry"]'));

    // Real progress clears the notice: the next detail poll drops the strip in place.
    adapter.fetchDetail = async (id) => ({
      ok: true,
      job_id: id,
      job: boardJob({ stuck_notice: null }),
      prompt: 'Stream a long task',
      result_text: 'Answer.',
      timeline: { items: [{ kind: 'thinking', text: 'moving on' }], byte_offset: 20 },
      progress: { activities: [], touched_files: [], live_state: 'thinking' },
    });
    const poll = [...timeouts.entries()].find(([, item]) => !item.interval && item.ms === 1500);
    assert.ok(poll, 'the live detail poll is armed');
    poll[1].cb();
    await flushMicrotasks();
    assert.equal(container.querySelector('[data-live-notice="stuck"]'), null);
    assert.equal(calls.cancel, 0, 'an advisory notice never cancels a running job');
    assert.equal(calls.restart, 0);
    wb.destroy();
  });
});

// A settled job keeps its last progress snapshot, so a loop notice can linger there: it must never
// render the stuck strip (or its cancel/retry buttons) once done, failed or canceled.
test('a settled job never renders the stuck strip from a lingering notice', async () => {
  const notice = { pattern: 'repeated_error', count: 3, tool: 'bash', detected_at: NOW };
  for (const status of ['done', 'error', 'canceled']) {
    await withFakeBoardEnv(async ({ BraidBoard, container }) => {
      const { adapter } = makeAdapter(
        [boardJob({ status, finished_at: NOW, stuck_notice: notice })],
        {
          progress: {
            activities: [],
            touched_files: [],
            live_state: status,
            stuck_notice: notice,
          },
        }
      );
      const wb = BraidBoard.mountWorkbench(container, adapter);
      await flushMicrotasks();
      assert.equal(
        container.querySelector('[data-live-notice="stuck"]'),
        null,
        `${status}: a settled job keeps no loop strip`
      );
      wb.destroy();
    });
  }
});

// Slice 4A: the card capsule names the tool family, never the raw tool call or its JSON payload.
test('the card capsule maps tool families and hides raw tool names and payloads', async () => {
  const cases = [
    ['read_file', '查阅代码中', 'read'],
    ['grep', '检索代码中', 'search'],
    ['apply_edits', '编辑代码中', 'edit'],
    ['job_output', '执行命令中', 'exec'],
    ['run_checks', '运行测试中', 'checks'],
    ['todos', '调用工具中', 'other'],
  ];
  for (const [name, expected, label] of cases) {
    await withFakeBoardEnv(async ({ BraidBoard, container }) => {
      const raw = '{"job_id":"job-1","cmd":"npm test"}';
      const job = boardJob({
        active_tool: { name, summary: raw },
        live_state: 'tool_running',
      });
      const board = BraidBoard.mount(container, makeAdapter([job], {}, {}).adapter);
      await flushMicrotasks();
      const badge = container.querySelector('.braid-live-state-badge');
      assert.ok(badge, `${label}: the running card renders a capsule`);
      assert.equal(collectText(badge), expected);
      assert.doesNotMatch(collectText(badge), /[{}]|"job_id"|job_output/u);
      assert.match(
        badge.title,
        new RegExp(name, 'u'),
        'the raw tool name only lives in the tooltip'
      );
      assert.match(badge.title, /npm test/u, 'the raw summary only lives in the tooltip');
      board.destroy();
    });
  }
});

// Slice 4A: thinking / responding / stalled / loop notices get their own clean capsule text.
test('the card capsule names clean process states, including a loop notice', async () => {
  const cases = [
    ['thinking', '思考中', {}],
    ['responding', '生成回复中', {}],
    ['stalled', '疑似停滞', {}],
    ['thinking', '疑似循环', { stuck_notice: { pattern: 'repeated_error', count: 3 } }],
  ];
  for (const [state, expected, extra] of cases) {
    await withFakeBoardEnv(async ({ BraidBoard, container }) => {
      const job = boardJob({ live_state: state, ...extra });
      const board = BraidBoard.mount(container, makeAdapter([job], {}, {}).adapter);
      await flushMicrotasks();
      const badge = container.querySelector('.braid-live-state-badge');
      assert.ok(badge, `${state}: the running card renders a capsule`);
      assert.equal(collectText(badge), expected);
      assert.doesNotMatch(collectText(badge), /[{}]|"job_id"|job_output/u);
      board.destroy();
    });
  }
});

// Slice 4A: the right-sidebar attention pill reveals the first needs-you card in place.
test('the attention pill flashes the first needs-you card instead of jumping away', async () => {
  await withFakeBoardEnv(async ({ BraidBoard, container }) => {
    const jobs = [
      boardJob({ id: 'job-needs', status: 'attention', prompt_preview: 'Needs a human' }),
      boardJob({ id: 'job-run', status: 'running', prompt_preview: 'Still running' }),
    ];
    const board = BraidBoard.mount(container, makeAdapter(jobs, {}, {}).adapter);
    await flushMicrotasks();
    const pill = container.querySelector('[data-telemetry-needs-you="true"]');
    assert.ok(pill, 'the strip reports the needs-you count');
    pill.click();
    const flashed = container.querySelector('.braid-task-card.is-needs-you-flash');
    assert.ok(flashed, 'the first needs-you card is flashed in this sidebar');
    assert.match(collectText(flashed), /Needs a human/u);
    assert.equal(
      container.querySelector('[data-telemetry-needs-you="true"]'),
      pill,
      'the click never navigates away from this sidebar'
    );
    board.destroy();
  });
});
