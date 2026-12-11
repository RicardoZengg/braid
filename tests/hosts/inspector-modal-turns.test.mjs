// Wave 2 — multi-round turn chips inside the Board inspector modal: clicking a round switches the
// open modal in place, and crashed/failed rounds read red instead of falling back to the default
// green dot.
import test from 'node:test';
import assert from 'node:assert/strict';
import { collectText, flushMicrotasks, withFakeBoardEnv } from '../helpers/fake-dom.mjs';

const ALL_ENABLED = { agy: true, codex: true, claude: true, dsh: true, grok: true, flow: true };

const makeJob = (id, extra = {}) => ({
  id,
  target: 'codex',
  status: 'done',
  model: 'sol',
  prompt_preview: `Task ${id}`,
  started_at: '2026-12-06T01:00:00Z',
  caller_match: true,
  ...extra,
});

const round1 = makeJob('round-1', { status: 'crashed', prompt_preview: 'Fix the flaky import' });
const round2 = makeJob('round-2', {
  status: 'error',
  target: 'agy',
  model: 'hydrogen',
  prompt_preview: 'Second attempt',
  started_at: '2026-12-06T02:00:00Z',
});
const round3 = makeJob('round-3', {
  status: 'done',
  prompt_preview: 'Third attempt',
  started_at: '2026-12-06T03:00:00Z',
});

// Round 2 is deliberately absent from board.jobs: only the thread summary knows it exists.
const threadTurns = [
  {
    id: 'round-1',
    status: 'crashed',
    target: 'codex',
    model: 'sol',
    elapsed_ms: 61_000,
    prompt_preview: 'Fix the flaky import',
    started_at: round1.started_at,
  },
  {
    id: 'round-2',
    status: 'error',
    target: 'agy',
    model: 'hydrogen',
    elapsed_ms: 0,
    prompt_preview: 'Second attempt',
    started_at: round2.started_at,
  },
  {
    id: 'round-3',
    status: 'done',
    target: 'codex',
    model: 'sol',
    elapsed_ms: 5_000,
    prompt_preview: 'Third attempt',
    started_at: round3.started_at,
  },
];

function createAdapter() {
  const detailCalls = [];
  const adapter = {
    host: 'agy',
    getInitialState: () => ({ workspaceLabel: '/repo', sessionId: 's1' }),
    fetchBoard: async () => ({
      workspace: '/repo',
      enabled_agents: ALL_ENABLED,
      jobs: [round1, round3],
    }),
    fetchDetail: async (id) => {
      detailCalls.push(id);
      return {
        ok: true,
        job_id: id,
        job: [round1, round2, round3].find((job) => job.id === id),
        prompt: `Prompt ${id}`,
        result_text: `Reply ${id}`,
        thread_job_ids: threadTurns.map((turn) => turn.id),
        thread_turns: threadTurns,
      };
    },
  };
  return { adapter, detailCalls };
}

// The thread head (`round-3`) is the second card; `round-1` keeps its own card.
async function openModalFromBoard(container, doc, BraidBoard, adapter) {
  const board = BraidBoard.mount(container, adapter);
  await flushMicrotasks();
  const cards = container.querySelectorAll('.braid-task-card');
  assert.equal(cards.length, 2, 'round-2 must not claim a board card of its own');
  cards[1].querySelector('.braid-row-inspect-btn').click();
  await flushMicrotasks();
  const overlay = doc.body.querySelector('.braid-modal-overlay');
  assert.ok(overlay, 'the inspector modal opens from the board card');
  return { board, overlay };
}

test('turn chips switch the open modal between rounds and tint failed rounds red', async () => {
  await withFakeBoardEnv(async ({ BraidBoard, container, doc }) => {
    const { adapter, detailCalls } = createAdapter();
    const { board, overlay } = await openModalFromBoard(container, doc, BraidBoard, adapter);
    assert.deepEqual(detailCalls, ['round-3'], 'opening the card loads the head round first');

    const chips = () => overlay.querySelectorAll('.braid-turn-chip');
    const dotOf = (chip) => chip.children[0];
    assert.equal(chips().length, 3, 'all three rounds are listed');
    assert.equal(
      overlay.querySelectorAll('.braid-turn-strip').length,
      1,
      'the strip mounts once, not once per render slot'
    );
    assert.match(collectText(chips()[0]), /第 1\/3 轮/u);

    assert.equal(dotOf(chips()[0]).classList.contains('is-error'), true, 'crashed is red');
    assert.equal(dotOf(chips()[0]).classList.contains('is-crashed'), false, 'no raw status class');
    assert.equal(dotOf(chips()[1]).classList.contains('is-error'), true, 'error is red');
    assert.equal(dotOf(chips()[1]).classList.contains('is-crashed'), false);
    assert.equal(dotOf(chips()[2]).classList.contains('is-done'), true, 'done stays green');

    // Round 1: resolved from the board's own job list.
    detailCalls.length = 0;
    chips()[0].click();
    await flushMicrotasks();
    assert.deepEqual(detailCalls, ['round-1']);
    assert.ok(doc.body.querySelector('.braid-modal-overlay'), 'the modal stays open');
    assert.match(collectText(overlay), /Prompt round-1/u);
    assert.match(collectText(overlay), /Reply round-1/u);
    assert.equal(chips()[0].classList.contains('is-active'), true);
    assert.equal(chips()[2].classList.contains('is-active'), false);

    // Round 2: absent from board.jobs, so it resolves through the thread summary hint.
    detailCalls.length = 0;
    chips()[1].click();
    await flushMicrotasks();
    assert.deepEqual(detailCalls, ['round-2']);
    assert.match(collectText(overlay), /Prompt round-2/u);
    assert.match(collectText(overlay), /Reply round-2/u);
    assert.equal(chips()[1].classList.contains('is-active'), true);

    // The already-active round must not re-fetch.
    detailCalls.length = 0;
    chips()[1].click();
    await flushMicrotasks();
    assert.deepEqual(detailCalls, []);

    // Back to round 3, then the modal closes without leaking a second overlay.
    detailCalls.length = 0;
    chips()[2].click();
    await flushMicrotasks();
    assert.deepEqual(detailCalls, ['round-3']);
    assert.match(collectText(overlay), /Reply round-3/u);
    assert.equal(
      container.querySelectorAll('.braid-task-card').length,
      2,
      'board filters untouched'
    );

    doc.emit('keydown', { key: 'Escape' });
    assert.equal(doc.body.querySelectorAll('.braid-modal-overlay').length, 0);
    board.destroy();
  });
});

test('turn chip tooltips carry the status word, duration and prompt preview', async () => {
  await withFakeBoardEnv(async ({ BraidBoard, container, doc }) => {
    const { adapter } = createAdapter();
    const { board, overlay } = await openModalFromBoard(container, doc, BraidBoard, adapter);
    const chips = overlay.querySelectorAll('.braid-turn-chip');

    assert.equal(chips[0].title, '失败 · 1:01 · Fix the flaky import');
    assert.equal(chips[1].title, '失败 · Second attempt', 'a zero duration is omitted');
    assert.equal(chips[2].title, '完成 · 5s · Third attempt');

    doc.emit('keydown', { key: 'Escape' });
    board.destroy();
  });
});
