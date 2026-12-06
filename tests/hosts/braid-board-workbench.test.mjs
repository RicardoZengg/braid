import test from 'node:test';
import assert from 'node:assert/strict';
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
      workspace_root: '/repo/cospan',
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
    fetchBoard: async () => ({ workspace: '/repo/braid', jobs, session_titles: {} }),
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
      trajectories: buildFixtureTrajectories(state.deletedTrajectories),
    }),
    deleteTrajectory: async (opts) => {
      state.deletedTrajectories.push(opts.trajectoryId);
      return { ok: true, deleted: true, id: opts.trajectoryId };
    },
    fetchTrajectoryJobs: async () => ({
      ok: true,
      jobs,
      session_titles: { 'sess-alpha': 'Braid 委派任务功能优化' },
    }),
    deleteJobs: async (opts) => {
      state.deletedBatches.push(opts);
      return { ok: true, deleted: opts.ids || [] };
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
    container.querySelector('[data-delete-session="sess-alpha"]').click();
    container.querySelector('[data-delete-session="sess-alpha"]').click();
    await flushMicrotasks();
    assert.deepEqual(state.deletedBatches[0].ids, ['agy-p2-1', 'agy-p2-0']);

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
    assert.deepEqual(state.patches[3], {
      maxRetainedJobs: 50,
      timeouts: { send: '45m', ask: '2m' },
    });
    setInst.destroy();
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

    container.querySelector('[data-ins-tab="flow"]').click();
    assert.equal(container.querySelectorAll('.braid-wf-row').length, 1);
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
