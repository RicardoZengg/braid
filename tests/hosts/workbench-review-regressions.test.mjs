import test from 'node:test';
import assert from 'node:assert/strict';
import { collectText, flushMicrotasks, withFakeBoardEnv } from '../helpers/fake-dom.mjs';

function makeDetail(job) {
  return {
    ok: true,
    job_id: job.id,
    job,
    prompt: job.prompt_preview || 'prompt',
    result_text: '### Done',
    result_truncated: false,
    thread_job_ids: [job.id],
    thread_turns: [job],
    progress: { activities: [], touched_files: [] },
  };
}

function makeAdapter(jobs, overrides = {}) {
  const diffResp = {
    ok: true,
    is_git: true,
    files: ['src/demo.mjs'],
    totals: { files: 1, added: 1, removed: 1 },
    diff:
      'diff --git a/src/demo.mjs b/src/demo.mjs\n' +
      '--- a/src/demo.mjs\n+++ b/src/demo.mjs\n@@ -1 +1 @@\n-old\n+new\n',
  };
  return Object.assign(
    {
      host: 'agy',
      fetchBoard: async () => ({ workspace: '/repo/braid', jobs, session_titles: {} }),
      fetchDetail: async (id) => makeDetail(jobs.find((j) => j.id === id) || jobs[0]),
      fetchDiff: async () => diffResp,
      listModels: async () => ({ ok: true, targets: {}, defaults: {} }),
      getSettings: async () => ({
        ok: true,
        config: { ui: { groupThreads: true, notifyOnFinish: false, soundOnFinish: 'off' } },
        config_path: '/home/.braid/config.json',
      }),
    },
    overrides
  );
}

test('B2 diff filter renders immediately while the input keeps focus and caret', async () => {
  await withFakeBoardEnv(async ({ BraidBoard, doc, container }) => {
    const jobs = [
      {
        id: 'codex-diff-1',
        target: 'codex',
        status: 'error',
        model: 'gpt-6.2-sol',
        started_at: '2026-12-04T09:00:00Z',
        prompt_preview: 'Fix broken worker',
      },
    ];
    const adapter = makeAdapter(jobs);
    const createElement = doc.createElement;
    doc.createElement = (tag) => {
      const node = createElement(tag);
      node.focus = () => {
        doc.activeElement = node;
      };
      node.setSelectionRange = (from, to) => {
        node.selectionStart = from;
        node.selectionEnd = to;
      };
      return node;
    };
    const ctrl = BraidBoard.mountWorkbench(container, adapter);
    await flushMicrotasks();
    container.querySelector('.braid-wb-card').click();
    await flushMicrotasks();
    container.querySelector('[data-ins-tab="diff"]').click();
    await flushMicrotasks();
    const inp = container.querySelector('[data-diff-filter="path"]');
    assert.ok(inp, 'diff filter input must exist');
    assert.equal(container.querySelectorAll('.braid-diff-file').length, 1);

    inp.focus();
    inp.value = 'zzz';
    inp.setSelectionRange(3, 3);
    inp.emit('input', { target: inp });
    await flushMicrotasks();

    const next = container.querySelector('[data-diff-filter="path"]');
    assert.ok(next, 'the filter input must be re-rendered');
    assert.equal(container.querySelectorAll('.braid-diff-file').length, 0);
    assert.equal(next.value, 'zzz');
    assert.equal(doc.activeElement === next, true, 'the re-rendered filter input keeps focus');
    assert.equal(next.selectionStart, 3);
    assert.equal(next.selectionEnd, 3);
    ctrl.destroy();
  });
});

test('B2 Ctrl+Enter follow-up clears the textarea immediately while focused', async () => {
  await withFakeBoardEnv(async ({ BraidBoard, doc, container }) => {
    const jobs = [
      {
        id: 'agy-done-1',
        target: 'agy',
        status: 'done',
        model: 'gemini-4-neon',
        conversation_id: 'conv-done-1',
        started_at: '2026-12-04T10:00:00Z',
        prompt_preview: 'Audit diff',
      },
    ];
    const sent = [];
    const adapter = makeAdapter(jobs, {
      continueJob: async (opts) => {
        sent.push(opts);
        return { ok: true, job_id: 'agy-done-2' };
      },
    });
    const ctrl = BraidBoard.mountWorkbench(container, adapter);
    await flushMicrotasks();
    container.querySelector('[data-wb-nav="completed"]').click();
    await flushMicrotasks();
    container.querySelector('.braid-wb-card').click();
    await flushMicrotasks();
    const ta = container.querySelector('.braid-followup-input');
    assert.ok(ta);
    doc.activeElement = ta;
    ta.value = 'follow up please';
    ta.emit('input', { target: ta });
    ta.emit('keydown', { ctrlKey: true, key: 'Enter', preventDefault() {} });
    await flushMicrotasks();
    assert.deepEqual(
      sent.map((entry) => entry.prompt),
      ['follow up please']
    );
    assert.equal(container.querySelector('.braid-followup-input').value, '');
    ctrl.destroy();
  });
});

test('B6 a dirty worktree 409 asks for confirmation and retries with force', async () => {
  await withFakeBoardEnv(async ({ BraidBoard, doc, container }) => {
    const job = {
      id: 'agy-wt-1',
      target: 'agy',
      status: 'done',
      model: 'gemini-4-neon',
      effort: 'low',
      worktree_path: '/repo/braid/wt-1',
      worktree_branch: 'braid/wt-1',
      worktree_name: 'wt-1',
      started_at: '2026-12-04T10:00:00Z',
      finished_at: '2026-12-04T10:05:00Z',
      prompt_preview: 'clean my worktree',
    };
    const calls = [];
    const adapter = makeAdapter([job], {
      cleanupWorktree: async (opts) => {
        calls.push(Boolean(opts.force));
        if (!opts.force) {
          return { ok: false, dirty: true, dirty_count: 2, error: 'uncommitted changes' };
        }
        return { ok: true, name: 'wt-1' };
      },
    });
    const confirms = [];
    globalThis.confirm = (msg) => {
      confirms.push(msg);
      return true;
    };
    try {
      const ctrl = BraidBoard.mountWorkbench(container, adapter);
      await flushMicrotasks();
      container.querySelector('[data-wb-nav="completed"]').click();
      await flushMicrotasks();
      container.querySelector('.braid-wb-card').click();
      await flushMicrotasks();
      container.querySelector('[data-action="toggle-aside"]').click();
      await flushMicrotasks();
      const btn = container.querySelector('[data-action="cleanup-worktree"]');
      assert.ok(btn, 'worktree cleanup button must render in the aside');
      btn.click();
      await flushMicrotasks();
      assert.equal(confirms.length, 1);
      assert.match(confirms[0], /2/u, 'confirm prompt must carry the dirty count');
      assert.deepEqual(calls, [false, true]);
      assert.ok(doc.body.querySelector('.braid-toast-ok'), 'cleanup success toast');
      ctrl.destroy();
    } finally {
      delete globalThis.confirm;
    }
  });
});

test('B6 a thrown worktree cleanup error surfaces as a toast instead of a rejection', async () => {
  await withFakeBoardEnv(async ({ BraidBoard, container }) => {
    const job = {
      id: 'agy-wt-2',
      target: 'agy',
      status: 'done',
      worktree_path: '/repo/braid/wt-2',
      worktree_name: 'wt-2',
      started_at: '2026-12-04T10:00:00Z',
      finished_at: '2026-12-04T10:05:00Z',
      prompt_preview: 'boom',
    };
    const adapter = makeAdapter([job], {
      cleanupWorktree: async () => {
        throw new Error('sidecar exploded');
      },
    });
    const ctrl = BraidBoard.mountWorkbench(container, adapter);
    await flushMicrotasks();
    container.querySelector('[data-wb-nav="completed"]').click();
    await flushMicrotasks();
    container.querySelector('.braid-wb-card').click();
    await flushMicrotasks();
    container.querySelector('[data-action="toggle-aside"]').click();
    await flushMicrotasks();
    container.querySelector('[data-action="cleanup-worktree"]').click();
    await flushMicrotasks();
    const toast = globalThis.document.body.querySelector('.braid-toast-error');
    assert.ok(toast, 'a thrown cleanup error must surface as an error toast');
    assert.match(collectText(toast), /sidecar exploded/u);
    ctrl.destroy();
  });
});

test('B3 settings deletes an empty trajectory that only holds config.json', async () => {
  await withFakeBoardEnv(async ({ BraidBoard, container }) => {
    const extrasTraj = {
      id: 'traj-extras',
      workspace_root: '/repo/extras',
      workspace_exists: true,
      is_active: false,
      can_delete: false,
      can_delete_with_extras: true,
      delete_block_reason: 'has_config',
      has_config: true,
      extra_files: ['config.json'],
      total: 0,
      bytes: 512,
    };
    const calls = [];
    const adapter = makeAdapter([], {
      listTrajectories: async () => ({
        ok: true,
        trajectories: [extrasTraj],
        session_titles: {},
      }),
      deleteTrajectory: async (opts) => {
        calls.push(opts);
        return { ok: true, deleted: true, id: opts.trajectoryId };
      },
    });
    const ctrl = BraidBoard.mountSettings(container, adapter);
    await flushMicrotasks();
    container.querySelector('.braid-set-tab[data-settings-tab="sessions"]').click();
    await flushMicrotasks();
    await flushMicrotasks();
    const btn = container.querySelector('[data-delete-trajectory="traj-extras"]');
    assert.ok(btn);
    assert.equal(btn.disabled, false, 'can_delete_with_extras must enable the delete button');
    btn.click();
    await flushMicrotasks();
    const confirming = container.querySelector('[data-delete-trajectory="traj-extras"]');
    assert.match(collectText(confirming), /config\.json/u);
    confirming.click();
    await flushMicrotasks();
    assert.deepEqual(
      calls.map((entry) => entry.includeExtras),
      [true]
    );
    assert.deepEqual(
      calls.map((entry) => entry.trajectoryId),
      ['traj-extras']
    );
    ctrl.destroy();
  });
});

test('W2-6 a failing archive surfaces an error toast instead of a rejection', async () => {
  await withFakeBoardEnv(async ({ BraidBoard, container }) => {
    const job = {
      id: 'agy-arch-1',
      target: 'agy',
      status: 'done',
      model: 'gemini-4-neon',
      started_at: '2026-12-04T10:00:00Z',
      finished_at: '2026-12-04T10:05:00Z',
      prompt_preview: 'archive me',
    };
    const adapter = makeAdapter([job], {
      archiveJobs: async () => {
        throw new Error('sidecar archive exploded');
      },
    });
    const ctrl = BraidBoard.mountWorkbench(container, adapter);
    await flushMicrotasks();
    container.querySelector('[data-wb-nav="completed"]').click();
    await flushMicrotasks();
    container.querySelector('.braid-wb-card').click();
    await flushMicrotasks();
    const btn = container.querySelector('[data-action="archive-job"]');
    assert.ok(btn, 'archive button must render for a finished job');
    btn.click();
    await flushMicrotasks();
    const toast = globalThis.document.body.querySelector('.braid-toast-error');
    assert.ok(toast, 'a failed archive must surface an error toast');
    assert.match(collectText(toast), /sidecar archive exploded/u);
    ctrl.destroy();
  });
});

test('W2-7 a workspace-less board clears the stale workspace label', async () => {
  await withFakeBoardEnv(async ({ BraidBoard, container }) => {
    let board = {
      workspace: '/tmp/zzz-proj',
      project: { name: '' },
      jobs: [],
      session_titles: {},
    };
    const adapter = makeAdapter([], { fetchBoard: async () => board });
    const ctrl = BraidBoard.mountWorkbench(container, adapter);
    await flushMicrotasks();
    assert.match(collectText(container.querySelector('.braid-wb-tree-ws')), /zzz-proj/u);
    board = { workspace: '', project: null, jobs: [], session_titles: {} };
    ctrl.refresh();
    await flushMicrotasks();
    await flushMicrotasks();
    const label = collectText(container.querySelector('.braid-wb-tree-ws'));
    assert.doesNotMatch(label, /zzz-proj/u, 'an empty workspace must clear the stale label');
    ctrl.destroy();
  });
});

test('W2-8 a diff HTTP error is not reported as a non-Git workspace', async () => {
  await withFakeBoardEnv(async ({ BraidBoard, container }) => {
    const job = {
      id: 'agy-diff-err-1',
      target: 'agy',
      status: 'done',
      started_at: '2026-12-04T10:00:00Z',
      finished_at: '2026-12-04T10:05:00Z',
      prompt_preview: 'diff me',
    };
    const adapter = makeAdapter([job], {
      fetchDiff: async () => ({ ok: false, error: 'sidecar diff exploded' }),
    });
    const ctrl = BraidBoard.mountWorkbench(container, adapter);
    await flushMicrotasks();
    container.querySelector('[data-wb-nav="completed"]').click();
    await flushMicrotasks();
    container.querySelector('.braid-wb-card').click();
    await flushMicrotasks();
    container.querySelector('[data-ins-tab="diff"]').click();
    await flushMicrotasks();
    const notice = container.querySelector('.braid-ins-notice');
    assert.ok(notice, 'diff errors must render a notice');
    assert.match(collectText(notice), /sidecar diff exploded/u);
    assert.doesNotMatch(collectText(notice), /not a Git repo/u);
    ctrl.destroy();
  });
});

test('W2-8 fenced code with a multi-token info string keeps its language', async () => {
  await withFakeBoardEnv(async ({ BraidBoard, container }) => {
    const job = {
      id: 'agy-md-1',
      target: 'agy',
      status: 'done',
      started_at: '2026-12-04T10:00:00Z',
      finished_at: '2026-12-04T10:05:00Z',
      prompt_preview: 'md',
    };
    const fence = '```js title="demo.mjs"';
    const reply = ['### Result', '', fence, 'const x = 1;', '```', ''].join('\n');
    const adapter = makeAdapter([job], {
      fetchDetail: async () => Object.assign(makeDetail(job), { result_text: reply }),
    });
    const ctrl = BraidBoard.mountWorkbench(container, adapter);
    await flushMicrotasks();
    container.querySelector('.braid-wb-card').click();
    await flushMicrotasks();
    const lang = container.querySelector('.braid-md-codelang');
    assert.ok(lang, 'a multi-token info string must still open a code block');
    assert.equal(collectText(lang).trim(), 'js');
    assert.match(collectText(container.querySelector('.braid-md-pre')), /const x = 1;/u);
    ctrl.destroy();
  });
});

test('Inspector collapses Job needs attention diagnostic JSON into a callout', async () => {
  await withFakeBoardEnv(async ({ BraidBoard, container }) => {
    const payload = {
      job_id: 'dsh-timeout-1',
      status: 'attention',
      model: 'deepseek-v4.1-flash',
      effort: 'max',
      elapsed_seconds: 3600,
      recovery: { continue: 'braid continue --id dsh-timeout-1 --prompt "Resume"' },
    };
    const rawReply =
      `Job needs attention:\nWorker hard execution limit reached.\n\n` +
      `${JSON.stringify(payload, null, 2)}\n`;
    const job = {
      id: 'dsh-timeout-1',
      target: 'dsh',
      status: 'attention',
      reason: 'hard_timeout',
      model: 'deepseek-v4.1-flash',
      effort: 'max',
      conversation_id: 'sess-timeout-1',
      started_at: '2026-12-06T12:00:00Z',
      prompt_preview: 'Run long audit',
    };
    const adapter = makeAdapter([job], {
      fetchDetail: async () => Object.assign(makeDetail(job), { result_text: rawReply }),
    });
    const ctrl = BraidBoard.mountWorkbench(container, adapter);
    await flushMicrotasks();
    container.querySelector('.braid-wb-card').click();
    await flushMicrotasks();

    const callout = container.querySelector('[data-braid-error="true"]');
    assert.ok(callout, 'Inspector must render structured error callout');
    assert.match(collectText(callout), /Worker hard execution limit reached\./u);
    assert.equal(callout.querySelectorAll('.braid-err-raw').length, 0);

    callout.querySelector('[data-action="raw-diagnostics"]').click();
    await flushMicrotasks();
    const rawPre = container.querySelector('.braid-err-raw');
    assert.ok(rawPre, 'raw diagnostics should expand on toggle');
    assert.match(collectText(rawPre), /"job_id": "dsh-timeout-1"/u);
    ctrl.destroy();
  });
});
