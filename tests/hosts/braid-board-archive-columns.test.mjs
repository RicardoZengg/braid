import test from 'node:test';
import assert from 'node:assert/strict';
import { collectText, flushMicrotasks, withFakeBoardEnv } from '../helpers/fake-dom.mjs';

// Every card in this sidebar belongs to the calling conversation, so `caller_match` is the flag
// that decides placement; `false` stands for a job delegated by another conversation.
const makeJob = (id, extra = {}) => ({
  id,
  target: 'dsh',
  status: 'done',
  started_at: '2026-12-06T01:00:00Z',
  caller_match: true,
  ...extra,
});

function createAdapter(jobs, calls) {
  return {
    host: 'agy',
    getInitialState: () => ({ workspaceLabel: '/ws', sessionId: 's1' }),
    fetchBoard: async () => ({ workspace: '/ws', jobs }),
    archiveJobs: async (opts) => {
      calls.push(opts);
      return { ok: true, updated: opts.ids };
    },
  };
}

const countCards = (c) => c.querySelectorAll('.braid-task-card').length;
const sessionBadge = (c) => c.querySelector('.braid-session-badge');
const sessionCount = (c) => sessionBadge(c).children[1].textContent;

test('board shows a quiet session counter instead of the workspace/archived tabs', async () => {
  await withFakeBoardEnv(async ({ BraidBoard, container }) => {
    const jobs = [
      makeJob('j-live-1', { prompt_preview: 'Live one' }),
      makeJob('j-live-2', { prompt_preview: 'Live two' }),
      makeJob('j-arch-1', { prompt_preview: 'Archived one', archived_at: '2026-12-06T03:00:00Z' }),
    ];
    const board = BraidBoard.mount(container, createAdapter(jobs, []));
    await flushMicrotasks();

    assert.equal(container.querySelectorAll('.braid-segmented').length, 0, 'no scope switcher');
    assert.equal(container.querySelectorAll('.braid-seg-btn').length, 0, 'no scope tabs');
    assert.ok(sessionBadge(container), 'the current-session badge takes their place');
    assert.match(collectText(sessionBadge(container).children[0]), /本会话|this session/u);
    assert.equal(sessionCount(container), '2');

    assert.equal(countCards(container), 2, 'archived jobs stay out of the session list');
    assert.doesNotMatch(collectText(container), /Archived one/u);

    // The handle keeps a no-op setScope so older host callers cannot crash.
    board.setScope('archived');
    await flushMicrotasks();
    assert.equal(countCards(container), 2);
    board.destroy();
  });
});

test('jobs from other conversations never reach the right sidebar', async () => {
  await withFakeBoardEnv(async ({ BraidBoard, container }) => {
    const jobs = [
      makeJob('mine', { prompt_preview: 'My own task' }),
      makeJob('theirs', { caller_match: false, prompt_preview: 'Someone else task' }),
      makeJob('theirs-archived', {
        caller_match: false,
        archived_at: '2026-12-06T03:00:00Z',
        prompt_preview: 'Other archived task',
      }),
    ];
    const board = BraidBoard.mount(container, createAdapter(jobs, []));
    await flushMicrotasks();

    assert.equal(countCards(container), 1);
    assert.match(collectText(container.querySelector('.braid-task-card')), /My own task/u);
    assert.equal(sessionCount(container), '1');
    board.destroy();
  });
});

test('card archive button removes the job from this session list at once', async () => {
  await withFakeBoardEnv(async ({ BraidBoard, container }) => {
    const calls = [];
    const jobs = [makeJob('j-a', { prompt_preview: 'Task A' })];
    const board = BraidBoard.mount(container, createAdapter(jobs, calls));
    await flushMicrotasks();

    const archiveBtn = container.querySelector('.braid-row-archive-btn');
    assert.ok(archiveBtn, 'expected an archive shortcut on the card');
    assert.equal(archiveBtn.hidden, false);
    assert.equal(archiveBtn.dataset.archived, 'false');

    archiveBtn.click();
    await flushMicrotasks();
    assert.deepEqual(calls.at(-1), { ids: ['j-a'], includeThread: true, archived: true });
    assert.equal(countCards(container), 0, 'the card leaves the session list');
    assert.equal(sessionCount(container), '0');
    assert.match(
      collectText(container.querySelector('.braid-empty-state')),
      /当前会话暂无委派任务|No delegated tasks in this session/u
    );
    board.destroy();
  });
});

test('the empty state points at the workbench for other workspaces and archives', async () => {
  await withFakeBoardEnv(async ({ BraidBoard, container }) => {
    const board = BraidBoard.mount(container, createAdapter([], []));
    await flushMicrotasks();

    const empty = container.querySelector('.braid-empty-state');
    const text = collectText(empty);
    assert.match(text, /当前会话暂无委派任务|No delegated tasks in this session/u);
    assert.match(
      text,
      /其他工作区及已归档记录请在左侧 Braid 工作台查看|Other workspaces and archived records/u
    );
    board.destroy();
  });
});

test('running cards hide the archive shortcut', async () => {
  await withFakeBoardEnv(async ({ BraidBoard, container }) => {
    const jobs = [makeJob('j-run', { status: 'running', started_at: new Date().toISOString() })];
    const board = BraidBoard.mount(container, createAdapter(jobs, []));
    await flushMicrotasks();
    const archiveBtn = container.querySelector('.braid-row-archive-btn');
    assert.ok(archiveBtn);
    assert.equal(archiveBtn.hidden, true);
    board.destroy();
  });
});

test('the badge counts collapsed threads, so it always equals the visible cards', async () => {
  await withFakeBoardEnv(async ({ BraidBoard, container }) => {
    const jobs = [
      makeJob('t1-turn-1', { prompt_preview: 'Thread one' }),
      makeJob('t1-turn-2', { prompt_preview: 'Thread one', continued_from: 't1-turn-1' }),
      makeJob('t2-turn-1', { prompt_preview: 'Thread two' }),
      makeJob('t2-turn-2', { prompt_preview: 'Thread two', continued_from: 't2-turn-1' }),
      ...Array.from({ length: 9 }, (_, i) => makeJob(`single-${i}`, { prompt_preview: `S${i}` })),
      makeJob('a1-turn-1', { archived_at: '2026-12-06T03:00:00Z' }),
      makeJob('a1-turn-2', { continued_from: 'a1-turn-1', archived_at: '2026-12-06T03:00:00Z' }),
    ];
    const board = BraidBoard.mount(container, createAdapter(jobs, []));
    await flushMicrotasks();

    // 13 raw jobs: 11 live threads (two 2-turn conversations) plus one archived pair.
    assert.equal(sessionCount(container), '11');
    assert.equal(countCards(container), 11, 'badge count equals the visible card count');
    assert.equal(container.querySelector('.braid-board-filter').hidden, false);

    board.destroy();
  });
});

test('the filter row hides itself while the session has fewer than four jobs', async () => {
  await withFakeBoardEnv(async ({ BraidBoard, container }) => {
    const board = BraidBoard.mount(container, createAdapter([makeJob('only')], []));
    await flushMicrotasks();
    assert.equal(container.querySelector('.braid-board-filter').hidden, true);
    board.destroy();
  });
});
