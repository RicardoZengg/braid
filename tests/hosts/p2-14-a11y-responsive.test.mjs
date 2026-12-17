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
    assert.equal(doc.activeElement, settingsDialog);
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
