import test from 'node:test';
import assert from 'node:assert/strict';
import { collectText, flushMicrotasks, withFakeBoardEnv } from '../helpers/fake-dom.mjs';

const makeJob = (id, extra = {}) => ({
  id,
  target: 'dsh',
  status: 'done',
  started_at: '2026-12-06T01:00:00Z',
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

const segButtons = (c) => c.querySelectorAll('.braid-seg-btn');
const segCount = (c, index) => segButtons(c)[index].children[1].textContent;
const countCards = (c) => c.querySelectorAll('.braid-task-card').length;

test('board splits into workspace and archived columns with accurate counters', async () => {
  await withFakeBoardEnv(async ({ BraidBoard, container }) => {
    const jobs = [
      makeJob('j-live-1', { prompt_preview: 'Live one' }),
      makeJob('j-live-2', { prompt_preview: 'Live two' }),
      makeJob('j-arch-1', { prompt_preview: 'Archived one', archived_at: '2026-12-06T03:00:00Z' }),
    ];
    const board = BraidBoard.mount(container, createAdapter(jobs, []));
    await flushMicrotasks();

    assert.equal(segButtons(container).length, 2, 'only two scope tabs remain');
    assert.match(collectText(segButtons(container)[0]), /工作区|Workspace/u);
    assert.match(collectText(segButtons(container)[1]), /已归档|Archived/u);
    assert.equal(segCount(container, 0), '2');
    assert.equal(segCount(container, 1), '1');

    // The workspace column never lists archived jobs.
    assert.equal(countCards(container), 2);
    assert.doesNotMatch(collectText(container), /Archived one/u);

    segButtons(container)[1].click();
    await flushMicrotasks();
    assert.equal(countCards(container), 1);
    assert.match(collectText(container.querySelector('.braid-task-card')), /Archived one/u);

    segButtons(container)[0].click();
    await flushMicrotasks();
    assert.equal(countCards(container), 2);
    board.destroy();
  });
});

test('card archive button moves a job between the two columns', async () => {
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
    assert.equal(countCards(container), 0, 'card left the workspace column');
    assert.equal(segCount(container, 0), '0');
    assert.equal(segCount(container, 1), '1');

    segButtons(container)[1].click();
    await flushMicrotasks();
    assert.equal(countCards(container), 1);
    const archivedBtn = container.querySelector('.braid-row-archive-btn');
    assert.equal(archivedBtn.dataset.archived, 'true');

    archivedBtn.click();
    await flushMicrotasks();
    assert.deepEqual(calls.at(-1), { ids: ['j-a'], includeThread: true, archived: false });
    assert.equal(countCards(container), 0, 'card left the archived column');
    assert.match(collectText(container.querySelector('.braid-empty-state')), /已归档|Archived/u);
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

test('scope counters follow collapsed threads, so multi-turn jobs never inflate them', async () => {
  await withFakeBoardEnv(async ({ BraidBoard, container }) => {
    const jobs = [
      makeJob('t1-turn-1', { prompt_preview: 'Thread one' }),
      makeJob('t1-turn-2', { prompt_preview: 'Thread one', continued_from: 't1-turn-1' }),
      makeJob('t2-turn-1', { prompt_preview: 'Thread two' }),
      makeJob('t2-turn-2', { prompt_preview: 'Thread two', continued_from: 't2-turn-1' }),
      ...Array.from({ length: 9 }, (_, i) => makeJob(`single-${i}`, { prompt_preview: `S${i}` })),
      makeJob('a1-turn-1', { archived_at: '2026-12-06T03:00:00Z' }),
      makeJob('a1-turn-2', { continued_from: 'a1-turn-1', archived_at: '2026-12-06T03:00:00Z' }),
      makeJob('a2-single', { archived_at: '2026-12-06T03:00:00Z' }),
    ];
    const board = BraidBoard.mount(container, createAdapter(jobs, []));
    await flushMicrotasks();

    // 13 raw jobs collapse into 11 workspace threads (two of them are 2-turn conversations).
    assert.equal(segCount(container, 0), '11');
    assert.equal(countCards(container), 11, 'badge count equals the visible card count');
    assert.equal(segCount(container, 1), '2', 'the archived pair counts once');

    segButtons(container)[1].click();
    await flushMicrotasks();
    assert.equal(countCards(container), 2);
    board.destroy();
  });
});
