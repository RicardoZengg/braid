import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { flushMicrotasks, withFakeBoardEnv } from '../helpers/fake-dom.mjs';
import { ROOT_DIR } from '../helpers/paths.mjs';
import * as cliExports from '../../src/cli.mjs';

const UI_SHARED_PATH = path.join(ROOT_DIR, 'src', 'ui', 'parts', 'ui-shared.js');

function loadUiShared(exportExpr) {
  const code = fs.readFileSync(UI_SHARED_PATH, 'utf8');
  const timers = [];
  let now = 1000;
  let nextId = 1;
  const ctx = vm.createContext({
    console,
    Date: { now: () => now },
    setTimeout: (fn, ms = 0) => {
      const id = nextId++;
      timers.push({ id, fn, at: now + Math.max(0, ms), canceled: false });
      return id;
    },
    clearTimeout: (id) => {
      const item = timers.find((t) => t.id === id);
      if (item) item.canceled = true;
    },
  });
  vm.runInContext(`${code}\n;globalThis.__export = ${exportExpr};`, ctx);
  const advance = (ms) => {
    now += ms;
    while (true) {
      const due = timers
        .filter((t) => !t.canceled && t.at <= now)
        .sort((a, b) => a.at - b.at || a.id - b.id);
      if (!due.length) break;
      const item = due[0];
      item.canceled = true;
      item.fn();
    }
  };
  return { exported: ctx.__export, advance, timers };
}

test('P1-13: createRefreshThrottler coalesces bursts and cancels cleanly', async () => {
  let runs = 0;
  let resolveRun = null;
  const { exported: createRefreshThrottler, advance } = loadUiShared('createRefreshThrottler');
  const throttler = createRefreshThrottler(
    () => {
      runs += 1;
      return new Promise((resolve) => {
        resolveRun = resolve;
      });
    },
    { minIntervalMs: 150 }
  );

  // Burst 10 synchronous triggers -> collapses to one leading run.
  for (let i = 0; i < 10; i += 1) throttler.trigger();
  advance(0);
  assert.equal(runs, 1);
  assert.equal(throttler.isPending(), true);

  // Burst 6 more triggers while run 1 is in flight -> collapses to one trailing run.
  for (let i = 0; i < 6; i += 1) throttler.trigger();
  resolveRun();
  await flushMicrotasks();
  assert.equal(runs, 1);

  // Respects minIntervalMs before starting the trailing run.
  advance(100);
  assert.equal(runs, 1);
  advance(50);
  assert.equal(runs, 2);

  // Queue another trailing run then cancel -> must never execute.
  throttler.trigger();
  throttler.cancel();
  resolveRun();
  await flushMicrotasks();
  advance(500);
  assert.equal(runs, 2);
  assert.equal(throttler.isPending(), false);
});

test('P1-13: 40x workbench & sidebar mount/destroy leak zero subscriptions or timers', async () => {
  await withFakeBoardEnv(async ({ BraidBoard, doc, container, timeouts, observers }) => {
    let activeSse = 0;
    let activeShared = 0;
    const baseJob = {
      id: 'job-leak-1',
      target: 'dsh',
      status: 'running',
      model: 'v4.1-flash',
      effort: 'low',
      caller_host: 'agy',
      caller_session_id: 'sess-leak',
      caller_session_title: 'Leak Check',
      prompt_preview: 'Repeated mount/destroy stability test',
      started_at: '2026-12-16T12:00:00Z',
    };
    const makeAdapter = () => ({
      host: 'agy',
      getInitialState: () => ({ workspaceLabel: '/repo/braid', sessionId: 'sess-leak' }),
      fetchBoard: async () => ({
        workspace: '/repo/braid',
        caller_session_id: 'sess-leak',
        jobs: [baseJob],
      }),
      fetchDetail: async (id) => ({
        ok: true,
        job_id: id,
        job: baseJob,
        prompt: baseJob.prompt_preview,
        result_text: '',
        timeline: { items: [], byte_offset: 0 },
        progress: { activities: [], touched_files: [] },
      }),
      fetchDiff: async () => ({ ok: true, is_git: true, files: [], diff: '' }),
      subscribeEvents: (_onChange, onStatus) => {
        activeSse += 1;
        if (typeof onStatus === 'function') onStatus(true);
        return () => {
          activeSse -= 1;
        };
      },
      subscribeSharedUi: () => {
        activeShared += 1;
        return () => {
          activeShared -= 1;
        };
      },
    });

    const events = ['visibilitychange', 'keydown', 'mousedown', 'selectionchange', 'focusout'];
    const snapshotListeners = () => events.map((e) => doc.listenerCount(e));
    const listenersBefore = snapshotListeners();
    for (let i = 0; i < 40; i += 1) {
      const wb = BraidBoard.mountWorkbench(container, makeAdapter());
      await flushMicrotasks();
      wb.destroy();
    }
    assert.equal(activeSse, 0);
    assert.equal(activeShared, 0);
    assert.equal(timeouts.size, 0);
    assert.deepEqual(snapshotListeners(), listenersBefore);
    assert.equal(
      observers.every((o) => o.disconnected),
      true
    );

    for (let i = 0; i < 40; i += 1) {
      const sb = BraidBoard.mount(container, makeAdapter());
      await flushMicrotasks();
      sb.destroy();
    }
    assert.equal(activeSse, 0);
    assert.equal(activeShared, 0);
    assert.equal(timeouts.size, 0);
    assert.deepEqual(snapshotListeners(), listenersBefore);
    assert.equal(
      observers.every((o) => o.disconnected),
      true
    );
  });
});

test('P1-13: large single-file diff folds at 600 lines and expands on demand', async () => {
  await withFakeBoardEnv(async ({ BraidBoard, container }) => {
    const addedLines = Array.from({ length: 720 }, (_, i) => `+const line_${i + 1} = ${i + 1};`);
    const bigDiff = [
      'diff --git a/src/huge.mjs b/src/huge.mjs',
      '--- a/src/huge.mjs',
      '+++ b/src/huge.mjs',
      '@@ -0,0 +1,720 @@',
      ...addedLines,
    ].join('\n');
    const job = {
      id: 'job-big-diff',
      target: 'dsh',
      status: 'done',
      model: 'v4.1-flash',
      caller_host: 'agy',
      caller_session_id: 'sess-diff',
      prompt_preview: 'Large diff preview fold check',
      started_at: '2026-12-16T12:00:00Z',
      finished_at: '2026-12-16T12:01:00Z',
    };
    const wb = BraidBoard.mountWorkbench(container, {
      host: 'agy',
      getInitialState: () => ({ workspaceLabel: '/repo/braid', sessionId: 'sess-diff' }),
      fetchBoard: async () => ({
        workspace: '/repo/braid',
        caller_session_id: 'sess-diff',
        jobs: [job],
      }),
      fetchDetail: async (id) => ({
        ok: true,
        job_id: id,
        job,
        prompt: job.prompt_preview,
        result_text: 'Done',
      }),
      fetchDiff: async () => ({
        ok: true,
        is_git: true,
        base_head: 'abc1234',
        files: [{ path: 'src/huge.mjs', added: 720, removed: 0 }],
        diff: bigDiff,
      }),
    });
    await flushMicrotasks();

    const diffTab = container.querySelector('[data-ins-tab="diff"]');
    assert.ok(diffTab, 'Diff tab should render');
    diffTab.click();
    await flushMicrotasks();

    const rowsBefore = container.querySelectorAll('.braid-diff-line');
    assert.equal(rowsBefore.length, 600);
    const expandBtn = container.querySelector('[data-action="expand-diff-file-lines"]');
    assert.ok(expandBtn, 'Expand remaining diff lines button should render');

    expandBtn.click();
    await flushMicrotasks();

    const rowsAfter = container.querySelectorAll('.braid-diff-line');
    assert.equal(rowsAfter.length, 721);
    assert.equal(container.querySelector('[data-action="expand-diff-file-lines"]'), null);
    wb.destroy();
  });
});

test('P1-13: src/cli.mjs preserves public exports contract', () => {
  for (const name of [
    'durationToMs',
    'repoRoot',
    'workspaceStateDir',
    'parseCliArgs',
    'JOB_EXIT_CODES',
    'main',
  ]) {
    assert.ok(name in cliExports, `missing public export: ${name}`);
  }
  assert.equal(cliExports.durationToMs('2m'), 120000);
  assert.deepEqual(cliExports.JOB_EXIT_CODES, {
    done: 0,
    running: 2,
    error: 3,
    crashed: 3,
    canceled: 4,
    attention: 5,
  });
});
