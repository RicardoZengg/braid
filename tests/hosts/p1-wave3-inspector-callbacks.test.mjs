import test from 'node:test';
import assert from 'node:assert/strict';
import { flushMicrotasks, withFakeBoardEnv } from '../helpers/fake-dom.mjs';

const WS_A = '/repo/ws-alpha';
const WS_B = '/repo/ws-beta';

function makeJob(id, extra = {}) {
  const now = Date.now();
  return {
    id,
    target: 'agy',
    status: 'done',
    model: 'gemini-4-neon',
    effort: 'high',
    started_at: new Date(now - 60_000).toISOString(),
    finished_at: new Date(now).toISOString(),
    elapsed_ms: 60_000,
    conversation_id: `conv-${id}`,
    ...extra,
  };
}

test('P1-09 search feedback, clear button, and A->B->A reading/draft preservation', async () => {
  await withFakeBoardEnv(async ({ BraidBoard, container }) => {
    const jobA = makeJob('job-alpha-1', {
      prompt_preview: 'Refactor alpha router',
      model: 'gemini-4-neon',
      caller_session_id: 'sess-same',
      caller_session_title: 'Shared Sprint',
      workspace_root: WS_A,
      worktree_status: 'active',
      needs_cleanup: true,
    });
    const jobB = makeJob('job-beta-1', {
      prompt_preview: 'Tune beta cache',
      model: 'gpt-6.1-sol',
      caller_session_id: 'sess-same',
      caller_session_title: 'Shared Sprint',
      workspace_root: WS_B,
      finished_at: '2026-12-16T10:02:00Z',
    });
    const diffA = [
      'diff --git a/src/router.mjs b/src/router.mjs',
      '@@ -1,2 +1,3 @@',
      ' export const a = 1;',
      '+export const b = 2;',
    ].join('\n');

    const adapter = {
      host: 'agy',
      getInitialState: () => ({ workspaceLabel: WS_A }),
      fetchBoard: async () => ({
        workspace: WS_A,
        trajectory_id: 'traj-a',
        project: { name: 'ws-alpha' },
        jobs: [jobA],
      }),
      listTrajectories: async () => ({
        ok: true,
        trajectories: [
          { id: 'traj-a', workspace_root: WS_A, is_active: true, total: 1 },
          { id: 'traj-b', workspace_root: WS_B, is_active: false, total: 1 },
        ],
      }),
      fetchTrajectoryJobs: async (trajectoryId) => ({
        ok: true,
        workspace: trajectoryId === 'traj-b' ? WS_B : WS_A,
        project: { name: trajectoryId === 'traj-b' ? 'ws-beta' : 'ws-alpha' },
        jobs: [
          Object.assign({}, trajectoryId === 'traj-b' ? jobB : jobA, {
            trajectory_id: trajectoryId,
          }),
        ],
      }),
      fetchDetail: async (id) => ({
        ok: true,
        job_id: id,
        job: id === jobB.id ? jobB : jobA,
        prompt: id === jobB.id ? jobB.prompt_preview : jobA.prompt_preview,
        result_text: 'Completed cleanly.',
      }),
      fetchDiff: async (id) => ({
        ok: true,
        is_git: true,
        files: id === jobA.id ? ['src/router.mjs'] : [],
        diff: id === jobA.id ? diffA : '',
      }),
      continueJob: async () => ({ ok: true }),
    };

    const wb = BraidBoard.mountWorkbench(container, adapter);
    await flushMicrotasks();
    await flushMicrotasks();

    // Multi-field search by model name + clear search button
    const search = container.querySelector('.braid-wb-search');
    search.value = 'gpt-6.1-sol';
    search.emit('input', { target: search });
    assert.deepEqual(
      container.querySelectorAll('.braid-wb-card').map((n) => n.dataset.jobId),
      [jobB.id]
    );
    const clearBtn = container.querySelector('[data-action="clear-search"]');
    assert.ok(clearBtn, 'search exposes clear-search button');
    clearBtn.click();
    assert.equal(search.value, '');
    assert.equal(container.querySelectorAll('.braid-wb-card').length, 2);

    // On A: draft follow-up, switch to Diff tab and enter diff filter
    container.querySelector(`.braid-wb-card[data-job-id="${jobA.id}"]`).click();
    await flushMicrotasks();
    const followupA = container.querySelector('.braid-followup-input');
    assert.ok(followupA);
    followupA.value = 'Followup draft for alpha';
    followupA.emit('input', { target: followupA });
    container.querySelector('[data-ins-tab="diff"]').click();
    await flushMicrotasks();
    const diffFilter = container.querySelector('.braid-diff-filter');
    if (diffFilter) {
      diffFilter.value = 'router';
      diffFilter.emit('input', { target: diffFilter });
    }

    // Switch to B and write separate draft
    container.querySelector(`.braid-wb-card[data-job-id="${jobB.id}"]`).click();
    await flushMicrotasks();
    const followupB = container.querySelector('.braid-followup-input');
    assert.ok(followupB);
    followupB.value = 'Followup draft for beta';
    followupB.emit('input', { target: followupB });

    // Switch back to A + async refresh -> A keeps its diff tab & filter, and its own followup draft
    container.querySelector(`.braid-wb-card[data-job-id="${jobA.id}"]`).click();
    await flushMicrotasks();
    wb.refresh();
    await flushMicrotasks();
    assert.equal(
      container.querySelector('[data-ins-tab="diff"]').classList.contains('is-active'),
      true
    );
    if (container.querySelector('.braid-diff-filter')) {
      assert.equal(container.querySelector('.braid-diff-filter').value, 'router');
    }
    container.querySelector('[data-ins-tab="conversation"]').click();
    await flushMicrotasks();
    assert.equal(
      container.querySelector('.braid-followup-input').value,
      'Followup draft for alpha'
    );
    wb.destroy();
  });
});

test('P1-10/11 summary, diff jump, stale draft notice and selection-safe live append', async () => {
  await withFakeBoardEnv(async ({ BraidBoard, container }) => {
    let diffVersion = 1;
    const items = [
      { kind: 'tool', id: 't1', tool: 'read_file', status: 'done', duration_ms: 12 },
      { kind: 'tool', id: 't2', tool: 'read_file', status: 'done', duration_ms: 15 },
    ];
    const job = makeJob('job-sum-1', {
      status: 'running',
      prompt_preview: 'Inspect summary and diff',
      verification: { ok: true, exit_code: 0, duration_ms: 420 },
      report_reinject: { status: 'delivered' },
    });
    const prevSel = globalThis.window?.getSelection;
    let fakeSelection = '';
    if (globalThis.window) {
      globalThis.window.getSelection = () => ({ toString: () => fakeSelection });
    }
    const adapter = {
      host: 'agy',
      getInitialState: () => ({ workspaceLabel: WS_A }),
      fetchBoard: async () => ({ workspace: WS_A, jobs: [{ ...job }] }),
      fetchDetail: async () => ({
        ok: true,
        job_id: job.id,
        job: { ...job },
        prompt: job.prompt_preview,
        result_text: 'Summary body ready.',
        verification: job.verification,
        report_reinject: job.report_reinject,
        timeline: {
          items: items.slice(),
          total_tool_calls: items.length,
          byte_offset: items.length,
        },
      }),
      fetchDiff: async () => ({
        ok: true,
        is_git: true,
        files: ['src/a.mjs', 'src/b.mjs'],
        diff: [
          'diff --git a/src/a.mjs b/src/a.mjs',
          '@@ -1,1 +1,2 @@',
          ' const x = 1;',
          `+const y = ${diffVersion};`,
          'diff --git a/src/b.mjs b/src/b.mjs',
          '@@ -1,1 +1,2 @@',
          ' const p = 1;',
          '+const q = 2;',
        ].join('\n'),
      }),
    };

    const wb = BraidBoard.mountWorkbench(container, adapter);
    try {
      await flushMicrotasks();
      await flushMicrotasks();

      // Active selection protects live timeline scrollTop when new tool item appends
      const mainScroll = container.querySelector('.braid-ins-main');
      mainScroll.scrollHeight = 1000;
      mainScroll.clientHeight = 300;
      mainScroll.scrollTop = 120;
      fakeSelection = 'selected text';
      items.push({ kind: 'tool', id: 't3', tool: 'read_file', status: 'done', duration_ms: 19 });
      wb.refresh();
      await flushMicrotasks();
      assert.equal(mainScroll.scrollTop, 120, 'active selection keeps scroll position untouched');
      fakeSelection = '';

      // Settle job -> completion summary & open-diff button appear
      job.status = 'done';
      wb.refresh();
      await flushMicrotasks();
      await flushMicrotasks();
      assert.ok(container.querySelector('[data-completion-summary="true"]'));
      const openDiff = container.querySelector('[data-action="open-diff"]');
      assert.ok(openDiff, 'summary provides open-diff shortcut');
      openDiff.click();
      await flushMicrotasks();

      // Diff file nav jump highlights target file section
      const jumps = container.querySelectorAll('[data-diff-jump]');
      assert.equal(jumps.length, 2);
      jumps[1].click();
      assert.ok(
        container.querySelector('[data-diff-focus="true"]'),
        'clicking diff jump focuses the target file'
      );

      // Update diff underneath -> triggers stale draft handling without throwing
      diffVersion = 2;
      wb.refresh();
      await flushMicrotasks();
    } finally {
      if (globalThis.window) globalThis.window.getSelection = prevSel;
      wb.destroy();
    }
  });
});
