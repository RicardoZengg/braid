import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { collectText, flushMicrotasks, withFakeBoardEnv } from '../helpers/fake-dom.mjs';
import { listWorkspaceBoard } from '../helpers/native.mjs';
import { withTempWorkspace } from '../helpers/sidebar.mjs';
import { updateState, workspaceStateDir } from '../helpers/state.mjs';

async function withIsolatedWorkspace(fn) {
  return withTempWorkspace(async ({ repo, home }) => {
    const prevConfigDir = process.env.BRAID_CONFIG_DIR;
    process.env.BRAID_CONFIG_DIR = home;
    try {
      return await fn({ repo, home });
    } finally {
      if (prevConfigDir === undefined) delete process.env.BRAID_CONFIG_DIR;
      else process.env.BRAID_CONFIG_DIR = prevConfigDir;
    }
  });
}

test('BraidBoard pauses when hidden/collapsed and resumes via visibility & observer', async () => {
  await withFakeBoardEnv(async ({ BraidBoard, doc, container, timeouts, observers }) => {
    let notify;
    const pending = [];
    let fetchCount = 0;
    const board = BraidBoard.mount(container, {
      host: 'dsh',
      getInitialState: () => ({ workspaceLabel: '', sessionId: 's1' }),
      subscribe: (cb) => {
        notify = cb;
        return () => {};
      },
      fetchBoard: () => {
        fetchCount += 1;
        return new Promise((resolve) => pending.push(resolve));
      },
    });
    assert.equal(fetchCount, 1);
    assert.equal(observers.length, 1);

    // Hide document while fetch #1 is in flight and switch session: must NOT stall inFlight
    doc.hidden = true;
    doc.emit('visibilitychange');
    notify({ sessionId: 's2' });
    pending.shift()({ workspace: '/w1', caller_session_id: 's1', jobs: [] });
    await new Promise((r) => process.nextTick(r));
    assert.equal(timeouts.size, 0);
    assert.equal(fetchCount, 1);

    // Showing document resumes immediately with fetch #2 and schedules 8s idle poll
    doc.hidden = false;
    doc.emit('visibilitychange');
    assert.equal(fetchCount, 2);
    pending.shift()({ workspace: '/w2', caller_session_id: 's2', jobs: [] });
    await new Promise((r) => process.nextTick(r));
    assert.equal([...timeouts.values()].find((t) => !t.interval)?.ms, 8000);

    // Collapsing sidebar (empty rects + observer not intersecting) pauses polling
    container.rects = [];
    observers[0].trigger(false);
    assert.equal(timeouts.size, 0);

    // Expanding sidebar resumes immediately via IntersectionObserver and uses 2s running poll
    container.rects = [{ width: 320, height: 600 }];
    observers[0].trigger(true);
    assert.equal(fetchCount, 3);
    pending.shift()({
      workspace: '/w2',
      caller_session_id: 's2',
      jobs: [{ id: 'j1', target: 'codex', status: 'running', started_at: '2026-01-01T00:00:00Z' }],
    });
    await new Promise((r) => process.nextTick(r));
    assert.equal([...timeouts.values()].find((t) => !t.interval)?.ms, 2000);

    // Disconnecting container also prevents polling
    container.isConnected = false;
    observers[0].trigger(false);
    assert.equal(timeouts.size, 0);

    board.destroy();
    assert.equal(timeouts.size, 0);
    assert.equal(observers[0].disconnected, true);
    assert.equal(doc.listenerCount('visibilitychange'), 0);
  });
});

test('BraidBoard keeps detail DOM and scrollTop across running polls and updates', async () => {
  await withFakeBoardEnv(async ({ BraidBoard, doc, container }) => {
    const longPrompt = Array.from({ length: 12 }, (_, i) => `${i + 1}. Long prompt line`).join(
      '\n'
    );
    const longReply1 = Array.from({ length: 10 }, (_, i) => `- Step ${i + 1} initial output`).join(
      '\n'
    );
    const longReply2 = `${longReply1}\n- Step 11 streamed output`;

    let liveJob = {
      id: 'agy-run-1',
      target: 'agy',
      status: 'running',
      started_at: '2026-01-01T00:00:00Z',
      caller_match: true,
      prompt_preview: '1. Long prompt line',
      recent_activities: [{ tool: 'read_file', detail: 'a.ts' }],
      touched_files: ['/tmp/a.ts'],
      latest_text: longReply1,
    };
    let liveDetail = {
      ok: true,
      prompt: longPrompt,
      progress: {
        recent_activities: liveJob.recent_activities,
        touched_files: liveJob.touched_files,
        latest_text: longReply1,
      },
    };

    const board = BraidBoard.mount(container, {
      host: 'agy',
      getInitialState: () => ({ workspaceLabel: '/ws', sessionId: 's1' }),
      fetchBoard: async () => ({
        workspace: '/ws',
        caller_session_id: 's1',
        jobs: [liveJob],
      }),
      fetchDetail: async () => liveDetail,
    });
    await flushMicrotasks();

    // Expand job card, then expand both query and reply viewports and scroll them down
    container.querySelector('.braid-task-summary').click();
    await flushMicrotasks();
    const detailWrap = container.querySelector('.braid-task-detail');
    const queryVp = container.querySelector('.braid-qa-viewport[data-kind="query"]');
    const replyVp = container.querySelector('.braid-qa-viewport[data-kind="reply"]');
    const expandBars = container.querySelectorAll('.braid-expand-bar');
    expandBars[0].click();
    expandBars[1].click();

    assert.equal(queryVp.dataset.state, 'expanded');
    assert.equal(replyVp.dataset.state, 'expanded');
    queryVp.scrollTop = 180;
    replyVp.scrollTop = 95;
    const queryWritesBefore = queryVp.textWrites;

    // Poll #1: identical payload must not oscillate detailLoading or rewrite viewports
    await board.refresh();
    await flushMicrotasks();
    assert.equal(container.querySelector('.braid-task-detail'), detailWrap);
    assert.equal(container.querySelector('.braid-qa-viewport[data-kind="query"]'), queryVp);
    assert.equal(queryVp.scrollTop, 180);
    assert.equal(replyVp.scrollTop, 95);
    assert.equal(queryVp.textWrites, queryWritesBefore);

    // Poll #2: new tool activity + touched file + streamed reply text keep DOM & scrollTop
    liveJob = {
      ...liveJob,
      recent_activities: [
        { tool: 'read_file', detail: 'a.ts' },
        { tool: 'edit_file', detail: 'b.ts' },
      ],
      touched_files: ['/tmp/a.ts', '/tmp/b.ts'],
      latest_text: longReply2,
    };
    liveDetail = {
      ...liveDetail,
      progress: {
        recent_activities: liveJob.recent_activities,
        touched_files: liveJob.touched_files,
        latest_text: longReply2,
      },
    };
    await board.refresh();
    await flushMicrotasks();
    assert.equal(container.querySelector('.braid-task-detail'), detailWrap);
    assert.equal(container.querySelector('.braid-qa-viewport[data-kind="query"]'), queryVp);
    assert.equal(container.querySelector('.braid-qa-viewport[data-kind="reply"]'), replyVp);
    assert.equal(queryVp.scrollTop, 180);
    assert.equal(replyVp.scrollTop, 95);
    assert.equal(queryVp.textWrites, queryWritesBefore);
    // Touched files start collapsed behind the files pill; clicking expands them cleanly.
    assert.equal(container.querySelectorAll('.braid-file-pill').length, 0);
    container.querySelector('.braid-trace-meta').click();
    assert.equal(container.querySelectorAll('.braid-file-pill').length, 2);

    // Language toggle + copy click read latest text and preserve viewport scrollTop
    container.querySelector('.braid-lang-btn').click();
    assert.equal(queryVp.scrollTop, 180);
    assert.equal(replyVp.scrollTop, 95);
    const replyCard = container.querySelector('.braid-qa-card[data-kind="reply"]');
    replyCard.querySelectorAll('.braid-link-btn')[1].click();
    await flushMicrotasks();
    assert.equal(doc.copied.at(-1), longReply2);
    assert.equal(queryVp.scrollTop, 180);
    assert.equal(replyVp.scrollTop, 95);

    // Collapsing query resets its scrollTop so the collapsed preview shows the top
    expandBars[0].click();
    assert.equal(queryVp.dataset.state, 'collapsed');
    assert.equal(queryVp.scrollTop, 0);
    assert.equal(replyVp.scrollTop, 95);

    // Transitioning to terminal hides cancel button without tearing down the detail drawer
    liveJob = { ...liveJob, status: 'done', finished_at: '2026-01-01T00:05:00Z' };
    liveDetail = { ...liveDetail, result_text: `${longReply2}\n- Done` };
    await board.refresh();
    await flushMicrotasks();
    assert.equal(container.querySelector('.braid-task-detail'), detailWrap);
    assert.equal(container.querySelector('.braid-cancel-btn').hidden, true);
    assert.equal(replyVp.scrollTop, 95);

    board.destroy();
  });
});

test('BraidBoard keeps scroll on reorder and settles queued/failed detail fetches', async () => {
  await withFakeBoardEnv(async ({ BraidBoard, doc, container }) => {
    const longPrompt = Array.from({ length: 10 }, (_, i) => `Line ${i + 1} prompt`).join('\n');
    const longReply = Array.from({ length: 10 }, (_, i) => `- Line ${i + 1} reply`).join('\n');
    let jobs = [
      { id: 'j-top', target: 'agy', status: 'running', caller_match: true },
      { id: 'j-bot', target: 'codex', status: 'running', caller_match: true },
    ];
    const resolvers = new Map();
    const board = BraidBoard.mount(container, {
      host: 'agy',
      getInitialState: () => ({ workspaceLabel: '/ws', sessionId: 's1' }),
      fetchBoard: async () => ({ workspace: '/ws', caller_session_id: 's1', jobs }),
      fetchDetail: (id) =>
        new Promise((resolve, reject) => {
          if (!resolvers.has(id)) resolvers.set(id, []);
          resolvers.get(id).push({ resolve, reject });
        }),
    });
    await flushMicrotasks();

    // Expand bottom card, load detail, expand both viewports, and scroll them down
    container.querySelectorAll('.braid-task-summary')[1].click();
    resolvers
      .get('j-bot')
      .shift()
      .resolve({
        ok: true,
        prompt: longPrompt,
        progress: { latest_text: longReply },
      });
    await flushMicrotasks();
    const botCard = container.querySelectorAll('.braid-task-card')[1];
    const qVp = botCard.querySelector('.braid-qa-viewport[data-kind="query"]');
    const rVp = botCard.querySelector('.braid-qa-viewport[data-kind="reply"]');
    botCard.querySelectorAll('.braid-expand-bar').forEach((b) => b.click());
    qVp.scrollTop = 140;
    rVp.scrollTop = 85;

    // Reorder: j-bot moves above j-top (insertBefore resets descendants unless restored)
    jobs = [
      { id: 'j-bot', target: 'codex', status: 'running', caller_match: true },
      { id: 'j-top', target: 'agy', status: 'done', caller_match: true },
    ];
    await board.refresh();
    assert.equal(qVp.scrollTop, 140);
    assert.equal(rVp.scrollTop, 85);

    // While j-bot detail fetch is in flight, j-bot finishes AND sidebar hides: 0 hidden fetches
    jobs = [
      { id: 'j-bot', target: 'codex', status: 'done', caller_match: true },
      { id: 'j-top', target: 'agy', status: 'done', caller_match: true },
    ];
    await board.refresh();
    assert.equal(resolvers.get('j-bot').length, 1);
    doc.hidden = true;
    doc.emit('visibilitychange');
    resolvers
      .get('j-bot')
      .shift()
      .resolve({
        ok: true,
        prompt: longPrompt,
        progress: { latest_text: '' },
      });
    await flushMicrotasks();
    assert.equal(resolvers.get('j-bot').length, 0);

    // Reopening sidebar drains the queued terminal fetch; failure clears loadingDetail
    doc.hidden = false;
    doc.emit('visibilitychange');
    await flushMicrotasks();
    assert.equal(resolvers.get('j-bot').length, 1);
    container.querySelector('.braid-lang-btn').click();
    assert.match(collectText(rVp), /Loading record|正在读取记录/);
    resolvers.get('j-bot').shift().reject(new Error('network blip'));
    await flushMicrotasks();
    assert.doesNotMatch(collectText(rVp), /Loading record|正在读取记录/);

    board.destroy();
  });
});

test('BraidBoard renders GFM tables, nested links, copy, and blocks unsafe URLs', async () => {
  await withFakeBoardEnv(async ({ BraidBoard, doc }) => {
    const md = [
      '## Summary',
      '',
      '| 维度 | Agent Deck | Braid |',
      '| :--- | :---: | ---: |',
      '| 核心 | ([`src/server.mjs`](https://github.com/org/repo/blob/main/src/server.mjs)) | 零依赖 |',
      '',
      'Unsafe: [click me](javascript:alert(1))',
      '',
      '> Quoted note',
      '',
      '---',
      '',
      '- [x] Done item',
      '- [ ] Pending item',
      '',
      '1. First',
      '2. Second',
      '',
      '```js',
      'console.log("hi");',
      '```',
    ].join('\n');

    const rendered = BraidBoard.renderFormattedMarkdown(md, {
      copyLabel: 'Copy',
      copiedLabel: 'Copied',
    });

    const tables = rendered.querySelectorAll('.braid-md-table');
    assert.equal(tables.length, 1);
    const links = rendered.querySelectorAll('.braid-md-link');
    assert.equal(links.length, 1);
    assert.equal(links[0].href, 'https://github.com/org/repo/blob/main/src/server.mjs');
    assert.equal(links[0].querySelectorAll('.braid-md-code-inline').length, 1);
    assert.ok(!links.some((a) => String(a.href || '').startsWith('javascript:')));

    assert.equal(rendered.querySelectorAll('.braid-md-quote').length, 1);
    assert.equal(rendered.querySelectorAll('.braid-md-hr').length, 1);
    assert.equal(rendered.querySelectorAll('.braid-md-task-box[data-checked="true"]').length, 1);
    assert.equal(rendered.querySelectorAll('.braid-md-list.is-ordered').length, 1);

    const codeCopy = rendered.querySelector('.braid-md-code-copy');
    assert.ok(codeCopy);
    codeCopy.click();
    await flushMicrotasks();
    assert.equal(doc.copied.at(-1), 'console.log("hi");');
  });
});

function createToggleBoardFixture() {
  const deleteCalls = [];
  const patchCalls = [];
  const detailCalls = [];
  let jobs = [
    {
      id: 'agy-solo',
      target: 'agy',
      status: 'done',
      caller_host: 'dsh',
      caller_match: true,
      thread_size: 1,
      prompt_preview: 'Solo prompt',
    },
    {
      id: 'codex-thread',
      target: 'codex',
      status: 'done',
      caller_match: true,
      thread_size: 3,
      prompt_preview: 'Threaded prompt',
    },
  ];
  const baseEnabled = { agy: true, codex: true, claude: false, dsh: true, grok: false };
  const adapter = {
    host: 'dsh',
    getInitialState: () => ({ workspaceLabel: '/ws', sessionId: 's1' }),
    fetchBoard: async () => ({
      workspace: '/ws',
      caller_session_id: 's1',
      enabled_agents: baseEnabled,
      jobs,
    }),
    fetchDetail: async (id, opts) => {
      detailCalls.push({ id, full: Boolean(opts && opts.full) });
      return {
        ok: true,
        full: Boolean(opts && opts.full),
        prompt: 'Clean task prompt',
        has_envelope: true,
        envelope: '[braid delegation context]\nrepo: /ws',
        result_text: '| a | b |\n| --- | --- |\n| 1 | 2 |',
        result_truncated: !(opts && opts.full),
      };
    },
    deleteJobs: async (payload) => {
      deleteCalls.push(payload);
      jobs = jobs.filter((j) => !payload.ids.includes(j.id));
      return { ok: true, deleted: payload.ids, skipped_running: [], not_found: [] };
    },
    patchSettings: async (patch) => {
      patchCalls.push(patch);
      return { ok: true, enabled_agents: { ...baseEnabled, codex: false } };
    },
  };
  return { adapter, deleteCalls, patchCalls, detailCalls };
}

test('BraidBoard handles agent toggles, raw mode, full load, and delete confirms', async () => {
  await withFakeBoardEnv(async ({ BraidBoard, container }) => {
    const { adapter, deleteCalls, patchCalls, detailCalls } = createToggleBoardFixture();
    const board = BraidBoard.mount(container, adapter);
    await flushMicrotasks();

    assert.equal(container.querySelector('.braid-quick-strip'), null);
    assert.equal(container.querySelectorAll('.braid-cap-pill').length, 0);
    container.querySelector('.braid-gear-btn').click();
    const codexToggle = container.querySelector('.braid-agent-toggle[data-target="codex"]');
    assert.ok(codexToggle);
    assert.equal(codexToggle.dataset.enabled, 'true');
    codexToggle.click();
    await flushMicrotasks();
    assert.deepEqual(patchCalls[0], { agents: { codex: { enabled: false } } });
    assert.equal(
      container.querySelector('.braid-agent-toggle[data-target="codex"]').dataset.enabled,
      'false'
    );

    const cards = container.querySelectorAll('.braid-task-card');
    cards[0].querySelector('.braid-task-summary').click();
    await flushMicrotasks();
    assert.equal(cards[0].querySelectorAll('.braid-md-table').length, 1);

    const envBox = cards[0].querySelector('.braid-envelope-box');
    assert.equal(envBox.hidden, true);
    cards[0].querySelector('.braid-link-btn[data-action="envelope"]').click();
    assert.equal(envBox.hidden, false);
    assert.match(envBox.textContent, /braid delegation context/u);

    cards[0].querySelector('.braid-link-btn[data-action="mode"]').click();
    assert.equal(cards[0].querySelectorAll('.braid-md-raw').length, 1);
    // Truncation and expand are now ONE unified footer control that loads the full text.
    const replyCard = cards[0].querySelector('.braid-qa-card[data-kind="reply"]');
    assert.equal(cards[0].querySelectorAll('.braid-trunc-bar').length, 0);
    const replyExpandBar = replyCard.querySelector('.braid-expand-bar');
    assert.equal(replyExpandBar.hidden, false);
    replyExpandBar.click();
    await flushMicrotasks();
    assert.equal(detailCalls.at(-1).full, true);

    const soloDelBtn = cards[0].querySelector('.braid-row-del-btn');
    soloDelBtn.click();
    assert.equal(soloDelBtn.dataset.confirm, 'true');
    assert.equal(deleteCalls.length, 0);
    soloDelBtn.click();
    await flushMicrotasks();
    assert.deepEqual(deleteCalls[0].ids, ['agy-solo']);

    const threadCard = container.querySelector('.braid-task-card');
    threadCard.querySelector('.braid-row-del-btn').click();
    const confirmBar = threadCard.querySelector('.braid-del-confirm-bar');
    assert.equal(confirmBar.hidden, false);
    confirmBar.querySelector('.braid-del-btn-danger').click();
    await flushMicrotasks();
    assert.equal(deleteCalls[1].includeThread, true);
    assert.deepEqual(deleteCalls[1].ids, ['codex-thread']);
    board.destroy();
  });
});

test('settled result files yield clean lead-first summaries without Markdown noise', async () => {
  await withIsolatedWorkspace(async ({ repo }) => {
    const dir = workspaceStateDir(repo);
    const jobsDir = path.join(dir, 'jobs');
    fs.mkdirSync(jobsDir, { recursive: true });
    const id = 'agy-md';
    const resultFile = path.join(jobsDir, `${id}.result.md`);
    const specFile = path.join(jobsDir, `${id}.spec.json`);
    fs.writeFileSync(
      resultFile,
      [
        'Status: DONE',
        '',
        '<!-- internal note -->',
        '## 主要改动',
        '',
        '`src/board-cache.mjs` 新增 **stripMarkdownPreview**，[卡片预览](https://example.com) 改为导语优先。',
        '第二行补充 `readResultSummaryCached` 的缓存行为。',
        '',
        '- **Step 03** raw bullet must not leak',
        '',
        '---',
        '[braid workspace delta]',
        '- M src/board-cache.mjs',
      ].join('\n')
    );
    fs.writeFileSync(`${resultFile}.status.json`, '{"status":"done"}');
    fs.writeFileSync(specFile, JSON.stringify({ prompt: '## Fix `braid_result` **card** layout' }));
    updateState((state) => {
      state.jobs.push({
        id,
        target: 'agy',
        status: 'done',
        cwd: repo,
        started_at: '2026-12-18T00:00:00Z',
        finished_at: '2026-12-18T00:01:00Z',
        result_file: resultFile,
        spec_file: specFile,
      });
    }, repo);

    // A settled board row exposes the lead summary as `latest_text`; titles lose raw markup too.
    const board = listWorkspaceBoard(repo);
    const settled = board.jobs.find((job) => job.id === id);
    assert.match(settled.latest_text, /src\/board-cache\.mjs 新增 stripMarkdownPreview/u);
    assert.match(settled.latest_text, /卡片预览/u);
    assert.match(settled.latest_text, /readResultSummaryCached/u);
    assert.doesNotMatch(
      settled.latest_text,
      /`|\*\*|Status: DONE|## 主要改动|Step 03|workspace delta/u
    );
    assert.equal(settled.prompt_preview, 'Fix braid_result card layout');

    fs.writeFileSync(resultFile, 'Status: DONE\n\nUpdated lead summary.\n');
    const updated = listWorkspaceBoard(repo);
    assert.equal(updated.jobs.find((job) => job.id === id).latest_text, 'Updated lead summary.');
    assert.notEqual(updated.etag, board.etag);
  });
});
