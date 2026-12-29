import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { collectText, flushMicrotasks, withFakeBoardEnv } from '../helpers/fake-dom.mjs';
import { ROOT_DIR } from '../helpers/paths.mjs';

const JOBS = [
  {
    id: 'job-a',
    target: 'agy',
    status: 'done',
    conversation_id: 'conv-a',
    caller_match: true,
    caller_host: 'agy',
    caller_session_id: 'session-a',
    caller_session_title: 'Alpha session',
    prompt_preview: 'Review alpha feature',
    started_at: '2026-12-16T10:00:00Z',
  },
  {
    id: 'job-b',
    target: 'codex',
    status: 'done',
    caller_match: true,
    caller_host: 'agy',
    caller_session_id: 'session-b',
    caller_session_title: 'Beta session',
    prompt_preview: 'Build beta feature',
    started_at: '2026-12-16T11:00:00Z',
  },
];

function makeAdapter(overrides = {}) {
  const adapter = Object.assign(
    {
      host: 'agy',
      getInitialState: () => ({ workspaceLabel: '/repo/braid', sessionId: 'session-a' }),
      fetchBoard: async () => ({
        workspace: '/repo/braid',
        project: { name: 'braid' },
        jobs: JOBS.map((job) => ({ ...job })),
      }),
      fetchDetail: async (id) => ({
        ok: true,
        job_id: id,
        job: JOBS.find((job) => job.id === id),
        prompt: 'prompt',
        result_text: 'Done',
      }),
      fetchDiff: async () => ({ ok: true, is_git: true, files: [], diff: '' }),
      listModels: async () => ({ ok: true, targets: {}, defaults: {} }),
      getSettings: async () => ({ ok: true, config: { ui: {} } }),
      patchSettings: async () => ({ ok: true }),
      sendJob: async () => ({ ok: true, job_id: 'job-new', status: 'running' }),
    },
    overrides
  );
  return adapter;
}

function enableFocusTracking(doc) {
  const createElement = doc.createElement;
  doc.createElement = (tag) => {
    const node = createElement(tag);
    node.focus = () => {
      doc.activeElement = node;
    };
    node.blur = () => {
      if (doc.activeElement === node) doc.activeElement = null;
    };
    return node;
  };
}

function keyEvent(key, extra = {}) {
  return Object.assign(
    {
      key,
      prevented: false,
      preventDefault() {
        this.prevented = true;
      },
    },
    extra
  );
}

test('P2-14 board search empty state clears, restores cards and focuses the input', async () => {
  await withFakeBoardEnv(async ({ BraidBoard, doc, container }) => {
    enableFocusTracking(doc);
    const board = BraidBoard.mount(container, makeAdapter());
    await flushMicrotasks();
    const input = container.querySelector('.braid-board-filter-input');
    assert.ok(input);
    assert.ok(container.querySelector('.braid-task-card'));
    input.value = 'no matching task';
    input.emit('input', { target: input });

    const empty = container.querySelector('.braid-empty-state[data-empty-kind="search"]');
    assert.ok(empty, 'an unmatched query renders the search empty state');
    const clear = empty.querySelector('[data-action="clear-board-search"]');
    assert.ok(clear);
    clear.click();

    assert.equal(input.value, '');
    assert.ok(container.querySelector('.braid-task-card'));
    assert.equal(doc.activeElement, input);
    board.destroy();
  });
});

test('P2-14 workbench recovers from fetch errors and clears unmatched search', async () => {
  await withFakeBoardEnv(async ({ BraidBoard, container }) => {
    let fail = true;
    let calls = 0;
    const adapter = makeAdapter({
      fetchBoard: async () => {
        calls += 1;
        if (fail) throw new Error('Sidecar offline');
        return { workspace: '/repo/braid', jobs: JOBS.map((job) => ({ ...job })) };
      },
    });
    const wb = BraidBoard.mountWorkbench(container, adapter);
    await flushMicrotasks();
    const banner = container.querySelector('.braid-wb-error-banner[data-wb-error="true"]');
    assert.ok(banner);
    assert.equal(banner.hidden, false);
    assert.match(collectText(banner), /Sidecar offline/u);
    assert.equal(container.querySelector('.braid-wb-empty'), null);
    const retry = banner.querySelector('[data-action="retry-board"]');
    assert.ok(retry);
    fail = false;
    retry.click();
    await flushMicrotasks();
    assert.equal(calls, 2);
    assert.equal(banner.hidden, true, 'successful retry hides the existing error banner');
    assert.ok(container.querySelector('.braid-wb-card'));

    const search = container.querySelector('.braid-wb-search');
    search.value = 'unmatched query';
    search.emit('input', { target: search });
    const empty = container.querySelector('.braid-wb-empty');
    assert.ok(empty);
    const clear = empty.querySelector('[data-action="clear-wb-search"]');
    assert.ok(clear);
    clear.click();
    assert.equal(container.querySelector('.braid-wb-search').value, '');
    assert.ok(container.querySelector('.braid-wb-card'));
    wb.destroy();
  });
});

test('expired workbench access shows recovery even when the sidebar is collapsed', async () => {
  await withFakeBoardEnv(async ({ BraidBoard, container }) => {
    let expired = true;
    const wb = BraidBoard.mountWorkbench(
      container,
      makeAdapter({
        fetchBoard: async () => {
          if (expired) throw Object.assign(new Error('unauthorized'), { status: 401 });
          return { ok: true, jobs: [] };
        },
      })
    );
    await flushMicrotasks();
    assert.equal(container.querySelector('.braid-wb-empty'), null);
    assert.match(collectText(container.querySelector('.braid-ins-empty')), /braid ui/u);
    assert.match(collectText(container.querySelector('.braid-wb-error-text')), /启动链接/u);
    expired = false;
    container.querySelector('[data-action="retry-board"]').click();
    await flushMicrotasks();
    assert.ok(container.querySelector('.braid-wb-empty'));
    assert.doesNotMatch(collectText(container.querySelector('.braid-ins-empty')), /braid ui/u);
    wb.destroy();
  });
});

test('settings redraw keeps tab focus, then preserves session search focus', async () => {
  await withFakeBoardEnv(async ({ BraidBoard, doc, container }) => {
    enableFocusTracking(doc);
    const settings = BraidBoard.mountSettings(
      container,
      makeAdapter({
        fetchUsage: async () => ({ ok: true }),
        listTrajectories: async () => ({ ok: true, trajectories: [] }),
        listWorktrees: async () => ({ ok: true, worktrees: [] }),
      })
    );
    await flushMicrotasks();
    for (const tab of ['runtime', 'sessions']) {
      const selector = `[data-settings-tab="${tab}"]`;
      container.querySelector(selector).click();
      await flushMicrotasks();
      assert.equal(doc.activeElement, container.querySelector(selector));
      assert.equal(doc.activeElement.getAttribute('aria-pressed'), 'true');
    }
    const search = container.querySelector('.braid-set-search');
    search.focus();
    search.value = 'demo';
    search.emit('input', { target: search });
    await flushMicrotasks();
    assert.equal(doc.activeElement, container.querySelector('.braid-set-search'));
    assert.equal(doc.activeElement.value, 'demo');
    settings.destroy();
  });
});

test('W05: retry, stale delete guard and accessible sidebar resize', async () => {
  await withFakeBoardEnv(async ({ BraidBoard, container }) => {
    let fail = true;
    const adapter = makeAdapter({ deleteJobs: async () => assert.fail('stale delete') });
    const detail = adapter.fetchDetail;
    adapter.fetchDetail = async (id) => {
      if (fail) throw new Error('Authorization: Bearer abcdefghijklmnop');
      return detail(id);
    };
    const wb = BraidBoard.mountWorkbench(container, adapter);
    try {
      await flushMicrotasks();
      const retry = container.querySelector('[data-action="retry-detail"]');
      assert.ok(retry);
      assert.doesNotMatch(collectText(container), /abcdefghijklmnop/u);
      fail = false;
      retry.click();
      await flushMicrotasks();
      assert.match(collectText(container), /Done/u);
      fail = true;
      const fetch = adapter.fetchBoard;
      adapter.fetchBoard = async () => ({
        jobs: (await fetch()).jobs.map((j) => ({ ...j, last_event_at: 'later' })),
      });
      wb.refresh();
      await flushMicrotasks();
      assert.ok(container.querySelector('[data-detail-state="stale"]'));
      assert.ok(container.querySelector('[data-action="delete-job"]').disabled);
      const sep = container.querySelector('.braid-wb-resizer');
      assert.equal(sep.getAttribute('role'), 'separator');
      sep.emit('keydown', keyEvent('Home'));
      assert.equal(sep.getAttribute('aria-valuenow'), '180');
      sep.emit('keydown', keyEvent('ArrowRight'));
      assert.equal(sep.getAttribute('aria-valuenow'), '190');
      sep.emit('keydown', keyEvent('End'));
      assert.equal(sep.getAttribute('aria-valuenow'), sep.getAttribute('aria-valuemax'));
      container.querySelector('[data-action="toggle-sidebar"]').click();
      assert.equal(container.querySelector('.braid-wb-sidebar').inert, true);
    } finally {
      wb.destroy();
    }
  });
});

test('P2-14 settings and inspector dialogs restore focus after Escape', async () => {
  await withFakeBoardEnv(async ({ BraidBoard, doc, container }) => {
    enableFocusTracking(doc);
    const adapter = makeAdapter();
    const trigger = doc.createElement('button');
    doc.body.appendChild(trigger);
    trigger.focus();
    const modal = BraidBoard.openInspector({ job: JOBS[0], adapter });
    await flushMicrotasks();
    const dialog = doc.body.querySelector('.braid-modal-dialog');
    assert.ok(dialog);
    assert.equal(dialog.getAttribute('role'), 'dialog');
    assert.equal(dialog.getAttribute('aria-modal'), 'true');
    assert.ok(dialog.getAttribute('aria-label'));
    assert.equal(doc.activeElement, dialog);
    doc.emit('keydown', keyEvent('Escape'));
    assert.equal(doc.body.querySelector('.braid-modal-dialog'), null);
    assert.equal(doc.activeElement, trigger);
    assert.ok(modal);

    const board = BraidBoard.mount(container, adapter);
    await flushMicrotasks();
    const gear = container.querySelector('.braid-gear-btn');
    assert.ok(gear);
    gear.click();
    const fullSettings = container.querySelector('.braid-drawer-full-btn');
    assert.ok(fullSettings);
    fullSettings.focus();
    fullSettings.click();
    const settingsDialog = doc.body.querySelector('.braid-modal-dialog[role="dialog"]');
    assert.ok(settingsDialog);
    assert.equal(settingsDialog.getAttribute('role'), 'dialog');
    assert.equal(settingsDialog.getAttribute('aria-modal'), 'true');
    assert.ok(settingsDialog.getAttribute('aria-label'));
    assert.equal(doc.activeElement, settingsDialog);
    const tab = keyEvent('Tab');
    doc.emit('keydown', tab);
    assert.ok(tab.prevented);
    BraidBoard.openInspector({ job: JOBS[0], adapter });
    await flushMicrotasks();
    const dialogs = () => doc.body.querySelectorAll('.braid-modal-dialog');
    doc.emit('keydown', keyEvent('Escape', { isComposing: true }));
    doc.emit('keydown', keyEvent('Escape', { keyCode: 229 }));
    assert.equal(dialogs().length, 2);
    doc.emit('keydown', keyEvent('Escape'));
    assert.deepEqual([...dialogs()], [settingsDialog]);
    doc.emit('keydown', keyEvent('Escape'));
    assert.equal(doc.body.querySelector('.braid-modal-overlay'), null);
    assert.equal(doc.activeElement, fullSettings);
    board.destroy();
  });
});

test('P2-14 keyboard workflow and overlay shortcuts preserve workbench state', async () => {
  await withFakeBoardEnv(async ({ BraidBoard, doc, container }) => {
    enableFocusTracking(doc);
    const adapter = makeAdapter();
    const wb = BraidBoard.mountWorkbench(container, adapter);
    await flushMicrotasks();
    assert.equal(container.querySelectorAll('.braid-wb-card').length, 2);

    let search = container.querySelector('.braid-wb-search');
    doc.emit('keydown', keyEvent('/', { target: doc.body }));
    assert.equal(doc.activeElement, search);
    search.value = 'no result';
    search.emit('input', { target: search });
    const searchEmpty = container.querySelector('.braid-wb-empty');
    assert.ok(searchEmpty?.querySelector('[data-action="clear-wb-search"]'));
    const clearEscape = keyEvent('Escape', { target: search, stopPropagation() {} });
    doc.emit('keydown', clearEscape);
    assert.equal(search.value, '');
    assert.equal(clearEscape.prevented, true);

    const first = container.querySelector('.braid-wb-card.is-selected');
    doc.emit('keydown', keyEvent('ArrowDown', { target: doc.body }));
    const second = container.querySelector('.braid-wb-card.is-selected');
    assert.notEqual(second, first);
    doc.emit('keydown', keyEvent('ArrowUp', { target: doc.body }));
    assert.equal(container.querySelector('.braid-wb-card.is-selected'), first);

    for (const nav of ['tasks', 'needs_you', 'completed']) {
      container.querySelector('[data-wb-nav="' + nav + '"]').click();
      container.querySelector('[data-wb-nav="settings"]').click();
      doc.emit('keydown', keyEvent('Escape', { target: doc.body }));
      assert.equal(
        container.querySelector('[data-wb-nav="' + nav + '"]').getAttribute('aria-selected'),
        'true'
      );
    }
    await flushMicrotasks();

    search = container.querySelector('.braid-wb-search');
    doc.emit('keydown', keyEvent('/', { target: doc.body }));
    assert.equal(doc.activeElement, search);
    search.blur();
    const enter = keyEvent('Enter', { target: doc.body });
    doc.emit('keydown', enter);
    assert.equal(enter.prevented, true);
    assert.ok(
      doc.activeElement?.classList?.contains('braid-followup-input') ||
        doc.activeElement?.classList?.contains('braid-ins-main') ||
        doc.activeElement?.classList?.contains('braid-wb-stage')
    );

    const selected = container.querySelector('.braid-wb-card.is-selected');
    assert.ok(selected, 'overlay isolation starts with a selected thread');
    const dispatchTrigger = container.querySelector('[data-action="new-delegation"]');
    dispatchTrigger.focus();
    dispatchTrigger.click();
    await flushMicrotasks();
    const overlay = doc.body.querySelector('[data-dispatch-root="true"]');
    assert.ok(overlay);
    const overlayFocus = doc.activeElement;
    for (const key of ['/', 'ArrowDown', 'j', 'a', 'Escape']) {
      const ev = keyEvent(key, { target: doc.body, stopPropagation() {} });
      doc.emit('keydown', ev);
      assert.equal(container.querySelector('.braid-wb-card.is-selected') === selected, true);
      if (key !== 'Escape') {
        assert.equal(ev.prevented, false, key + ' belongs to the overlay');
        assert.equal(doc.activeElement === overlayFocus, true);
      }
    }
    assert.equal(Boolean(doc.body.querySelector('[data-dispatch-root="true"]')), false);
    assert.equal(doc.activeElement, dispatchTrigger);

    const inspectorTrigger = doc.createElement('button');
    doc.body.appendChild(inspectorTrigger);
    inspectorTrigger.focus();
    BraidBoard.openInspector({ job: JOBS[0], adapter });
    await flushMicrotasks();
    const inspectorDialog = doc.body.querySelector('.braid-modal-dialog');
    for (const key of ['/', 'ArrowDown', 'j', 'a']) {
      const ev = keyEvent(key, { target: doc.body });
      doc.emit('keydown', ev);
      assert.equal(ev.prevented, false);
      assert.equal(doc.activeElement === inspectorDialog, true);
      assert.equal(container.querySelector('.braid-wb-card.is-selected') === selected, true);
    }
    doc.emit('keydown', keyEvent('Escape'));
    assert.equal(doc.activeElement, inspectorTrigger);
    assert.equal(container.querySelector('.braid-wb-card.is-selected') === selected, true);
    wb.destroy();
  });
});

test('P2-14 reduced motion, responsive CSS and localized diff summaries stay intact', () => {
  const read = (file) => fs.readFileSync(path.join(ROOT_DIR, file), 'utf8');
  const bundle = read('src/ui/braid-board.css');
  const cssFiles = [
    'src/ui/parts/tokens.css',
    'src/ui/parts/board-shell.css',
    'src/ui/parts/board-cards.css',
    'src/ui/parts/workbench-chrome.css',
    'src/ui/parts/workbench-sidebar.css',
    'src/ui/parts/workbench-canvas.css',
    'src/ui/parts/dispatch-panel.css',
  ];
  assert.match(bundle, /@media\s*\(prefers-reduced-motion:\s*reduce\)/u);
  for (const file of cssFiles) {
    const source = read(file);
    assert.ok(source.trim(), file + ' should remain populated');
    assert.doesNotMatch(source, /^(?:<<<<<<<|=======|>>>>>>>)/mu, file);
  }
  for (const file of [
    'src/ui/parts/board-cards.css',
    'src/ui/parts/workbench-chrome.css',
    'src/ui/parts/workbench-sidebar.css',
    'src/ui/parts/workbench-canvas.css',
    'src/ui/parts/dispatch-panel.css',
  ]) {
    assert.match(read(file), /@media\s*\(prefers-reduced-motion:\s*reduce\)/u, file);
  }
  const i18n = vm.createContext({ localStorage: { getItem: () => null }, console });
  const i18nSource = [read('src/ui/parts/i18n.js'), read('src/ui/parts/i18n-v13.js')].join('\n');
  vm.runInContext(i18nSource + '\n;globalThis.__I18N = I18N;', i18n);
  assert.equal(i18n.__I18N.zh.insChangedFilesCount(2), '2 个文件');
  assert.equal(i18n.__I18N.en.insChangedFilesCount(2), '2 files');
  assert.match(i18n.__I18N.zh.diffCountsSummary(3, 2, 1), /新增/u);
  assert.match(i18n.__I18N.en.diffCountsSummary(3, 2, 1), /added/iu);
});

test('P2-14 notification click focuses the finished job and scrolls it into view', async () => {
  await withFakeBoardEnv(async ({ BraidBoard, doc, container }) => {
    const scrollCalls = [];
    const createElement = doc.createElement;
    doc.createElement = (tag) => {
      const node = createElement(tag);
      node.scrollIntoView = (opts) => scrollCalls.push({ node, opts });
      return node;
    };
    const notices = [];
    const previousNotification = globalThis.Notification;
    globalThis.Notification = class {
      static permission = 'granted';
      constructor(title, opts) {
        this.title = title;
        this.opts = opts || {};
        notices.push(this);
      }
      close() {
        this.closed = true;
      }
    };
    const cloudJob = {
      id: 'cloud-1',
      target: 'agy',
      status: 'error',
      model: 'gemini-4-neon',
      effort: 'low',
      caller_host: 'agy',
      caller_session_id: 'sess-cloud',
      caller_session_title: 'Cloud session',
      prompt_preview: 'Cloud job failed',
      workspace_root: '/repo/cloud',
      started_at: '2026-12-06T00:50:00Z',
      finished_at: '2026-12-06T01:00:00Z',
    };
    const backendJob = {
      id: 'backend-1',
      execution_id: 'backend-exec',
      target: 'agy',
      status: 'running',
      model: 'gemini-4-neon',
      effort: 'low',
      caller_host: 'agy',
      caller_session_id: 'sess-backend',
      caller_session_title: 'Backend session',
      prompt_preview: 'Backend job',
      workspace_root: '/repo/backend',
      started_at: '2026-12-06T02:00:00Z',
    };
    const adapter = {
      host: 'agy',
      getInitialState: () => ({ workspaceLabel: '/repo/cloud', sessionId: 'sess-cloud' }),
      fetchBoard: async () => ({
        workspace: '/repo/cloud',
        trajectory_id: 'traj-cloud',
        project: { name: 'cloud' },
        session_titles: {},
        jobs: [{ ...cloudJob }],
        ui: { notifyOnFinish: true },
      }),
      listTrajectories: async () => ({
        ok: true,
        trajectories: [
          { id: 'traj-cloud', workspace_root: '/repo/cloud', is_active: true, total: 1 },
          { id: 'traj-backend', workspace_root: '/repo/backend', is_active: false, total: 1 },
        ],
      }),
      fetchTrajectoryJobs: async (id) =>
        id === 'traj-backend'
          ? {
              ok: true,
              workspace: '/repo/backend',
              project: { name: 'backend' },
              jobs: [{ ...backendJob }],
            }
          : {
              ok: true,
              workspace: '/repo/cloud',
              project: { name: 'cloud' },
              jobs: [{ ...cloudJob }],
            },
      fetchDetail: async (id) => ({
        ok: true,
        job_id: id,
        job: id === backendJob.id ? backendJob : cloudJob,
        prompt: 'p',
        result_text: '',
      }),
      fetchDiff: async () => ({ ok: true, is_git: true, files: [], diff: '' }),
    };
    const wb = BraidBoard.mountWorkbench(container, adapter);
    try {
      await flushMicrotasks();
      // Collapse the backend session while it renders under the tasks view.
      const backendSess = container.querySelector(
        '[data-parent-session="traj-backend::agy:sess-backend"]'
      );
      assert.ok(backendSess);
      backendSess.querySelector('.braid-tree-sess-hdr').click();
      await flushMicrotasks();
      assert.equal(
        container
          .querySelector('[data-parent-session="traj-backend::agy:sess-backend"]')
          .querySelectorAll('.braid-wb-card').length,
        0,
        'backend session is collapsed'
      );
      // running -> error raises one notification with a click handler.
      backendJob.status = 'error';
      wb.refresh();
      await flushMicrotasks();
      assert.equal(
        notices.length,
        1,
        'a job that finished running raises exactly one notification'
      );
      assert.match(notices[0].opts.body, /backend/iu, 'the body names the project');
      assert.deepEqual(JSON.parse(notices[0].opts.tag), [
        'traj-backend',
        backendJob.id,
        backendJob.execution_id,
      ]);

      const windowCalls = [];
      const prevWindow = globalThis.window;
      globalThis.window = { focus: () => windowCalls.push('focus') };
      notices[0].onclick();
      globalThis.window = prevWindow;
      await flushMicrotasks();

      assert.equal(windowCalls.length, 1, 'clicking the notification focuses the window');
      assert.equal(notices[0].closed, true, 'clicking closes the notification');
      assert.equal(
        container.querySelector('[data-wb-nav="needs_you"]').getAttribute('aria-selected'),
        'true',
        'clicking switches to the needs-you tab'
      );
      const selected = container.querySelector('.braid-wb-card.is-selected');
      assert.equal(selected.dataset.jobId, backendJob.id, 'the finished job is selected');
      assert.equal(
        container
          .querySelector('[data-parent-session="traj-backend::agy:sess-backend"]')
          .querySelectorAll('.braid-wb-card').length,
        1,
        'the collapsed session is expanded'
      );
      assert.ok(
        scrollCalls.some((call) => call.opts && call.opts.block === 'nearest'),
        'the focused card is scrolled into view'
      );
    } finally {
      if (previousNotification === undefined) delete globalThis.Notification;
      else globalThis.Notification = previousNotification;
      wb.destroy();
    }
  });
});

test('P2-14 hidden tab queues focusJob offline and resolves it on reveal', async () => {
  await withFakeBoardEnv(async ({ BraidBoard, doc, container }) => {
    let includeFocus = true;
    let listCalls = 0;
    let boardCalls = 0;
    const other = {
      id: 'other-1',
      target: 'agy',
      status: 'done',
      model: 'gemini-4-neon',
      effort: 'low',
      caller_host: 'agy',
      caller_session_id: 'sess-other',
      prompt_preview: 'Other job',
      started_at: '2026-12-06T00:00:00Z',
      finished_at: '2026-12-06T00:10:00Z',
    };
    const focusJob = {
      id: 'focus-1',
      target: 'agy',
      status: 'running',
      model: 'gemini-4-neon',
      effort: 'low',
      caller_host: 'agy',
      caller_session_id: 'sess-focus',
      prompt_preview: 'Focus me',
      started_at: '2026-12-06T02:00:00Z',
    };
    const adapter = {
      host: 'agy',
      getInitialState: () => ({ workspaceLabel: '/repo/ws', sessionId: 'sess-other' }),
      fetchBoard: async () => {
        boardCalls += 1;
        const jobs = includeFocus ? [other, focusJob] : [other];
        return {
          workspace: '/repo/ws',
          trajectory_id: 'traj-ws',
          project: { name: 'ws' },
          session_titles: {},
          jobs: jobs.map((job) => ({ ...job })),
          ui: { notifyOnFinish: true },
        };
      },
      listTrajectories: async () => {
        listCalls += 1;
        return {
          ok: true,
          trajectories: [{ id: 'traj-ws', workspace_root: '/repo/ws', is_active: true, total: 1 }],
        };
      },
      fetchTrajectoryJobs: async () => ({ ok: true, workspace: '/repo/ws', jobs: [] }),
      fetchDetail: async (id) => ({
        ok: true,
        job_id: id,
        job: id === focusJob.id ? focusJob : other,
        prompt: 'p',
        result_text: '',
      }),
      fetchDiff: async () => ({ ok: true, is_git: true, files: [], diff: '' }),
    };
    const notices = [];
    const previousNotification = globalThis.Notification;
    globalThis.Notification = class {
      static permission = 'granted';
      constructor(title, opts) {
        this.title = title;
        this.opts = opts || {};
        notices.push(this);
      }
      close() {
        this.closed = true;
      }
    };
    const wb = BraidBoard.mountWorkbench(container, adapter);
    try {
      await flushMicrotasks();
      // Raise the notification while the job is visible, then unload it from the board.
      focusJob.status = 'error';
      wb.refresh();
      await flushMicrotasks();
      assert.equal(notices.length, 1, 'the finished job raised one notification');
      includeFocus = false;
      wb.refresh();
      await flushMicrotasks();
      assert.equal(
        container.querySelectorAll('.braid-wb-card[data-job-id="focus-1"]').length,
        0,
        'the focus job is no longer loaded'
      );

      // Hide the tab, then click the notification: it must only queue, never fetch.
      doc.hidden = true;
      doc.emit('visibilitychange');
      const listBefore = listCalls;
      const boardBefore = boardCalls;
      notices[0].onclick();
      await flushMicrotasks();
      assert.equal(listCalls, listBefore, 'no listTrajectories calls while hidden');
      assert.equal(boardCalls, boardBefore, 'no fetchBoard calls while hidden');
      assert.equal(
        container.querySelectorAll('.braid-wb-card[data-job-id="focus-1"]').length,
        0,
        'the unloaded job stays absent while hidden'
      );

      // Reveal the tab: the reveal refresh lands the job and the queued focus resolves.
      includeFocus = true;
      doc.hidden = false;
      doc.emit('visibilitychange');
      await flushMicrotasks();
      await flushMicrotasks();
      const selected = container.querySelector('.braid-wb-card.is-selected');
      assert.ok(selected, 'a card is selected after reveal');
      assert.equal(selected.dataset.jobId, 'focus-1', 'the queued focus job is selected on reveal');
    } finally {
      if (previousNotification === undefined) delete globalThis.Notification;
      else globalThis.Notification = previousNotification;
      wb.destroy();
    }
  });
});

test('P2-14 40x workbench mount/destroy leaks no shared store or document listeners', async () => {
  await withFakeBoardEnv(async ({ BraidBoard, doc, container, timeouts, observers }) => {
    const makeAdapter = () => ({
      host: 'agy',
      getInitialState: () => ({ workspaceLabel: '/repo/braid', sessionId: 'sess-leak' }),
      fetchBoard: async () => ({
        workspace: '/repo/braid',
        jobs: [
          {
            id: 'leak-1',
            target: 'agy',
            status: 'running',
            model: 'v4.1-flash',
            effort: 'low',
            caller_host: 'agy',
            caller_session_id: 'sess-leak',
            prompt_preview: 'Leak check',
            started_at: '2026-12-06T00:00:00Z',
          },
        ],
      }),
      fetchDetail: async (id) => ({
        ok: true,
        job_id: id,
        job: { id, target: 'agy', status: 'running' },
        prompt: 'p',
        result_text: '',
      }),
      fetchDiff: async () => ({ ok: true, is_git: true, files: [], diff: '' }),
    });
    const events = ['visibilitychange', 'keydown'];
    const listenersBefore = events.map((event) => doc.listenerCount(event));
    const sharedBefore = BraidBoard.sharedUiListenerCount();
    for (let i = 0; i < 40; i += 1) {
      const wb = BraidBoard.mountWorkbench(container, makeAdapter());
      await flushMicrotasks();
      wb.destroy();
    }
    assert.deepEqual(
      events.map((event) => doc.listenerCount(event)),
      listenersBefore
    );
    assert.equal(
      BraidBoard.sharedUiListenerCount(),
      sharedBefore,
      'no shared store subscribers leak'
    );
    assert.equal(timeouts.size, 0, 'no timers leak');
    assert.equal(
      observers.every((observer) => observer.disconnected),
      true,
      'every visibility observer is disconnected'
    );
  });
});

test('H06: command palette owns Ctrl/Cmd+K, IME, Tab and focus only while visible', async () => {
  await withFakeBoardEnv(async ({ BraidBoard, doc, container }) => {
    enableFocusTracking(doc);
    const before = doc.listenerCount('keydown');
    let writes = 0;
    const write = () => {
      writes++;
    };
    const wb = BraidBoard.mountWorkbench(
      container,
      makeAdapter({
        sendJob: write,
        continueJob: write,
        deleteJobs: write,
        patchSettings: write,
      })
    );
    const command = () => container.querySelector('.braid-command-input');
    const press = (extra = {}) => {
      const ev = keyEvent('k', { target: doc.body, ctrlKey: true, ...extra });
      doc.emit('keydown', ev);
      return ev.prevented;
    };
    try {
      await flushMicrotasks();
      const button = container.querySelector('[data-action="open-command-palette"]');
      const card = container.querySelectorAll('.braid-wb-card').at(-1);
      card.click();
      card.focus();
      for (const extra of [
        { isComposing: true },
        { keyCode: 229 },
        { target: container.querySelector('.braid-wb-search') },
        { target: { isContentEditable: true } },
        { altKey: true },
      ])
        assert.equal(press(extra), false);
      const modal = doc.createElement('div');
      modal.className = 'braid-modal-overlay';
      doc.body.appendChild(modal);
      assert.equal(press(), false);
      modal.remove();
      doc.hidden = true;
      assert.equal(press(), false);
      doc.hidden = false;
      assert.equal(command(), null);
      assert.equal(press(), true);
      assert.equal(container.querySelector('.braid-wb-card.is-selected'), card);
      const input = command();
      assert.ok(input);
      assert.equal(doc.activeElement, input);
      input.emit('compositionstart');
      input.emit('keydown', keyEvent('Enter', { target: input }));
      assert.equal(command(), input);
      input.emit('compositionend');
      input.emit('keydown', keyEvent('ArrowDown', { target: input }));
      assert.equal(
        container.querySelector('.braid-command-result.is-active').dataset.commandResult,
        '1'
      );
      const tab = keyEvent('Tab', { shiftKey: true, target: input });
      doc.emit('keydown', tab);
      assert.equal(tab.prevented, true);
      doc.emit('keydown', keyEvent('Escape'));
      assert.equal(doc.activeElement, card);
      assert.equal(command(), null);
      button.click();
      button.isConnected = false;
      doc.emit('keydown', keyEvent('Escape'));
      assert.ok(container.contains(doc.activeElement));
      assert.notEqual(doc.activeElement, button);
      assert.equal(press({ ctrlKey: false, metaKey: true }), true);
      assert.equal(writes, 0);
    } finally {
      wb.destroy();
    }
    assert.equal(doc.listenerCount('keydown'), before);
    assert.equal(command(), null);
  });
});

test('H06: keyboard return restores the reading tab focus, not a detached trigger', async () => {
  await withFakeBoardEnv(async ({ BraidBoard, container, doc }) => {
    enableFocusTracking(doc);
    const wb = BraidBoard.mountWorkbench(container, makeAdapter());
    const go = async (id) => {
      doc.emit('keydown', keyEvent('k', { ctrlKey: true, target: doc.activeElement }));
      const input = container.querySelector('.braid-command-input');
      input.value = id;
      input.emit('input', { target: input });
      input.emit('keydown', keyEvent('Enter', { target: input }));
      await flushMicrotasks();
    };
    try {
      await flushMicrotasks();
      await go('job-a');
      container.querySelector('[data-ins-tab="trace"]').click();
      const tab = container.querySelector('.braid-ins-tab.is-active');
      tab.focus();
      container.querySelector('.braid-ins').emit('focusin', { target: tab });
      await go('job-b');
      assert.equal(doc.activeElement.dataset.jobId, 'job-b');
      await go('job-a');
      assert.equal(doc.activeElement.dataset.insTab, 'trace');
      assert.notEqual(doc.activeElement, tab);
    } finally {
      wb.destroy();
    }
  });
});
