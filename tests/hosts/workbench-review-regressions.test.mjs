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
    const ctrl = BraidBoard.mountWorkbench(container, adapter);
    try {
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
      btn.click();
      await flushMicrotasks();
      assert.deepEqual(calls, [false]);
      const strip = container.querySelector('.braid-set-wt-confirm');
      assert.match(collectText(strip), /2/u, 'confirm prompt must carry the dirty count');
      const force = strip.querySelector('[data-action="force-cleanup-worktree"]');
      force.click();
      force.click();
      await flushMicrotasks();
      assert.deepEqual(calls, [false, true]);
      assert.ok(doc.body.querySelector('.braid-toast-ok'), 'cleanup success toast');
    } finally {
      ctrl.destroy();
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

test('Inspector unifies attention card with calm tone and folded diagnostics', async () => {
  await withFakeBoardEnv(async ({ BraidBoard, container }) => {
    const payload = {
      job_id: 'dsh-timeout-1',
      status: 'attention',
      reason: 'hard_timeout',
      model: 'deepseek-v4.1-flash',
      effort: 'max',
      elapsed_seconds: 2700,
      recovery: {
        suggested_timeout: '90m',
        at_timeout_ceiling: false,
        continue: 'braid continue --id dsh-timeout-1 --timeout 90m --prompt "Resume"',
        note:
          'Ask the user whether to continue with a larger timeout (suggested: 90m) ' +
          'or inspect the workspace first.',
      },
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
      fetchDetail: async () =>
        Object.assign(makeDetail(job), {
          result_text: rawReply,
          diagnostics: { recovery: payload.recovery },
        }),
    });
    const ctrl = BraidBoard.mountWorkbench(container, adapter);
    await flushMicrotasks();
    container.querySelector('.braid-wb-card').click();
    await flushMicrotasks();

    const banner = container.querySelector('.braid-rec-banner.is-attention');
    assert.ok(banner, 'attention job must render a calm is-attention recovery card');
    assert.equal(banner.dataset.braidRecoveryTone, 'attention');
    assert.ok(container.querySelector('.braid-wb-dot.is-attention'), 'sidebar dot must be amber');
    // Must not stack a second error callout box below the recovery card.
    assert.equal(container.querySelectorAll('.braid-err-callout').length, 0);
    const bannerText = collectText(banner);
    assert.doesNotMatch(bannerText, /Ask the user whether/u);
    assert.doesNotMatch(bannerText, /timeout: 90m/u);
    assert.match(bannerText, /90m/u);
    assert.equal(banner.querySelectorAll('.braid-err-raw').length, 0);

    // Expanding the lifecycle stepper must show attention tone rather than red error steps.
    container.querySelector('.braid-exec-summary-btn').click();
    await flushMicrotasks();
    assert.ok(container.querySelector('.braid-stepper-node.is-attention'));
    assert.equal(container.querySelectorAll('.braid-stepper-node.is-error').length, 0);

    container
      .querySelector('.braid-rec-banner')
      .querySelector('[data-action="raw-diagnostics"]')
      .click();
    await flushMicrotasks();
    const rawPre = container.querySelector('.braid-rec-banner')?.querySelector('.braid-err-raw');
    assert.ok(rawPre, 'raw diagnostics should expand inline inside the recovery card');
    assert.match(collectText(rawPre), /"job_id": "dsh-timeout-1"/u);
    ctrl.destroy();
  });
});

test('Recovery card falls back to plain buttons when no timeout is suggested', async () => {
  await withFakeBoardEnv(async ({ BraidBoard, container }) => {
    const recovery = {
      suggested_timeout: null,
      at_timeout_ceiling: false,
      continue: 'braid continue --id agy-native-1 --prompt "Resume"',
      restart: 'braid restart agy-native-1',
      note:
        'The target reported its own timeout, not a Braid wall-clock deadline; inspect the ' +
        'driver output, the log and the network before adding time.',
    };
    const job = {
      id: 'agy-native-1',
      target: 'agy',
      status: 'attention',
      reason: 'response_timeout',
      conversation_id: 'sess-native-1',
      started_at: '2026-12-06T12:00:00Z',
      prompt_preview: 'Long audit',
    };
    const adapter = makeAdapter([job], {
      fetchDetail: async () => Object.assign(makeDetail(job), { diagnostics: { recovery } }),
    });
    const ctrl = BraidBoard.mountWorkbench(container, adapter);
    await flushMicrotasks();
    container.querySelector('.braid-wb-card').click();
    await flushMicrotasks();

    const banner = container.querySelector('.braid-rec-banner.is-attention');
    assert.ok(banner, 'a native timeout must still render the attention card');
    const bannerText = collectText(banner);
    assert.doesNotMatch(bannerText, /\(\s*\)/u, 'no empty parentheses when nothing is suggested');
    assert.doesNotMatch(bannerText, /NaN|undefined|--timeout null/u);
    const labels = [...banner.querySelectorAll('.braid-ins-btn')].map(collectText);
    assert.ok(labels.length >= 2, `continue and retry must render, got: ${labels.join(' | ')}`);
    for (const label of labels) assert.doesNotMatch(label, /[()]/u);
    ctrl.destroy();
  });
});

test('Inspector renders is-error card and narrow sidebar tags attention callout', async () => {
  await withFakeBoardEnv(async ({ BraidBoard, container }) => {
    const errPayload = {
      job_id: 'codex-err-1',
      status: 'error',
      reason: 'target_error',
      model: 'gpt-5.4',
    };
    const errReply =
      `Job failed:\nAPI key rejected (401).\n\n` + `${JSON.stringify(errPayload, null, 2)}\n`;
    const errJob = {
      id: 'codex-err-1',
      target: 'codex',
      status: 'error',
      reason: 'target_error',
      model: 'gpt-5.4',
      started_at: '2026-12-06T12:00:00Z',
      prompt_preview: 'Run review',
    };
    const wbAdapter = makeAdapter([errJob], {
      fetchDetail: async () => Object.assign(makeDetail(errJob), { result_text: errReply }),
    });
    const wb = BraidBoard.mountWorkbench(container, wbAdapter);
    await flushMicrotasks();
    container.querySelector('.braid-wb-card').click();
    await flushMicrotasks();

    const errBanner = container.querySelector('.braid-rec-banner.is-error');
    assert.ok(errBanner, 'failed job must render is-error recovery card');
    assert.equal(errBanner.dataset.braidRecoveryTone, 'error');
    assert.equal(container.querySelectorAll('.braid-err-callout').length, 0);
    assert.match(collectText(errBanner), /API key rejected \(401\)\./u);
    wb.destroy();

    const attnPayload = { job_id: 'dsh-attn-2', status: 'attention', reason: 'hard_timeout' };
    const attnReply =
      `Job needs attention:\nWorker hard execution limit reached.\n\n` +
      `${JSON.stringify(attnPayload, null, 2)}\n`;
    const sb = BraidBoard.mount(container, {
      host: 'dsh',
      fetchBoard: async () => ({
        workspace: '/ws',
        jobs: [
          {
            id: 'dsh-attn-2',
            target: 'dsh',
            status: 'attention',
            started_at: '2026-12-06T12:00:00Z',
            caller_match: true,
            prompt_preview: 'Long task',
          },
        ],
      }),
      fetchDetail: async () => ({ ok: true, prompt: 'Long task', result_text: attnReply }),
    });
    await flushMicrotasks();
    container.querySelector('.braid-task-summary').click();
    await flushMicrotasks();
    assert.ok(
      container.querySelector('.braid-task-status.is-attention'),
      'narrow sidebar status pill must use calm attention tone'
    );
    const sbCallout = container.querySelector('.braid-err-callout.is-attention');
    assert.ok(sbCallout, 'narrow sidebar must tag attention diagnostics with is-attention');
    assert.equal(sbCallout.dataset.braidTone, 'attention');
    sb.destroy();
  });
});
