import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { collectText, flushMicrotasks, withFakeBoardEnv } from '../helpers/fake-dom.mjs';
import { ROOT_DIR } from '../helpers/paths.mjs';
import { loadDshClientModule } from '../helpers/sidebar.mjs';

const ALL_ENABLED = { agy: true, codex: true, claude: true, dsh: true, grok: true, flow: true };

const mOpt = (id, efforts = ['low'], label) => ({ id, efforts, ...(label ? { label } : {}) });
const makeJob = (id, extra = {}) => ({
  id,
  target: 'dsh',
  status: 'done',
  started_at: '2026-12-06T01:00:00Z',
  ...extra,
});

const makeSettingsRes = (enabled = ALL_ENABLED, extra = {}) => ({
  ok: true,
  config: { ui: { showSecondaryAgents: true }, timeouts: {}, maxRetainedJobs: 50 },
  config_path: '/home/.braid/config.json',
  enabled_agents: enabled,
  targets: {},
  ...extra,
});

function buildFailureReply() {
  const payload = {
    job_id: 'dsh-err-1',
    target: 'dsh',
    status: 'error',
    exit_code: 5,
    elapsed_seconds: 42,
    model: 'minimax-m4',
    effort: 'high',
    recovery: { restart: 'braid restart dsh-err-1' },
  };
  const head = 'no adapter registered for provider "mini"';
  return `Job failed:\n${head}\n\n${JSON.stringify(payload, null, 2)}\n`;
}

function createSettingsFixture(enabledAgents, overrides = {}) {
  const state = { patches: [], saves: [], enabled: { ...enabledAgents } };
  const dshModels = [
    mOpt('minimax-m4', ['low', 'medium', 'high'], 'MiniMax M4'),
    mOpt('deepseek-v4', ['low', 'high'], 'DeepSeek V4'),
  ];
  const adapter = {
    host: 'dsh',
    getSettings: async () => makeSettingsRes(state.enabled),
    patchSettings: async (patch) => {
      state.patches.push(patch);
      for (const [id, cfg] of Object.entries((patch && patch.agents) || {})) {
        state.enabled[id] = cfg.enabled;
      }
      return { ok: true, config: { ui: {}, timeouts: {} }, enabled_agents: { ...state.enabled } };
    },
    listModels: async () => ({
      ok: true,
      targets: { dsh: { models: dshModels } },
      defaults: { dsh: { model: 'minimax-m4', effort: 'low' } },
    }),
    saveConfig: async (p) => (state.saves.push(p), { ok: true }),
    ...overrides,
  };
  return { adapter, state };
}

function createWorkbenchAdapter(jobs, overrides = {}) {
  return {
    host: 'agy',
    fetchBoard: async () => ({ workspace: '/repo/braid', jobs, session_titles: {} }),
    fetchDetail: async () => ({ ok: true, prompt: 'Task one', result_text: 'done' }),
    getSettings: async () => makeSettingsRes(ALL_ENABLED, { config_path: '/cfg.json' }),
    patchSettings: async () => ({ ok: true, config: { ui: {} }, enabled_agents: ALL_ENABLED }),
    listModels: async () => ({ ok: true, targets: {}, defaults: {} }),
    ...overrides,
  };
}

const allPopovers = (doc, c) => [
  ...new Set([
    ...doc.body.querySelectorAll('.braid-model-popover'),
    ...c.querySelectorAll('.braid-model-popover'),
  ]),
];
const countPopovers = (doc, container) => allPopovers(doc, container).length;
const slotTrig = (c, id) =>
  c.querySelector(`[data-model-slot="${id}"]`)?.querySelector('.braid-model-select');
const createDeferred = () => {
  let resolve;
  return { promise: new Promise((r) => (resolve = r)), resolve };
};

test('model picker never leaves an orphaned popover on re-entrant slider saves', async () => {
  await withFakeBoardEnv(async ({ BraidBoard, doc, container }) => {
    const { adapter } = createSettingsFixture(ALL_ENABLED);
    BraidBoard.mountSettings(container, adapter);
    await flushMicrotasks();

    const trigger = container.querySelector('.braid-model-select');
    assert.ok(trigger, 'expected a model trigger');

    // Cold hover must NOT open (it used to race the click that follows).
    trigger.emit('mouseenter');
    await flushMicrotasks();
    assert.equal(countPopovers(doc, container), 0);

    trigger.click();
    await flushMicrotasks();
    assert.equal(countPopovers(doc, container), 1);

    const slider = container.querySelector('.braid-effort-slider');
    assert.ok(slider, 'expected an effort slider inside the open popover');

    // Simulate the reported crash: a save fires `change`, then a synchronous re-entrant `change`
    // arrives while the outer render is still tearing the popover down.
    slider.value = '2';
    slider.emit('pointerdown', { clientX: 10, clientY: 10 });
    slider.emit('pointerup', { clientX: 10, clientY: 10 });
    slider.emit('change');
    await flushMicrotasks();
    assert.equal(countPopovers(doc, container), 1, 'popover stays stable while adjusting');

    slider.value = '1';
    slider.emit('change');
    await flushMicrotasks();
    assert.equal(countPopovers(doc, container), 1, 'no duplicate popover after a second save');

    const pops = allPopovers(doc, container);
    const open = pops.filter((p) => p.dataset.state === 'open');
    assert.equal(open.length, pops.length, 'every surviving popover is the live one');
  });
});

test('selecting any model option (including minimax-m4) always closes the popover', async () => {
  await withFakeBoardEnv(async ({ BraidBoard, doc, container }) => {
    const { adapter } = createSettingsFixture(ALL_ENABLED);
    BraidBoard.mountSettings(container, adapter);
    await flushMicrotasks();

    const trigger = container.querySelector('.braid-model-select');
    trigger.click();
    await flushMicrotasks();
    assert.equal(countPopovers(doc, container), 1);

    const minimax = container.querySelector('.braid-model-option[data-value="minimax-m4"]');
    assert.ok(minimax, 'expected a minimax-m4 option');
    minimax.click();
    await flushMicrotasks();
    assert.equal(countPopovers(doc, container), 0, 'selecting minimax-m4 closes the popover');

    // Re-open and re-click the ALREADY selected option: must also close cleanly.
    const trigger2 = container.querySelector('.braid-model-select');
    trigger2.click();
    await flushMicrotasks();
    assert.equal(countPopovers(doc, container), 1);
    const selected = container.querySelector('.braid-model-option[aria-selected="true"]');
    assert.ok(selected);
    selected.click();
    await flushMicrotasks();
    assert.equal(countPopovers(doc, container), 0, 're-clicking selected closes popover');

    // Clicking the trigger again toggles open, then a second click closes (no hover race).
    const trigger3 = container.querySelector('.braid-model-select');
    trigger3.emit('mouseenter');
    trigger3.click();
    await flushMicrotasks();
    assert.equal(countPopovers(doc, container), 1, 'hover does not fight the click-to-open');
    trigger3.click();
    await flushMicrotasks();
    assert.equal(countPopovers(doc, container), 0, 'click toggles the popover closed');
  });
});

test('saving a model renders the saved badge in a reserved slot', async () => {
  await withFakeBoardEnv(async ({ BraidBoard, container }) => {
    const { adapter } = createSettingsFixture(ALL_ENABLED);
    BraidBoard.mountSettings(container, adapter);
    await flushMicrotasks();

    const getCard = () => container.querySelector('.braid-set-agent-card[data-agent-id="dsh"]');
    const card = getCard();
    assert.ok(card);
    const slot = card.querySelector('[data-saved-slot="dsh"]');
    assert.ok(slot, 'expected a reserved saved-feedback slot in the header row');
    assert.equal(slot.hidden, true);
    // The badge lives in the header row, never appended under the model lines.
    assert.equal(card.querySelector('.braid-model-saved-badge'), null);

    container.querySelector('.braid-model-select').click();
    await flushMicrotasks();
    container.querySelector('.braid-model-option[data-value="deepseek-v4"]').click();
    await flushMicrotasks();
    await flushMicrotasks();

    const freshCard = getCard();
    const freshSlot = freshCard.querySelector('[data-saved-slot="dsh"]');
    const badge = freshSlot.querySelector('.braid-model-saved-badge');
    assert.ok(badge, 'saved feedback renders inside the reserved slot');
    assert.equal(freshSlot.hidden, false);
    const gridBadge = freshCard.querySelector(
      '.braid-model-lines.is-inline-grid .braid-model-saved-badge'
    );
    assert.equal(gridBadge, null, 'no badge appended under the model grid');
    // The card gains no extra rows: the slot sits inside the existing header row.
    assert.equal(freshSlot.parentNode.className, 'braid-set-agent-row');
  });
});

test('settings folds disabled agents behind a toggle bar and re-enables them', async () => {
  await withFakeBoardEnv(async ({ BraidBoard, container }) => {
    const { adapter, state } = createSettingsFixture({
      ...ALL_ENABLED,
      claude: false,
      grok: false,
    });
    BraidBoard.mountSettings(container, adapter);
    await flushMicrotasks();

    // Enabled agents render at the top; disabled ones are hidden by default.
    assert.ok(container.querySelector('.braid-set-agent-card[data-agent-id="agy"]'));
    assert.equal(container.querySelector('.braid-set-agent-card[data-agent-id="claude"]'), null);
    assert.equal(container.querySelector('.braid-set-agent-card[data-agent-id="grok"]'), null);

    const foldBtn = container.querySelector('[data-fold-disabled="true"]');
    assert.ok(foldBtn, 'expected a fold toggle bar when both groups exist');
    assert.match(foldBtn.textContent, /显示其余 2 个 ▾|Show 2 more ▾/);
    assert.equal(foldBtn.dataset.foldDisabled, 'true');

    foldBtn.click();
    const expanded = container.querySelector('[data-fold-disabled="true"]');
    assert.match(expanded.textContent, /收起 ▴|Collapse ▴/);
    assert.ok(container.querySelector('.braid-set-agent-card[data-agent-id="claude"]'));
    assert.ok(container.querySelector('.braid-set-agent-card[data-agent-id="grok"]'));

    // One click re-enables a folded agent, moving it straight into the enabled list.
    const claudeCard = container.querySelector('.braid-set-agent-card[data-agent-id="claude"]');
    claudeCard.querySelector('.braid-set-toggle').click();
    await flushMicrotasks();
    assert.deepEqual(state.patches.at(-1), { agents: { claude: { enabled: true } } });
    const freshClaude = container.querySelector('.braid-set-agent-card[data-agent-id="claude"]');
    assert.ok(freshClaude, 'claude card is still rendered after re-enabling');
    assert.equal(freshClaude.classList.contains('is-disabled'), false);
    const foldText = container.querySelector('[data-fold-disabled="true"]').textContent;
    assert.match(foldText, /收起 ▴|Collapse ▴/);
    assert.equal(container.querySelectorAll('.braid-set-agent-card.is-disabled').length, 1);
  });
});

test('settings shows disabled agents directly when every agent is disabled', async () => {
  await withFakeBoardEnv(async ({ BraidBoard, container }) => {
    const allOff = Object.fromEntries(Object.keys(ALL_ENABLED).map((k) => [k, false]));
    BraidBoard.mountSettings(container, createSettingsFixture(allOff).adapter);
    await flushMicrotasks();
    assert.equal(container.querySelector('[data-fold-disabled="true"]'), null);
    assert.equal(container.querySelectorAll('.braid-set-agent-card').length, 5);
  });
});

test('settings omits the fold toggle when no agent is disabled', async () => {
  await withFakeBoardEnv(async ({ BraidBoard, container }) => {
    const { adapter } = createSettingsFixture(ALL_ENABLED);
    BraidBoard.mountSettings(container, adapter);
    await flushMicrotasks();
    assert.equal(container.querySelector('[data-fold-disabled="true"]'), null);
    assert.equal(container.querySelectorAll('.braid-set-agent-card').length, 5);
  });
});

test('sidebar board renders a compact error callout with raw diagnostics collapsed', async () => {
  await withFakeBoardEnv(async ({ BraidBoard, doc, container }) => {
    const failureReply = buildFailureReply();
    const board = BraidBoard.mount(container, {
      host: 'dsh',
      getInitialState: () => ({ workspaceLabel: '/ws', sessionId: 's1' }),
      fetchBoard: async () => ({
        workspace: '/ws',
        caller_session_id: 's1',
        jobs: [
          makeJob('dsh-err-1', {
            status: 'error',
            caller_match: true,
            model: 'minimax-m4',
            effort: 'high',
            prompt_preview: 'Delegate to minimax',
          }),
        ],
      }),
      fetchDetail: async () => ({
        ok: true,
        prompt: 'Delegate to minimax',
        result_text: failureReply,
      }),
    });
    await flushMicrotasks();

    container.querySelector('.braid-task-summary').click();
    await flushMicrotasks();

    const callout = container.querySelector('[data-braid-error="true"]');
    assert.ok(callout, 'expected a structured error callout');
    assert.match(collectText(callout), /no adapter registered for provider "mini"/);
    assert.match(collectText(callout), /status/);
    assert.match(collectText(callout), /error/);
    assert.match(collectText(callout), /minimax-m4/);

    // Raw JSON stays collapsed by default.
    assert.equal(callout.querySelectorAll('.braid-err-raw').length, 0);
    const rawBtn = callout.querySelector('[data-action="raw-diagnostics"]');
    assert.ok(rawBtn);
    assert.match(rawBtn.textContent, /查看原始诊断 ▾|Raw diagnostics ▾/);

    rawBtn.click();
    const opened = container.querySelector('[data-braid-error="true"]');
    assert.equal(opened.querySelectorAll('.braid-err-raw').length, 1);
    assert.match(collectText(opened.querySelector('.braid-err-raw')), /"job_id": "dsh-err-1"/);

    // Copy still copies the FULL original content.
    const replyCard = container.querySelector('.braid-qa-card[data-kind="reply"]');
    replyCard.querySelector('.braid-link-btn[data-action="copy"]').click();
    await flushMicrotasks();
    assert.equal(doc.copied.at(-1), failureReply);

    board.destroy();
  });
});

test('running jobs show live activity automatically and a status pill', async () => {
  await withFakeBoardEnv(async ({ BraidBoard, container }) => {
    const board = BraidBoard.mount(container, {
      host: 'dsh',
      getInitialState: () => ({ workspaceLabel: '/ws', sessionId: 's1' }),
      fetchBoard: async () => ({
        workspace: '/ws',
        caller_session_id: 's1',
        jobs: [
          makeJob('dsh-run-1', {
            status: 'running',
            caller_match: true,
            prompt_preview: 'Long running delegation',
            recent_activities: [
              { tool: 'read_file', detail: 'a.ts' },
              { tool: 'edit_file', detail: 'b.ts' },
            ],
            touched_files: ['/tmp/a.ts', '/tmp/b.ts'],
          }),
        ],
      }),
      fetchDetail: async () => ({ ok: true, prompt: 'Long running delegation' }),
    });
    await flushMicrotasks();

    const pill = container.querySelector('.braid-task-status.is-running');
    assert.ok(pill, 'expected a running status pill');
    assert.match(pill.textContent, /进行中|Running/);

    container.querySelector('.braid-task-summary').click();
    await flushMicrotasks();

    const traceBox = container.querySelector('.braid-trace-box');
    assert.equal(traceBox.hidden, false);
    const steps = container.querySelector('.braid-trace-steps');
    assert.equal(steps.hidden, false, 'live activity is auto-shown while running');
    assert.equal(container.querySelectorAll('.braid-trace-step').length, 2);
    assert.match(collectText(container.querySelector('.braid-trace-meta')), /2 文件|2 files/);

    board.destroy();
  });
});

test('workbench always exposes an expand-sidebar toggle when collapsed', async () => {
  await withFakeBoardEnv(async ({ BraidBoard, container }) => {
    const jobs = [
      makeJob('agy-1', { target: 'agy', caller_match: true, prompt_preview: 'Task one' }),
    ];
    const wbInst = BraidBoard.mountWorkbench(container, createWorkbenchAdapter(jobs));
    await flushMicrotasks();

    assert.equal(container.querySelector('[data-action="expand-sidebar"]'), null);

    // Collapse from the sidebar header button.
    const sbHead = container.querySelector('.braid-wb-sb-head');
    sbHead.children[sbHead.children.length - 1].click();
    await flushMicrotasks();
    assert.ok(container.querySelector('.braid-wb-sidebar.is-collapsed'));

    for (const nav of ['tasks', 'needs_you', 'ledger', 'settings']) {
      container.querySelector(`[data-wb-nav="${nav}"]`).click();
      await flushMicrotasks();
      const expandBtn = container.querySelector('[data-action="expand-sidebar"]');
      assert.ok(expandBtn, `expected a visible expand toggle on the ${nav} view`);
      assert.equal(expandBtn.hidden, false);
    }

    // The button actually restores the sidebar.
    container.querySelector('[data-action="expand-sidebar"]').click();
    await flushMicrotasks();
    assert.equal(container.querySelector('.braid-wb-sidebar.is-collapsed'), null);
    assert.equal(container.querySelector('[data-action="expand-sidebar"]'), null);

    wbInst.destroy();
  });
});

test('dsh client registers left-sidebar, main workbench and settings icon slots', () => {
  const clientCode = fs.readFileSync(path.join(ROOT_DIR, 'dsh', 'client.js'), 'utf8');
  const loadedModule = loadDshClientModule(clientCode);
  const slotMeta = [];
  const slotComponents = new Map();
  loadedModule.apply({
    effect: (fn) => fn(),
    sidebarRightTabs: { register: () => {} },
    sidebarRight: {},
    slots: {
      inject: (_slot, cb) => cb(),
      register: (meta, comp) => {
        slotMeta.push(meta);
        slotComponents.set(meta.name, comp);
      },
    },
  });

  const byName = (name) => slotMeta.find((m) => m.name === name);
  assert.equal(byName('main').key, 'braid');
  assert.equal(byName('sidebar.panellist').id, 'braid');
  assert.equal(byName('sidebar.panellist').order, 18);
  assert.equal(byName('sidebar.panellist').label(), 'Braid');
  assert.equal(byName('settings.section.icon').id, 'braid');

  // Emblem renderer honors owner.size and defaults to 16.
  const renderEmblem = slotComponents.get('sidebar.panellist');
  assert.equal(renderEmblem({ size: 20 }).props.size, 20);
  assert.equal(renderEmblem({}).props.size, 16);
  assert.equal(slotComponents.get('settings.section.icon')({}).props.size, 16);

  // The main slot mounts the full workbench (not the narrow pane).
  assert.match(clientCode, /BraidBoard\.mountWorkbench\(node,\s*adapter\)/);
});

test('workbench expand toggle is present with zero tasks', async () => {
  await withFakeBoardEnv(async ({ BraidBoard, container }) => {
    const wbInst = BraidBoard.mountWorkbench(container, createWorkbenchAdapter([]));
    await flushMicrotasks();
    const sbHead = container.querySelector('.braid-wb-sb-head');
    sbHead.children[sbHead.children.length - 1].click();
    await flushMicrotasks();
    assert.ok(container.querySelector('[data-action="expand-sidebar"]'));
    wbInst.destroy();
  });
});

test('workbench separates running, needs_you, and completed buckets', async () => {
  await withFakeBoardEnv(async ({ BraidBoard, container }) => {
    const jobs = [
      makeJob('dsh-done-1', {
        model: 'mini/minimax-m4',
        effort: 'high',
        prompt_preview: 'Finished task',
        finished_at: '2026-12-06T01:05:00Z',
        caller_host: 'agy',
        caller_session_id: 'sess-1',
      }),
    ];
    const adapter = createWorkbenchAdapter(jobs, {
      fetchBoard: async () => ({ workspace: 'D:\\CodeApp\\workSpace\\braid', jobs }),
      fetchDetail: async () => ({
        ok: true,
        prompt: Array.from({ length: 12 }, (_, i) => `- Line ${i + 1} with **bold**`).join('\n'),
        result_text: 'All done.',
      }),
    });
    const wbInst = BraidBoard.mountWorkbench(container, adapter);
    await flushMicrotasks();
    // Auto-landed on completed because running=0 and needs_you=0
    const completedNav = container.querySelector('[data-wb-nav="completed"]');
    const runningNav = container.querySelector('[data-wb-nav="tasks"]');
    assert.ok(completedNav.className.includes('is-active'));
    assert.equal(runningNav.querySelector('.braid-wb-nav-badge'), null);
    assert.equal(completedNav.querySelector('.braid-wb-nav-badge').textContent, '1');
    assert.equal(container.querySelectorAll('.braid-wb-card').length, 1);

    // Long prompt auto-collapses and toggles cleanly
    const userBubble = container.querySelector('.braid-msg-user');
    assert.ok(userBubble.className.includes('is-collapsed'));
    const toggleBtn = container.querySelector('.braid-prompt-expand-btn');
    assert.ok(toggleBtn);
    toggleBtn.click();
    assert.equal(
      container.querySelector('.braid-msg-user').className.includes('is-collapsed'),
      false
    );

    // Switching to Running shows 0 finished jobs
    runningNav.click();
    await flushMicrotasks();
    assert.equal(container.querySelectorAll('.braid-wb-card').length, 0);
    wbInst.destroy();
  });
});

test('lang toggle keeps nav badges unique and blocked selection disables batch', async () => {
  await withFakeBoardEnv(async ({ BraidBoard, container }) => {
    const jobs = [
      makeJob('dsh-blocked-1', {
        prompt_preview: 'Foreign scope job',
        finished_at: '2026-12-06T01:05:00Z',
        caller_host: 'agy',
        caller_session_id: 'other-sess',
        recovery: { blocked: 'forbidden', revision: 'rev-1', reasons: [] },
      }),
    ];
    const adapter = createWorkbenchAdapter(jobs, {
      fetchBoard: async () => ({ workspace: 'D:\\CodeApp\\workSpace\\braid', jobs }),
      archiveJobs: async () => ({ ok: true, updated: [] }),
      deleteJobs: async () => ({ ok: true, deleted: [] }),
    });
    const wbInst = BraidBoard.mountWorkbench(container, adapter);
    await flushMicrotasks();

    const completedNav = container.querySelector('[data-wb-nav="completed"]');
    const langBtn = container.querySelector('.braid-wb-lang-btn');
    const beforeLabel = collectText(completedNav.querySelector('.braid-wb-nav-left'));
    langBtn.click();
    await flushMicrotasks();
    const afterLabel = collectText(completedNav.querySelector('.braid-wb-nav-left'));
    assert.notEqual(afterLabel, beforeLabel, 'sidebar nav label translates immediately');
    assert.equal(completedNav.querySelectorAll('.braid-wb-nav-badge').length, 1);

    // Re-rendering after language toggle must keep a single badge per nav item.
    container.querySelector('[data-wb-nav="tasks"]').click();
    await flushMicrotasks();
    completedNav.click();
    await flushMicrotasks();
    assert.equal(completedNav.querySelectorAll('.braid-wb-nav-badge').length, 1);

    // Selecting a scope-blocked job disables both batch archive and batch delete.
    container.querySelector('[data-action="toggle-batch-select"]').click();
    await flushMicrotasks();
    container.querySelector('[data-action="wb-batch-select-all"]').click();
    await flushMicrotasks();
    assert.equal(container.querySelector('[data-action="wb-batch-archive"]').disabled, true);
    assert.equal(container.querySelector('[data-action="wb-batch-delete"]').disabled, true);

    wbInst.destroy();
  });
});

test('braid-board.css defines .braid-mini-btn and short file pills work', async () => {
  const css = fs.readFileSync(path.join(process.cwd(), 'src', 'ui', 'braid-board.css'), 'utf8');
  assert.match(css, /\.braid-mini-btn\s*\{/);
  assert.match(css, /\.braid-mini-btn:disabled\s*\{/);
  assert.match(css, /\.braid-msg-user\.is-collapsed\s+\.braid-msg-user-body\s*\{/);

  await withFakeBoardEnv(async ({ BraidBoard, container }) => {
    const ws = 'D:\\CodeApp\\workSpace\\braid';
    const job = makeJob('dsh-files-1', {
      caller_match: true,
      prompt_preview: 'Check files',
      touched_files: ['D:\\CodeApp\\workSpace\\braid\\src\\ui\\parts\\workbench.js'],
    });
    const board = BraidBoard.mount(container, {
      host: 'agy',
      fetchBoard: async () => ({ workspace: ws, jobs: [job] }),
      fetchDetail: async () => ({
        ok: true,
        prompt: 'Check files',
        result_text: 'Done.',
        progress: { touched_files: job.touched_files, activities: [{ tool: 'edit' }] },
      }),
    });
    await flushMicrotasks();
    container.querySelector('.braid-task-summary').click();
    await flushMicrotasks();
    assert.equal(container.querySelectorAll('.braid-file-pill').length, 0);
    container.querySelector('.braid-trace-meta').click();
    const pills = container.querySelectorAll('.braid-file-pill');
    assert.equal(pills.length, 1);
    assert.equal(pills[0].textContent, 'src/ui/parts/workbench.js');
    assert.equal(pills[0].title, 'D:\\CodeApp\\workSpace\\braid\\src\\ui\\parts\\workbench.js');
    board.destroy();
  });
});

test('model picker matches defaults, clears to inherit, and resets effort', async () => {
  await withFakeBoardEnv(async ({ BraidBoard, container }) => {
    const { adapter, state } = createSettingsFixture(ALL_ENABLED, {
      listModels: async () => ({
        ok: true,
        targets: {
          agy: { models: [mOpt('gemini-4-hydrogen', ['low', 'medium', 'high'])] },
          codex: { models: [mOpt('m1', ['low', 'medium', 'high']), mOpt('m2', ['low', 'high'])] },
          dsh: { models: [mOpt('minimax-m4', ['low', 'high'])] },
          grok: { models: [mOpt('grok-4.7', ['low', 'high'])] },
        },
        defaults: {
          agy: { model: 'gemini-4-hydrogen-medium', effort: 'medium' },
          codex: { model: 'sol', effort: 'medium' },
          dsh: { model: 'custom-wb', effort: 'high' },
          grok: { model: 'grok-4.7', effort: 'high' },
        },
        mappings: { codex: { sol: 'm1' } },
      }),
    });
    BraidBoard.mountSettings(container, adapter);
    await flushMicrotasks();

    assert.ok(slotTrig(container, 'grok'));
    assert.equal(slotTrig(container, 'agy').dataset.value, 'gemini-4-hydrogen');
    assert.equal(slotTrig(container, 'codex').dataset.value, 'm1');
    const dshTrig = slotTrig(container, 'dsh');
    assert.equal(dshTrig.dataset.value, 'custom-wb');
    assert.equal(dshTrig.dataset.selected, 'true');

    dshTrig.click();
    await flushMicrotasks();
    container.querySelector('.braid-model-option[data-value="inherit"]').click();
    await flushMicrotasks();
    assert.deepEqual(state.saves.slice(0, 2), [
      { target: 'dsh', key: 'model', value: 'inherit' },
      { target: 'dsh', key: 'effort', value: 'inherit' },
    ]);

    slotTrig(container, 'codex').click();
    await flushMicrotasks();
    container.querySelector('.braid-model-option[data-value="m2"]').click();
    await flushMicrotasks();
    assert.deepEqual(state.saves.slice(2, 4), [
      { target: 'codex', key: 'model', value: 'm2' },
      { target: 'codex', key: 'effort', value: 'inherit' },
    ]);
  });
});

test('sidebar cards render content first and sanitize old Markdown payloads', async () => {
  await withFakeBoardEnv(async ({ BraidBoard, container }) => {
    const job = makeJob('md-card-1', {
      target: 'agy',
      caller_match: true,
      prompt_preview: '## Fix `braid_result` **card** layout',
      latest_text:
        'Status: DONE\n\n## Summary\n`src/board-cache.mjs` 新增 **stripMarkdownPreview**，' +
        '卡片预览不再显示原始 Markdown。\n- 第二行 `细节` 也应保持干净。',
    });
    const board = BraidBoard.mount(container, {
      host: 'agy',
      getInitialState: () => ({ workspaceLabel: '/ws', sessionId: 's1' }),
      fetchBoard: async () => ({ workspace: '/ws', caller_session_id: 's1', jobs: [job] }),
    });
    await flushMicrotasks();

    const card = container.querySelector('.braid-task-card');
    assert.ok(card);
    assert.equal(
      card.querySelector('.braid-task-query-preview').textContent,
      'Fix braid_result card layout'
    );
    const result = card.querySelector('.braid-task-result-meta');
    const quick = card.querySelector('.braid-task-quick-actions');
    assert.ok(result, 'settled card renders a result summary block');
    assert.ok(quick, 'settled card keeps its compact quick actions');
    assert.ok(
      card.children.indexOf(result) < card.children.indexOf(quick),
      'result summary comes before the quick-action footer'
    );
    const excerpt = result.querySelector('.braid-task-result-excerpt');
    assert.ok(excerpt);
    assert.match(excerpt.textContent, /src\/board-cache\.mjs 新增 stripMarkdownPreview/u);
    assert.doesNotMatch(excerpt.textContent, /`|\*\*|Status: DONE|## /u);
    board.destroy();
  });
});

test('model picker keeps dropdowns on refresh and applies pending_probe', async () => {
  await withFakeBoardEnv(async ({ BraidBoard, container }) => {
    const probe = createDeferred();
    const ref = createDeferred();
    const calls = [];
    const { adapter } = createSettingsFixture(ALL_ENABLED, {
      listModels: (opts) => {
        calls.push(opts);
        if (opts.target === 'agy') return probe.promise;
        if (opts.refresh) return ref.promise;
        return Promise.resolve({
          ok: true,
          targets: { agy: { models: [mOpt('gem-fb')], pending_probe: true } },
          defaults: {},
        });
      },
    });
    BraidBoard.mountSettings(container, adapter);
    await flushMicrotasks();
    assert.deepEqual(calls, [
      { refresh: false, fast: true },
      { target: 'agy', refresh: true },
    ]);

    probe.resolve({ ok: true, targets: { agy: { models: [mOpt('gem-live')] } } });
    await flushMicrotasks();
    slotTrig(container, 'agy').click();
    await flushMicrotasks();
    assert.ok(container.querySelector('.braid-model-option[data-value="gem-live"]'));
    container.querySelector('.braid-model-option[aria-selected="true"]').click();
    await flushMicrotasks();

    container.querySelector('[data-action="settings-refresh-models"]').click();
    await flushMicrotasks();
    assert.ok(slotTrig(container, 'agy'));
    assert.equal(container.querySelector('.braid-model-hint[data-state="loading"]'), null);
    ref.resolve({ ok: true, targets: { agy: { models: [mOpt('gem-fresh')] } }, defaults: {} });
    await flushMicrotasks();
  });
});

test('settings keeps popover on loadSettings(true) and search focus on input', async () => {
  await withFakeBoardEnv(async ({ BraidBoard, doc, container }) => {
    const origCreate = doc.createElement;
    doc.createElement = (tag) => {
      const node = origCreate(tag);
      node.focus = () => (doc.activeElement = node);
      node.setSelectionRange = (s, e) => {
        node.selectionStart = s;
        node.selectionEnd = e;
      };
      return node;
    };
    const targets = createDeferred();
    const { adapter } = createSettingsFixture(ALL_ENABLED, {
      getSettings: ({ includeTargets } = {}) =>
        includeTargets
          ? targets.promise
          : Promise.resolve(makeSettingsRes(ALL_ENABLED, { targets: null })),
      listTrajectories: async () => ({
        ok: true,
        trajectories: [{ id: 't1', workspace_root: '/repo/a', total: 1, is_active: true }],
      }),
      fetchTrajectoryJobs: async () => ({
        ok: true,
        jobs: [makeJob('j1', { prompt_preview: 'abc task' })],
      }),
    });
    BraidBoard.mountSettings(container, adapter);
    await flushMicrotasks();

    container.querySelector('.braid-model-select').click();
    await flushMicrotasks();
    assert.equal(countPopovers(doc, container), 1);

    targets.resolve(
      makeSettingsRes(ALL_ENABLED, { targets: { dsh: { installed: true, version: '2.0' } } })
    );
    await flushMicrotasks();
    assert.equal(countPopovers(doc, container), 1);
    container.querySelector('.braid-model-option[aria-selected="true"]').click();
    await flushMicrotasks();
    assert.equal(countPopovers(doc, container), 0);
    assert.match(collectText(container), /2\.0/);

    container.querySelector('[data-settings-tab="sessions"]').click();
    await flushMicrotasks();
    assert.ok(container.querySelector('[data-action="settings-refresh-sessions"]'));
    const inp = container.querySelector('.braid-set-search');
    inp.focus();
    Object.assign(inp, { value: 'abc', selectionStart: 3, selectionEnd: 3 });
    inp.emit('input', { target: inp });
    const freshInp = container.querySelector('.braid-set-search');
    assert.equal(doc.activeElement, freshInp);
    assert.equal(freshInp.selectionStart, 3);
  });
});
