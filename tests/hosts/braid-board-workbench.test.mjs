import test from 'node:test';
import assert from 'node:assert/strict';
import { buildSessionTree } from '../../src/session-tree.mjs';
import { collectText, flushMicrotasks, withFakeBoardEnv } from '../helpers/fake-dom.mjs';

const ALL_ENABLED = { agy: true, codex: true, claude: true, dsh: true, grok: true, flow: true };

function buildWorkbenchJobs() {
  return [
    {
      id: 'agy-p2-1',
      target: 'agy',
      status: 'done',
      model: 'gemini-4-neon',
      effort: 'low',
      branch: 'main',
      readonly: true,
      conversation_id: 'conv-full-uuid-9876543210',
      caller_host: 'agy',
      caller_session_id: 'sess-alpha',
      caller_session_title: 'Braid 委派任务功能优化',
      caller_match: true,
      elapsed_ms: 12000,
      started_at: '2026-12-04T10:00:00Z',
      prompt_preview: 'Audit architecture and diff',
      workspace_delta_count: 1,
      continued_from: 'agy-p2-0',
      usage: { input_tokens: 1200, output_tokens: 340 },
    },
    {
      id: 'agy-p2-0',
      target: 'agy',
      status: 'done',
      model: 'gemini-4-neon',
      caller_host: 'agy',
      caller_session_id: 'sess-alpha',
      started_at: '2026-12-04T09:50:00Z',
      prompt_preview: 'Initial turn superseded by agy-p2-1',
    },
    {
      id: 'codex-p2-2',
      target: 'codex',
      status: 'error',
      model: 'gpt-6.2-sol',
      reason: 'timed out waiting for worker',
      started_at: '2026-12-04T09:00:00Z',
      prompt_preview: 'Fix broken worker',
    },
  ];
}

function buildFixtureTrajectories(deletedTrajectories) {
  const list = [
    {
      id: 'traj-1',
      workspace_root: '/repo/braid',
      workspace_exists: true,
      is_active: true,
      can_delete: false,
      delete_block_reason: 'active_workspace',
      total: 3,
      bytes: 2048,
    },
  ];
  if (!deletedTrajectories.includes('traj-ghost-empty')) {
    list.push({
      id: 'traj-ghost-empty',
      workspace_root: '/repo/braid',
      workspace_exists: false,
      is_active: false,
      can_delete: true,
      delete_block_reason: null,
      total: 0,
      bytes: 413,
    });
  }
  return list;
}

function buildFixtureDetail(jobs, id) {
  return {
    ok: true,
    job_id: id,
    job: jobs.find((x) => x.id === id) || jobs[0],
    prompt: 'Inspect the repository carefully',
    has_envelope: false,
    envelope: '',
    workspace_delta: ['M  src/demo.mjs'],
    flow_trace: {
      flow_name: 'review',
      total_ms: 12000,
      steps: [
        {
          stage: 'plan',
          target: 'agy',
          model: 'gemini-4-carbon',
          status: 'done',
          offset_ms: 0,
          duration_ms: 5000,
          job_id: 'agy-p2-1',
        },
      ],
    },
    diagnostics: { recovery: { hint: 'Retry or switch target' } },
    progress: {
      activities: [
        { tool: 'read_file', detail: 'a.mjs' },
        { tool: 'grep_search', detail: 'foo' },
        { tool: 'read_file', detail: 'b.mjs' },
        { tool: 'edit_file', detail: 'src/demo.mjs' },
      ],
      touched_files: ['src/demo.mjs'],
    },
    result_text:
      '### Done\n以下基于 `https://github.com/org/repo`（默认分支 `main`）与 ' +
      '[`adapter.mjs`](https://example.com) 核查完成。',
    result_truncated: false,
  };
}

function createWorkbenchFixture() {
  const state = {
    patches: [],
    deletedBatches: [],
    deletedTrajectories: [],
    prefilled: [],
    doctorRuns: 0,
    diffCalls: 0,
  };
  const jobs = buildWorkbenchJobs();
  const baseCfg = {
    permissions: 'unrestricted',
    defaultReadonly: false,
    timeouts: { send: '60m', ask: '2m' },
    maxRetainedJobs: 50,
    ui: { groupThreads: true, notifyOnFinish: false, soundOnFinish: 'off' },
  };
  const adapter = {
    host: 'agy',
    prefillInput: (text) => state.prefilled.push(text),
    fetchBoard: async () => ({
      workspace: '/repo/braid',
      trajectory_id: 'traj-1',
      jobs,
      session_titles: {},
      session_tree: buildSessionTree(jobs),
    }),
    fetchDetail: async (id) => buildFixtureDetail(jobs, id),
    fetchDiff: async (id) => {
      state.diffCalls += 1;
      if (id === 'agy-p2-1') {
        return {
          ok: true,
          is_git: true,
          files: [],
          totals: { files: 0, added: 0, removed: 0 },
          diff: '',
        };
      }
      return {
        ok: true,
        is_git: true,
        files: ['src/demo.mjs'],
        totals: { files: 1, added: 1, removed: 1 },
        diff:
          'diff --git a/src/demo.mjs b/src/demo.mjs\n' +
          '--- a/src/demo.mjs\n+++ b/src/demo.mjs\n@@ -1 +1 @@\n-old\n+new\n',
      };
    },
    listModels: async () => ({
      ok: true,
      targets: {
        agy: {
          models: [{ id: 'gemini-4-neon', label: 'Gemini 4 Neon', efforts: ['low', 'high'] }],
        },
      },
      defaults: { agy: { model: 'gemini-4-neon', effort: 'low' } },
    }),
    getSettings: async () => ({
      ok: true,
      config: baseCfg,
      config_path: '/home/.braid/config.json',
      enabled_agents: ALL_ENABLED,
      targets: { agy: { installed: true, version: '1.8.0', binary: '/usr/bin/agy' } },
    }),
    patchSettings: async (patch) => {
      state.patches.push(patch);
      return { ok: true, config: Object.assign({}, baseCfg, patch), enabled_agents: ALL_ENABLED };
    },
    runDoctor: async () => {
      state.doctorRuns += 1;
      return {
        ok: true,
        targets: { agy: { installed: true, version: '1.8.0', binary: '/usr/bin/agy' } },
        contracts: { agy: { ok: true, verified_flags: 9 } },
      };
    },
    listTrajectories: async () => ({
      ok: true,
      session_titles: { 'sess-alpha': 'Braid 委派任务功能优化' },
      trajectories: buildFixtureTrajectories(state.deletedTrajectories).map((item) =>
        item.is_active ? { ...item, total: jobs.length } : item
      ),
    }),
    deleteTrajectory: async (opts) => {
      state.deletedTrajectories.push(opts.trajectoryId);
      return { ok: true, deleted: true, id: opts.trajectoryId };
    },
    fetchTrajectoryJobs: async (id) => ({
      ok: true,
      jobs:
        id === 'traj-1'
          ? jobs.map((job) => ({
              trajectory_id: id,
              execution_id: `exec-${job.id}`,
              recovery: { revision: `rev-${job.id}`, reasons: [] },
              ...job,
            }))
          : [],
      session_titles: { 'sess-alpha': 'Braid 委派任务功能优化' },
    }),
    deleteJobs: async (opts) => {
      state.deletedBatches.push(opts);
      const deleted = jobs.filter((job) => opts.ids.includes(job.id)).map((job) => job.id);
      jobs.splice(0, jobs.length, ...jobs.filter((job) => !deleted.includes(job.id)));
      return { ok: true, deleted };
    },
  };
  return { adapter, jobs, state };
}

test('BraidBoard mountSettings renders 3 dense tabs, sessions delete, and palettes', async () => {
  await withFakeBoardEnv(async ({ BraidBoard, container }) => {
    const { adapter, state } = createWorkbenchFixture();
    const setInst = BraidBoard.mountSettings(container, adapter);
    await flushMicrotasks();
    assert.equal(container.querySelectorAll('.braid-set-tab').length, 3);
    assert.ok(container.querySelector('[data-model-slot="agy"]'));
    container.querySelector('.braid-set-cta').click();
    await flushMicrotasks();
    assert.equal(state.doctorRuns, 1);

    container.querySelector('.braid-set-tab[data-settings-tab="sessions"]').click();
    await flushMicrotasks();
    await flushMicrotasks();
    const sessGroup = container.querySelector('[data-session-group="sess-alpha"]');
    assert.ok(sessGroup);
    assert.match(collectText(sessGroup), /Braid 委派任务功能优化/);
    assert.equal(container.querySelector('[data-delete-trajectory="traj-1"]').disabled, true);
    const ghostDelBtn = container.querySelector('[data-delete-trajectory="traj-ghost-empty"]');
    assert.ok(ghostDelBtn);
    assert.equal(ghostDelBtn.disabled, false);
    ghostDelBtn.click();
    container.querySelector('[data-delete-trajectory="traj-ghost-empty"]').click();
    await flushMicrotasks();
    assert.deepEqual(state.deletedTrajectories, ['traj-ghost-empty']);
    assert.equal(container.querySelector('[data-project-id="traj-ghost-empty"]'), null);

    container.querySelector('.braid-set-job-row').children.at(-1).click();
    const confirmedRow = container.querySelector('.braid-set-job-row');
    assert.match(collectText(confirmedRow), /确认删除/u);
    confirmedRow.children.at(-1).click();
    await flushMicrotasks();
    assert.deepEqual(state.deletedBatches[0].ids, ['agy-p2-1']);
    assert.equal(state.deletedBatches[0].executionId, 'exec-agy-p2-1');
    assert.equal(state.deletedBatches[0].recoveryRevision, 'rev-agy-p2-1');
    assert.equal(container.querySelector('[data-job-id="agy-p2-1"]'), null);

    container.querySelector('[data-delete-session="sess-alpha"]').click();
    assert.match(
      collectText(container.querySelector('[data-delete-session="sess-alpha"]')),
      /确认删除/u
    );
    container.querySelector('[data-delete-session="sess-alpha"]').click();
    await flushMicrotasks();
    assert.deepEqual(state.deletedBatches[1].ids, ['agy-p2-0']);
    assert.equal(container.querySelector('[data-session-group="sess-alpha"]'), null);

    container.querySelector('.braid-set-tab[data-settings-tab="runtime"]').click();
    container.querySelector('.braid-set-radio-card[data-security-mode="readonly"]').click();
    await flushMicrotasks();
    assert.deepEqual(state.patches[0], { defaultReadonly: true });
    container.querySelector('[data-sound-mode="soft"]').click();
    await flushMicrotasks();
    assert.deepEqual(state.patches[1], { ui: { soundOnFinish: 'soft' } });
    assert.equal(container.querySelectorAll('[data-palette-id]').length, 6);
    assert.equal(container.querySelectorAll('[data-theme-mode]').length, 3);
    container.querySelector('[data-palette-id="parchment"]').click();
    await flushMicrotasks();
    assert.deepEqual(state.patches[2], { ui: { palette: 'parchment' } });
    assert.equal(container.querySelector('.braid-set-form-foot'), null);
    const sendToInp = container.querySelector('[data-setting-input="timeout-send"]');
    assert.ok(sendToInp);
    sendToInp.value = '45m';
    sendToInp.emit('change');
    await flushMicrotasks();
    assert.deepEqual(state.patches[3], { timeouts: { send: '45m' } });
    container.querySelector('[data-response-language="zh"]').click();
    await flushMicrotasks();
    assert.deepEqual(state.patches[4], { ui: { responseLanguage: 'zh' } });
    setInst.destroy();
  });
});

test('runtime fields save independently and keep localized errors until corrected', async () => {
  await withFakeBoardEnv(async ({ BraidBoard, container }) => {
    const { adapter } = createWorkbenchFixture();
    const config = { timeouts: { send: 'none', ask: '2m' }, maxRetainedDays: 5 };
    const patches = [];
    adapter.getSettings = async () => ({ ok: true, config, targets: {} });
    adapter.patchSettings = async (patch) => {
      patches.push(patch);
      if (patch.timeouts?.send === 'invalid-time') throw new Error('invalid timeouts.send');
      if (patch.timeouts?.ask === 'none') return { ok: false, error: 'invalid timeouts.ask' };
      if (patch.timeouts) Object.assign(config.timeouts, patch.timeouts);
      else Object.assign(config, patch);
      return { ok: true, config };
    };
    const settings = BraidBoard.mountSettings(container, adapter, { initialTab: 'runtime' });
    await flushMicrotasks();
    const field = (key) => container.querySelector(`[data-setting-input="${key}"]`);
    const edit = (key, value) => {
      const input = field(key);
      input.value = value;
      input.emit('change');
      input.emit('blur');
    };
    edit('timeout-send', 'invalid-time');
    edit('timeout-ask', '7m');
    edit('max-retained-days', '0');
    await flushMicrotasks();
    assert.deepEqual(patches, [
      { timeouts: { send: 'invalid-time' } },
      { timeouts: { ask: '7m' } },
      { maxRetainedDays: 0 },
    ]);
    container.querySelector('[data-settings-tab="agents"]').click();
    container.querySelector('[data-settings-tab="runtime"]').click();
    await flushMicrotasks();
    assert.equal(field('timeout-ask').value, '7m');
    assert.equal(field('max-retained-days').value, '0');
    assert.equal(field('timeout-send').value, 'invalid-time');
    assert.equal(field('timeout-send').getAttribute('aria-invalid'), 'true');
    const error = container.querySelector('.braid-set-field-error');
    assert.equal(field('timeout-send').getAttribute('aria-describedby'), error.id);
    assert.match(collectText(error), /未保存/u);
    const beforeRevert = field('timeout-send');
    edit('timeout-send', 'none');
    assert.equal(field('timeout-send'), beforeRevert);
    assert.equal(container.querySelector('.braid-set-field-error'), null);
    settings.destroy();

    localStorage.setItem('braid-board-lang', 'en');
    const reopened = BraidBoard.mountSettings(container, adapter, { initialTab: 'runtime' });
    await flushMicrotasks();
    assert.equal(field('timeout-ask').value, '7m');
    edit('timeout-ask', 'none');
    await flushMicrotasks();
    assert.match(collectText(container.querySelector('.braid-set-field-error')), /Not saved/u);
    edit('timeout-ask', '3m');
    await flushMicrotasks();
    assert.equal(container.querySelector('.braid-set-field-error'), null);
    assert.deepEqual(config.timeouts, { send: 'none', ask: '3m' });
    reopened.destroy();
  });
});

test('BraidBoard mountWorkbench renders session tree, diff, recovery & waterfall', async () => {
  await withFakeBoardEnv(async ({ BraidBoard, doc, container }) => {
    const { adapter, state } = createWorkbenchFixture();
    const wbInst = BraidBoard.mountWorkbench(container, adapter);
    await flushMicrotasks();
    assert.ok(container.querySelector('[data-wb-nav="completed"]'));
    assert.ok(container.querySelector('[data-wb-nav="ledger"]'));
    // Fixture has 1 error job (needs_you) and 1 done job (completed), so auto-land picks needs_you;
    // switching to completed exposes the finished agy:sess-alpha task cleanly.
    assert.equal(container.querySelectorAll('.braid-wb-card').length, 1);
    container.querySelector('[data-wb-nav="completed"]').click();
    await flushMicrotasks();
    assert.ok(container.querySelector('[data-parent-session="agy:sess-alpha"]'));
    assert.equal(container.querySelectorAll('.braid-wb-card').length, 1);
    const mdWrap = container.querySelector('.braid-ins-md');
    const mdPara = mdWrap && mdWrap.querySelector('.braid-md-p');
    assert.ok(mdPara);
    assert.equal(
      collectText(mdPara),
      '以下基于 https://github.com/org/repo（默认分支 main）与 adapter.mjs 核查完成。'
    );
    assert.equal(mdPara.children[0].textContent, '以下基于 ');
    assert.equal(mdPara.children[1].tagName, 'code');
    container.querySelector('[data-copy-session="true"]').click();
    await flushMicrotasks();
    assert.equal(doc.copied.at(-1), 'conv-full-uuid-9876543210');

    container.querySelector('[data-ins-tab="diff"]').click();
    await flushMicrotasks();
    assert.match(collectText(container.querySelector('.braid-ins-diff')), /Read-only|只读/);

    container.querySelector('[data-wb-nav="needs_you"]').click();
    await flushMicrotasks();
    assert.equal(container.querySelectorAll('.braid-wb-card').length, 1);
    container.querySelector('.braid-wb-card').click();
    await flushMicrotasks();

    container.querySelector('[data-action="switch-agent"]').click();
    container.querySelector('[data-retry-agent="agy"]').click();
    assert.match(state.prefilled[0], /^braid handoff codex-p2-2 --to agy$/);

    assert.equal(container.querySelector('[data-ins-tab="flow"]'), null);
    container.querySelector('[data-ins-tab="diff"]').click();
    await flushMicrotasks();
    assert.equal(state.diffCalls, 2);
    assert.equal(container.querySelectorAll('.braid-diff-file').length, 1);
    container.querySelector('[data-ins-tab="trace"]').click();
    assert.equal(container.querySelectorAll('.braid-trace-burst').length, 1);
    assert.equal(container.querySelectorAll('.braid-trace-row').length, 1);
    wbInst.destroy();
  });
});

test('BraidBoard openInspector modal closes cleanly on Escape', async () => {
  await withFakeBoardEnv(async ({ BraidBoard, doc }) => {
    const { adapter, jobs } = createWorkbenchFixture();
    const modal = BraidBoard.openInspector({ job: jobs[0], adapter });
    await flushMicrotasks();
    assert.equal(doc.body.querySelectorAll('.braid-modal-overlay').length, 1);
    doc.emit('keydown', { key: 'Escape' });
    assert.equal(doc.body.querySelectorAll('.braid-modal-overlay').length, 0);
    assert.ok(modal);
  });
});

test('BUG-07 board refreshes keep the focused follow-up input alive', async () => {
  await withFakeBoardEnv(async ({ BraidBoard, doc, container, timeouts }) => {
    const { adapter, jobs } = createWorkbenchFixture();
    adapter.continueJob = async () => ({ ok: true, job_id: 'agy-p2-2' });
    const wb = BraidBoard.mountWorkbench(container, adapter);
    await flushMicrotasks();
    container.querySelector('[data-wb-nav="completed"]').click();
    await flushMicrotasks();
    container.querySelector('.braid-wb-card').click();
    await flushMicrotasks();
    const input = container.querySelector('.braid-followup-input');
    assert.ok(input, 'done job with conversation_id renders the follow-up input');
    doc.activeElement = input;
    input.value = 'follow up on this';
    input.emit('input');
    const selected = jobs.find((job) => job.id === 'agy-p2-1');
    for (let i = 0; i < 3; i += 1) {
      const next = { ...selected, last_event_at: `2026-12-04T11:0${i}:00Z` };
      adapter.fetchBoard = async () => ({
        workspace: '/repo/braid',
        trajectory_id: 'traj-1',
        jobs: jobs.map((job) => (job.id === next.id ? next : job)),
      });
      await wb.refresh();
      await flushMicrotasks();
    }
    assert.equal(container.querySelector('.braid-followup-input'), input);
    assert.equal(doc.activeElement, input);
    doc.activeElement = null;
    container.querySelector('.braid-ins').emit('focusout');
    for (const [id, entry] of [...timeouts]) {
      if (entry.ms === 0) {
        timeouts.delete(id);
        entry.cb();
      }
    }
    await flushMicrotasks();
    assert.notEqual(container.querySelector('.braid-followup-input'), input);
    wb.destroy();
  });
});

test('BUG-07 openInspector keeps polling a running task detail', async () => {
  await withFakeBoardEnv(async ({ BraidBoard, doc, timeouts }) => {
    const { adapter, jobs } = createWorkbenchFixture();
    const running = Object.assign({}, jobs[0], {
      id: 'live-1',
      status: 'running',
      finished_at: null,
    });
    let calls = 0;
    adapter.fetchDetail = async (id) => {
      calls += 1;
      const detail = buildFixtureDetail([running], id);
      detail.progress.activities =
        calls === 1
          ? [{ tool: 'read_file', detail: 'first-step.mjs' }]
          : [
              { tool: 'read_file', detail: 'first-step.mjs' },
              { tool: 'edit_file', detail: 'second-step.mjs' },
            ];
      return detail;
    };
    BraidBoard.openInspector({ job: running, adapter });
    await flushMicrotasks();
    assert.equal(calls, 1);
    const overlay = doc.body.querySelector('.braid-modal-overlay');
    assert.ok(overlay);
    overlay.querySelector('[data-ins-tab="trace"]').click();
    await flushMicrotasks();
    assert.match(collectText(overlay), /first-step\.mjs/u);
    const timer = [...timeouts.values()].find((entry) => entry.ms === 1500);
    assert.ok(timer, 'live poll timer armed for a running task');
    timer.cb();
    await flushMicrotasks();
    assert.equal(calls, 2, 'poll re-fetches despite an unchanged content stamp');
    overlay.querySelector('[data-ins-tab="trace"]').click();
    await flushMicrotasks();
    assert.match(collectText(overlay), /second-step\.mjs/u);
    doc.emit('keydown', { key: 'Escape' });
  });
});

test('BUG-15 a hidden workbench container releases polling and SSE', async () => {
  await withFakeBoardEnv(async ({ BraidBoard, doc, container, timeouts }) => {
    const fixture = createWorkbenchFixture();
    let boardCalls = 0;
    let subscriptions = 0;
    let closed = 0;
    const adapter = Object.assign({}, fixture.adapter, {
      fetchBoard: async () => {
        boardCalls += 1;
        return { workspace: '/repo/braid', jobs: fixture.jobs, session_titles: {} };
      },
      subscribeEvents: (onChange, onStatus) => {
        subscriptions += 1;
        if (typeof onStatus === 'function') onStatus(true);
        return () => {
          closed += 1;
        };
      },
    });
    const ctrl = BraidBoard.mountWorkbench(container, adapter);
    await flushMicrotasks();
    const initialCalls = boardCalls;
    assert.equal(subscriptions, 1);

    container.rects = [];
    doc.emit('visibilitychange');
    const graceTimers = [...timeouts.values()].filter((t) => t.ms === 2000 && !t.interval);
    assert.equal(graceTimers.length, 1, 'hiding the container must schedule one SSE release');
    graceTimers[0].cb();
    await flushMicrotasks();
    assert.equal(closed, 1, 'a hidden container must drop its SSE stream');
    assert.equal(boardCalls, initialCalls, 'a hidden container must not keep refreshing');

    container.rects = [{ width: 320, height: 600 }];
    doc.emit('visibilitychange');
    await flushMicrotasks();
    assert.equal(subscriptions, 2, 'becoming visible must reconnect SSE');
    assert.ok(boardCalls > initialCalls, 'becoming visible must refresh once');
    ctrl.destroy();
  });
});

test('BUG-16 IME composition keeps the search input and its caret', async () => {
  await withFakeBoardEnv(async ({ BraidBoard, container }) => {
    const fixture = createWorkbenchFixture();
    const ctrl = BraidBoard.mountWorkbench(container, fixture.adapter);
    await flushMicrotasks();
    const input = container.querySelector('input.braid-wb-search');
    assert.ok(input, 'workbench search input must exist');

    input.value = 'b';
    input.selectionStart = 1;
    input.selectionEnd = 1;
    input.emit('compositionstart');
    input.value = 'braid';
    input.selectionStart = 2;
    input.selectionEnd = 2;
    input.emit('input', { target: input });
    assert.equal(
      container.querySelector('input.braid-wb-search'),
      input,
      'mid-IME input must not re-render'
    );
    assert.equal(input.selectionStart, 2, 'mid-IME caret must stay put');

    input.emit('compositionend', { target: input });
    await flushMicrotasks();
    const next = container.querySelector('input.braid-wb-search');
    assert.ok(next);
    assert.equal(next.value, 'braid', 'the committed text must survive the re-render');
    ctrl.destroy();
  });
});

test('BUG-21 degraded diff review escapes the annotation for the CLI command', async () => {
  await withFakeBoardEnv(async ({ BraidBoard, container }) => {
    const { adapter, state } = createWorkbenchFixture();
    const ctrl = BraidBoard.mountWorkbench(container, adapter);
    await flushMicrotasks();
    // The needs_you job carries the fixture's real diff (the completed one is read-only).
    container.querySelector('.braid-wb-card').click();
    await flushMicrotasks();
    container.querySelector('[data-ins-tab="diff"]').click();
    await flushMicrotasks();
    const gutter = container.querySelector('[data-diff-comment-line]');
    assert.ok(gutter, 'fixture diff must expose annotatable lines');
    gutter.click();
    await flushMicrotasks();
    const ta = container.querySelector('textarea.braid-diff-comment-ta');
    assert.ok(ta);
    ta.value = 'see `whoami` and $HOME \\ path\nsecond line';
    ta.emit('input', { target: ta });
    const actions = container.querySelector('.braid-diff-comment-actions');
    assert.ok(actions);
    const save = actions.querySelector('.braid-ins-btn.is-primary');
    assert.ok(save);
    save.click();
    await flushMicrotasks();
    const send = container.querySelector('[data-action="send-diff-review"]');
    assert.ok(send);
    send.click();
    await flushMicrotasks();

    const cmd = state.prefilled.at(-1);
    assert.ok(cmd && cmd.startsWith('braid continue --id '), cmd);
    assert.ok(cmd.includes('\\`whoami\\`'), cmd);
    assert.ok(cmd.includes('\\$HOME'), cmd);
    assert.ok(!cmd.includes('`whoami`'), cmd);
    assert.ok(!/\n/u.test(cmd), 'newlines must be folded into the one-line command');
    assert.ok(cmd.endsWith('"'));
    ctrl.destroy();
  });
});

function unifiedDiff(relPath, before, after) {
  return (
    `diff --git a/${relPath} b/${relPath}\n` +
    `--- a/${relPath}\n+++ b/${relPath}\n@@ -1 +1 @@\n-${before}\n+${after}\n`
  );
}

function modeDiff(mode) {
  if (mode === 'branch') {
    return {
      ok: true,
      is_git: true,
      diff_mode: 'branch',
      base_ref: 'origin/main',
      merge_base: 'bbbbbbb',
      base_head: 'bbbbbbb',
      files: ['branch.txt'],
      totals: { files: 1, added: 1, removed: 1 },
      diff: unifiedDiff('branch.txt', 'old-branch', 'new-branch'),
    };
  }
  if (mode === 'turn') {
    return {
      ok: true,
      is_git: true,
      diff_mode: 'turn',
      base_head: '1111111',
      end_head: '2222222',
      shared_workspace: true,
      attribution: 'shared_workspace_range',
      files: ['turn.txt'],
      totals: { files: 1, added: 1, removed: 1 },
      diff: unifiedDiff('turn.txt', 'old-turn', 'new-turn'),
    };
  }
  return {
    ok: true,
    is_git: true,
    diff_mode: 'workspace',
    base_head: 'aaaaaaa',
    files: ['workspace.txt'],
    totals: { files: 1, added: 1, removed: 1 },
    diff: unifiedDiff('workspace.txt', 'old-workspace', 'new-workspace'),
  };
}

function diffModeAdapter(calls, responses = modeDiff) {
  const job = {
    id: 'diff-mode-job',
    target: 'codex',
    status: 'done',
    model: 'sol',
    prompt_preview: 'Diff modes',
    started_at: '2026-12-06T01:00:00Z',
    finished_at: '2026-12-06T01:01:00Z',
  };
  return {
    job,
    adapter: {
      host: 'agy',
      getInitialState: () => ({ workspaceLabel: '/repo' }),
      fetchDetail: async (id) => ({
        ok: true,
        job_id: id,
        job,
        prompt: 'Diff modes',
        result_text: '',
      }),
      fetchDiff: async (id, opts = {}) => {
        const mode = opts.mode || 'workspace';
        calls.push({ id, mode });
        return responses(mode);
      },
    },
  };
}

test('diff mode bar switches modes, isolates cache buckets and keeps draft comments', async () => {
  await withFakeBoardEnv(async ({ BraidBoard, doc }) => {
    const calls = [];
    const { job, adapter } = diffModeAdapter(calls);
    const modal = BraidBoard.openInspector({ job, adapter, initialTab: 'diff' });
    await flushMicrotasks();
    const overlay = doc.body.querySelector('.braid-modal-overlay');
    assert.ok(overlay);
    assert.ok(overlay.querySelector('[data-diff-mode-bar]'), 'mode bar is always rendered');
    assert.equal(
      overlay.querySelector('[data-diff-mode="workspace"]').getAttribute('aria-pressed'),
      'true'
    );
    assert.match(collectText(overlay), /工作区/u);
    assert.match(collectText(overlay), /workspace\.txt/u);
    assert.deepEqual(calls, [{ id: 'diff-mode-job', mode: 'workspace' }]);

    // Inline review comments survive mode switches; they are never cleared by a bucket change.
    overlay.querySelector('[data-diff-comment-line]').click();
    const ta = overlay.querySelector('textarea.braid-diff-comment-ta');
    ta.value = 'check this line';
    ta.emit('input', { target: ta });
    overlay.querySelector('.braid-diff-comment-actions').querySelector('.is-primary').click();
    assert.equal(overlay.querySelectorAll('.braid-diff-comment-saved').length, 1);

    calls.length = 0;
    overlay.querySelector('[data-diff-mode="branch"]').click();
    await flushMicrotasks();
    assert.deepEqual(calls, [{ id: 'diff-mode-job', mode: 'branch' }]);
    assert.equal(
      overlay.querySelector('[data-diff-mode="branch"]').getAttribute('aria-pressed'),
      'true'
    );
    assert.equal(
      overlay.querySelector('[data-diff-mode="workspace"]').getAttribute('aria-pressed'),
      'false'
    );
    assert.match(collectText(overlay), /branch\.txt/u);
    assert.equal(
      overlay.querySelector('[data-diff-draft-stale="true"]'),
      null,
      'a draft from another mode is not flagged stale'
    );

    calls.length = 0;
    overlay.querySelector('[data-diff-mode="workspace"]').click();
    await flushMicrotasks();
    assert.deepEqual(calls, [], 'workspace cache bucket must not return the branch payload');
    assert.match(collectText(overlay), /workspace\.txt/u);
    assert.equal(overlay.querySelectorAll('.braid-diff-comment-saved').length, 1);

    calls.length = 0;
    overlay.querySelector('[data-diff-mode="turn"]').click();
    await flushMicrotasks();
    assert.deepEqual(calls, [{ id: 'diff-mode-job', mode: 'turn' }]);
    assert.match(collectText(overlay), /共享工作区|shared workspace/iu);
    assert.match(collectText(overlay), /turn\.txt/u);
    modal.close();
  });
});

test('diff mode bar survives unavailable ranges and explains why', async () => {
  await withFakeBoardEnv(async ({ BraidBoard, doc }) => {
    const calls = [];
    const { job, adapter } = diffModeAdapter(calls, (mode) => {
      if (mode === 'turn') {
        return {
          ok: true,
          is_git: true,
          diff_mode: 'turn',
          base_head: '1111111',
          end_head: '1111111',
          shared_workspace: true,
          attribution: 'shared_workspace_range',
          unavailable_reason: 'no_commits_in_turn',
          files: [],
          file_stats: [],
          totals: { files: 0, added: 0, removed: 0 },
          diff: '',
          truncated: false,
        };
      }
      return {
        ok: true,
        is_git: true,
        diff_mode: mode,
        base_ref: null,
        merge_base: null,
        base_head: null,
        unavailable_reason: 'no_base_branch',
        files: [],
        file_stats: [],
        totals: { files: 0, added: 0, removed: 0 },
        diff: '',
        truncated: false,
      };
    });
    const modal = BraidBoard.openInspector({ job, adapter, initialTab: 'diff' });
    await flushMicrotasks();
    const overlay = doc.body.querySelector('.braid-modal-overlay');
    assert.ok(overlay.querySelector('[data-diff-mode-bar]'));
    assert.match(collectText(overlay), /未找到可用的基线分支/u);
    assert.ok(overlay.querySelector('[data-diff-unavailable="no_base_branch"]'));

    overlay.querySelector('[data-diff-mode="turn"]').click();
    await flushMicrotasks();
    assert.ok(overlay.querySelector('[data-diff-mode-bar]'), 'mode bar must stay to switch back');
    assert.match(collectText(overlay), /没有产生新的提交/u);
    assert.ok(overlay.querySelector('[data-diff-unavailable="no_commits_in_turn"]'));
    modal.close();
  });
});

function delayedRead() {
  let finish;
  const promise = new Promise((resolve) => {
    finish = resolve;
  });
  return { promise, finish };
}

function confirmClick(container, selector) {
  container.querySelector(selector).click();
  container.querySelector(selector).click();
}

test('settings removes acknowledged jobs and coalesces stale reads', async () => {
  await withFakeBoardEnv(async ({ BraidBoard, container }) => {
    const { adapter, state } = createWorkbenchFixture();
    const inst = BraidBoard.mountSettings(container, adapter, { initialTab: 'sessions' });
    await flushMicrotasks();
    const q = (s) => container.querySelector(s);
    const search = q('.braid-set-search');
    search.value = 'braid';
    search.emit('input', { target: search });
    await flushMicrotasks();
    for (const id of ['agy-p2-1', 'agy-p2-0']) {
      const box = q('[data-job-id="' + id + '"]').querySelector('.braid-set-chk');
      box.checked = true;
      box.emit('change');
    }
    const reads = [],
      summaries = [];
    for (const [method, queue] of [
      ['fetchTrajectoryJobs', reads],
      ['listTrajectories', summaries],
    ]) {
      const fetch = adapter[method];
      adapter[method] = (...args) => {
        if (args[0] === 'traj-ghost-empty') return fetch(...args);
        const snapshot = fetch(...args);
        const gate = delayedRead();
        queue.push(() => gate.finish(snapshot));
        return gate.promise;
      };
    }
    q('[data-action="settings-refresh-sessions"]').click();
    summaries.shift()();
    await flushMicrotasks();
    q('[data-action="settings-refresh-sessions"]').click();
    q('.braid-set-body').scrollTop = 73;
    const del = () => q('[data-job-id="agy-p2-1"]').children.at(-1);
    del().click();
    del().click();
    await flushMicrotasks();
    const check = () => {
      assert.equal(Boolean(q('[data-job-id="agy-p2-1"]')), false, 'old job visible after receipt');
      assert.ok(q('[data-job-id="agy-p2-0"]').querySelector('.braid-set-chk').checked);
      assert.equal(q('.braid-set-search').value, 'braid');
      assert.equal(q('[data-search-count]').dataset.searchCount, '2');
      assert.equal(q('.braid-set-body').scrollTop, 73);
      assert.ok(q('[data-project-id="traj-ghost-empty"]'));
    };
    check();
    assert.deepEqual([reads.length, summaries.length], [1, 1]);
    reads.shift()();
    summaries.shift()();
    await flushMicrotasks();
    check();
    assert.deepEqual([reads.length, summaries.length], [1, 1]);
    confirmClick(container, '[data-delete-session="sess-alpha"]');
    await flushMicrotasks();
    assert.deepEqual(
      state.deletedBatches.map((b) => b.ids),
      [['agy-p2-1'], ['agy-p2-0']]
    );
    for (let i = 0; i < 2; i++) {
      assert.equal(Boolean(q('[data-session-group="sess-alpha"]')), false);
      assert.equal(q('[data-search-count]').dataset.searchCount, '1');
      assert.deepEqual([reads.length, summaries.length], [1, 1]);
      reads.shift()();
      summaries.shift()();
      await flushMicrotasks();
    }
    assert.deepEqual([reads.length, summaries.length], [0, 0]);
    assert.equal(q('[data-session-group="sess-alpha"]'), null);
    inst.destroy();
  });
});

test('settings deletion reclassifies the surviving turn and clears the last detail', async () => {
  await withFakeBoardEnv(async ({ BraidBoard, container, doc }) => {
    const { adapter, jobs } = createWorkbenchFixture();
    jobs.pop();
    jobs[0].status = 'error';
    adapter.fetchBoard = async () => ({ trajectory_id: 'traj-1', jobs: [...jobs] });
    const wb = BraidBoard.mountWorkbench(container, adapter);
    const panel = doc.createElement('div');
    const settings = BraidBoard.mountSettings(panel, adapter, { initialTab: 'sessions' });
    await flushMicrotasks();
    const card = () => container.querySelector('.braid-wb-card.is-selected')?.dataset.jobId;
    assert.equal(card(), 'agy-p2-1');
    adapter.listTrajectories = adapter.fetchTrajectoryJobs = () => new Promise(() => {});
    confirmClick(panel, '[data-session-control="row"]');
    await flushMicrotasks();
    container.querySelector('[data-wb-nav="completed"]').click();
    await flushMicrotasks();
    assert.equal(card(), 'agy-p2-0');
    assert.ok(container.querySelector('[data-action="delete-job"]'));
    confirmClick(panel, '[data-delete-session="sess-alpha"]');
    await flushMicrotasks();
    assert.equal(container.querySelector('.braid-wb-card'), null);
    assert.equal(container.querySelector('[data-action="delete-job"]'), null);
    assert.equal(container.querySelector('.braid-ins-md'), null);
    settings.destroy();
    wb.destroy();
  });
});

test('settings disables deletion on missing or mismatched execution evidence', async () => {
  await withFakeBoardEnv(async ({ BraidBoard, container }) => {
    const { adapter, jobs, state } = createWorkbenchFixture();
    jobs[0].recovery = null;
    jobs[1].trajectory_id = 'other';
    const panel = BraidBoard.mountSettings(container, adapter, { initialTab: 'sessions' });
    await flushMicrotasks();
    for (const selector of ['[data-session-control="row"]', '[data-delete-session="sess-alpha"]']) {
      const button = container.querySelector(selector);
      assert.equal(button.disabled, true);
      button.click();
      button.click();
    }
    assert.equal(state.deletedBatches.length, 0);
    panel.destroy();
  });
});

test('settings scopes batch confirmation and checks skipped and missing ids', async () => {
  await withFakeBoardEnv(async ({ BraidBoard, container, doc }) => {
    const { adapter, jobs, state } = createWorkbenchFixture();
    jobs[1].status = 'running';
    const gate = delayedRead();
    adapter.deleteJobs = async (opts) => {
      state.deletedBatches.push(opts);
      return gate.promise;
    };
    const inst = BraidBoard.mountSettings(container, adapter, { initialTab: 'sessions' });
    await flushMicrotasks();
    const q = (s) => container.querySelector(s);
    const all = q('[data-session-control="select-all"]');
    all.checked = true;
    all.emit('change');
    q('.braid-set-sess-btn').click();
    const batch = '[data-action="settings-batch-delete"]';
    q(batch).click();
    assert.match(collectText(q('.braid-set-warnbar')), /agy-p2-1.*agy-p2-0.*codex-p2-2/);
    const button = q(batch);
    button.click();
    button.click();
    assert.equal(q(batch).disabled, true);
    assert.equal(state.deletedBatches.length, 1);
    assert.equal(state.deletedBatches[0].cancelRunning, false);
    assert.deepEqual(
      state.deletedBatches[0].selections,
      state.deletedBatches[0].ids.map((id) => ({
        id,
        executionId: `exec-${id}`,
        recoveryRevision: `rev-${id}`,
      }))
    );
    const check = delayedRead();
    adapter.fetchTrajectoryJobs = () => check.promise;
    gate.finish({
      ok: true,
      deleted: ['agy-p2-1'],
      skipped_running: [{ id: 'agy-p2-0', error: 'worker identity unknown' }],
      not_found: ['codex-p2-2'],
    });
    await flushMicrotasks();
    assert.match(collectText(doc.body), /已删除 1 条，跳过 1 条任务，1 条未找到/);
    assert.equal(q(batch).disabled, true);
    check.finish({
      ok: true,
      jobs: [
        {
          ...jobs[1],
          trajectory_id: 'traj-1',
          execution_id: 'exec-2',
          recovery: { revision: 'rev-2', reasons: [] },
        },
      ],
    });
    await flushMicrotasks();
    assert.equal(q('.braid-set-job-row'), null, 'collapsed group stays closed');
    q('.braid-set-sess-btn').click();
    assert.match(collectText(q('.braid-set-sess-jobs')), /worker identity unknown/);
    confirmClick(container, batch);
    assert.deepEqual(state.deletedBatches[1].ids, ['agy-p2-0']);
    inst.destroy();
    await flushMicrotasks();
    assert.equal(container.children.length, 0);
  });
});

test('settings unknown receipt blocks duplicate cancellation until read retry', async () => {
  await withFakeBoardEnv(async ({ BraidBoard, container, doc }) => {
    const { adapter, jobs, state } = createWorkbenchFixture();
    jobs[0].status = 'running';
    const inst = BraidBoard.mountSettings(container, adapter, { initialTab: 'sessions' });
    await flushMicrotasks();
    const q = (s) => container.querySelector(s);
    const row = '[data-session-control="row"]';
    const failure = delayedRead();
    adapter.fetchTrajectoryJobs = () => failure.promise;
    adapter.deleteJobs = async (opts) => {
      state.deletedBatches.push(opts);
      throw new Error('timeout');
    };
    q(row).click();
    assert.match(collectText(container), /停止进程/);
    q(row).click();
    await flushMicrotasks();
    assert.equal(state.deletedBatches[0].cancelRunning, true);
    assert.match(collectText(doc.body), /删除结果未确认/);
    assert.equal(q(row).disabled, true);
    failure.finish({ ok: false, error: 'read failure' });
    await flushMicrotasks();
    assert.equal(q(row).disabled, true);
    assert.ok(q('[data-job-id="agy-p2-1"]'));
    adapter.fetchTrajectoryJobs = async () => ({ ok: true, jobs: jobs.slice(1) });
    q('[data-retry-sessions="traj-1"]').click();
    await flushMicrotasks();
    assert.equal(q('[data-job-id="agy-p2-1"]'), null);
    assert.equal(state.deletedBatches.length, 1);
    assert.equal(q('[data-retry-sessions]'), null);
    inst.destroy();
  });
});

test('settings modal ignores out-of-scope deletion receipts and keeps the workspace', async () => {
  await withFakeBoardEnv(async ({ BraidBoard, container, doc }) => {
    const { adapter, jobs, state } = createWorkbenchFixture();
    const fetchJobs = adapter.fetchTrajectoryJobs;
    adapter.fetchDetail = async (id) => ({
      ...buildFixtureDetail(jobs, id),
      job: (await fetchJobs('traj-1')).jobs.find((job) => job.id === id),
      recovery: { actions: {} },
    });
    jobs.splice(2);
    jobs[0].worktree_name = null;
    adapter.listWorktrees = async () => ({
      ok: true,
      worktrees: [
        {
          name: 'wt-a',
          trajectory_id: 'traj-1',
          latest_job_id: jobs[0].id,
          job_count: 1,
          branch: 'demo',
        },
      ],
    });
    const inst = BraidBoard.mountSettings(container, adapter, { initialTab: 'sessions' });
    await flushMicrotasks();
    const q = (s) => container.querySelector(s);
    const gate = delayedRead();
    adapter.deleteJobs = async (opts) => {
      state.deletedBatches.push(opts);
      return gate.promise;
    };
    adapter.listTrajectories = async () => {
      throw Error('offline');
    };
    adapter.fetchTrajectoryJobs = async () => {
      throw Error('offline');
    };
    adapter.listWorktrees = async () => {
      throw Error('offline');
    };
    q('[data-session-control="inspect"]').click();
    await flushMicrotasks();
    confirmClick(doc.body, '[data-action="delete-job"]');
    assert.equal(q('[data-session-control="row"]').disabled, true);
    assert.ok(doc.body.querySelector('.braid-modal-overlay'));
    gate.finish({ ok: true, deleted: jobs.map((job) => job.id) });
    await flushMicrotasks();
    assert.equal(state.deletedBatches[0].trajectoryId, 'traj-1');
    assert.deepEqual(state.deletedBatches[0].ids, ['agy-p2-1']);
    assert.equal(doc.body.querySelector('.braid-modal-overlay'), null);
    assert.ok(q('[data-job-id="agy-p2-0"]'));
    assert.equal(q('[data-job-id="agy-p2-1"]'), null);
    assert.ok(q('[data-project-id="traj-1"]'));
    assert.equal(container.querySelectorAll('[data-retry-sessions]').length, 2);
    assert.match(collectText(q('[data-worktree-name="wt-a"]')), /0/);
    assert.deepEqual(state.deletedTrajectories, []);
    inst.destroy();
  });
});

test('settings failed write and missing receipt details never imply deletion', async () => {
  await withFakeBoardEnv(async ({ BraidBoard, container, doc }) => {
    const { adapter } = createWorkbenchFixture();
    const inst = BraidBoard.mountSettings(container, adapter, { initialTab: 'sessions' });
    await flushMicrotasks();
    const row = '[data-session-control="row"]';
    adapter.deleteJobs = async () => ({ ok: false, error: 'ENOSPC' });
    confirmClick(container, row);
    await flushMicrotasks();
    assert.match(collectText(doc.body), /ENOSPC/);
    assert.equal(container.querySelector(row).disabled, false);
    const gate = delayedRead();
    adapter.fetchTrajectoryJobs = () => gate.promise;
    adapter.deleteJobs = async () => ({ ok: true });
    confirmClick(container, row);
    await flushMicrotasks();
    assert.ok(container.querySelector('[data-job-id="agy-p2-1"]'));
    assert.equal(container.querySelector(row).disabled, true);
    inst.destroy();
    gate.finish({ ok: true, jobs: [] });
    await flushMicrotasks();
    assert.equal(container.children.length, 0);
  });
});

test('settings rejects a pre-delete Worktree count and rereads it once', async () => {
  await withFakeBoardEnv(async ({ BraidBoard, container }) => {
    const { adapter, jobs } = createWorkbenchFixture();
    jobs.splice(1);
    const gate = delayedRead();
    let reads = 0;
    adapter.listWorktrees = async () => {
      const count = jobs.length;
      if (++reads === 1) await gate.promise;
      return { ok: true, worktrees: [{ name: 'temp', trajectory_id: 'traj-1', job_count: count }] };
    };
    const inst = BraidBoard.mountSettings(container, adapter, { initialTab: 'sessions' });
    await flushMicrotasks();
    confirmClick(container, '[data-session-control="row"]');
    await flushMicrotasks();
    gate.finish();
    await flushMicrotasks();
    assert.equal(reads, 2);
    assert.equal(container.querySelector('.braid-set-job-row'), null);
    assert.match(collectText(container.querySelector('[data-worktree-name="temp"]')), /0 个任务/);
    inst.destroy();
  });
});
