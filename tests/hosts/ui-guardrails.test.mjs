import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { collectText, flushMicrotasks, withFakeBoardEnv } from '../helpers/fake-dom.mjs';
import { ROOT_DIR } from '../helpers/paths.mjs';

const PARTS_DIR = path.join(ROOT_DIR, 'src', 'ui', 'parts');

// Guardrail 1 — theme tokens. The token source of truth plus brand artwork
// (SVG glyphs, palette swatch data) may hold raw colours; chrome may not.
const COLOR_EXEMPT_FILES = new Set(['tokens.css', 'icons.js', 'i18n.js']);
const HEX_COLOR = /(^|[^\w-])#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{3,4})(?![\w-])/;
const RGB_COLOR = /\brgba?\(/;

function partNames(ext) {
  return fs.readdirSync(PARTS_DIR).filter((name) => name.endsWith(ext));
}

function readPart(name) {
  return fs.readFileSync(path.join(PARTS_DIR, name), 'utf8').replace(/\r\n/g, '\n');
}

// Drops CSS/JS comments so prose about tokens cannot trip the colour scan.
function stripComments(source) {
  let out = '';
  let quote = '';
  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i];
    const next = source[i + 1];
    if (quote) {
      out += ch;
      if (ch === '\\') out += source[++i] ?? '';
      else if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch;
      out += ch;
    } else if (ch === '/' && next === '*') {
      const end = source.indexOf('*/', i + 2);
      i = end === -1 ? source.length : end + 1;
    } else if (ch === '/' && next === '/') {
      const end = source.indexOf('\n', i + 2);
      i = end === -1 ? source.length : end - 1;
    } else {
      out += ch;
    }
  }
  return out;
}

function colorLiteralLines(name) {
  return stripComments(readPart(name))
    .split('\n')
    .flatMap((line, index) =>
      HEX_COLOR.test(line) || RGB_COLOR.test(line) ? [`${name}:${index + 1}`] : []
    );
}

// `i18n-v13.js` (and any later i18n part) only assigns onto the table `i18n.js` declares, so the
// base file always loads first.
function i18nPartNames() {
  const extras = partNames('.js')
    .filter((name) => /^i18n-.+\.js$/u.test(name) || name === 'recovery.js')
    .sort();
  return ['i18n.js', ...extras];
}

function loadI18N() {
  const context = vm.createContext({
    localStorage: { getItem: () => null, setItem() {} },
    console,
  });
  const code = i18nPartNames()
    .map((name) => readPart(name))
    .join('\n');
  vm.runInContext(`${code}\n;globalThis.__I18N = I18N;`, context);
  return context.__I18N;
}

test('colorGuard: chrome styles and scripts use theme tokens, not raw colours', () => {
  // Self-check so a broken detector cannot silently pass everything.
  assert.ok(HEX_COLOR.test('color: #d97757;'), 'detector must catch hex colours');
  assert.ok(RGB_COLOR.test('box-shadow: 0 1px 2px rgba(0, 0, 0, 0.2);'), 'detector must catch rgb');
  assert.ok(
    !HEX_COLOR.test('a[href="#braid-main"] { color: red; }'),
    'detector must skip #id refs'
  );

  const offenders = [...partNames('.css'), ...partNames('.js')]
    .filter((name) => !COLOR_EXEMPT_FILES.has(name))
    .flatMap(colorLiteralLines);
  assert.deepEqual(offenders, [], 'use var(--braid-*) tokens from tokens.css instead');
});

test('claudeTokens: warm parchment canvas and the editorial serif stack', () => {
  const tokens = readPart('tokens.css');
  assert.match(tokens, /--braid-bg:\s*#faf9f5;/u, 'the default canvas is warm parchment');
  assert.match(tokens, /--braid-ink:\s*#141413;/u, 'the default ink is Anthropic carbon');
  assert.match(tokens, /--braid-font-prose:[^;]*'Georgia'[^;]*'Noto Serif SC'/u);
  assert.match(tokens, /--braid-font-code:[^;]*'Cascadia Code'/u);
  assert.match(tokens, /--braid-code-inline-bg:/u, 'inline code has a semantic token');
});

test('markdownInlineCode: inline code stays borderless and token-driven', () => {
  const block = readPart('markdown.css').match(/\.braid-md-code-inline\s*\{([^}]*)\}/u);
  assert.ok(block, '.braid-md-code-inline must be declared');
  assert.doesNotMatch(block[1], /border\s*:/u, 'no hairline border around inline code');
  assert.match(block[1], /var\(--braid-code-inline-bg/u);
});

test('i18nParity: en and zh stay in lockstep', () => {
  const I18N = loadI18N();
  const enKeys = Object.keys(I18N.en);
  const zhKeys = Object.keys(I18N.zh);
  assert.deepEqual(
    enKeys.filter((key) => !(key in I18N.zh)),
    [],
    'keys present in en but missing from zh'
  );
  assert.deepEqual(
    zhKeys.filter((key) => !(key in I18N.en)),
    [],
    'keys present in zh but missing from en'
  );

  const problems = [];
  for (const key of enKeys) {
    const en = I18N.en[key];
    const zh = I18N.zh[key];
    for (const [lang, value] of [
      ['en', en],
      ['zh', zh],
    ]) {
      if (typeof value === 'string' && !value.trim()) problems.push(`${key}.${lang} is empty`);
      else if (typeof value !== 'string' && typeof value !== 'function') {
        problems.push(`${key}.${lang} is a ${typeof value}`);
      }
    }
    if (typeof en !== typeof zh) {
      problems.push(`${key}: typeof en=${typeof en} but typeof zh=${typeof zh}`);
      continue;
    }
    if (typeof en !== 'function') continue;
    if (en.length !== zh.length) {
      problems.push(`${key}: arity en=${en.length} but zh=${zh.length}`);
      continue;
    }
    for (const [lang, value] of [
      ['en', en],
      ['zh', zh],
    ]) {
      let rendered;
      try {
        rendered = value('x', 1, {});
      } catch (err) {
        problems.push(`${key}.${lang} threw: ${err.message}`);
        continue;
      }
      if (typeof rendered !== 'string' || !rendered.trim()) {
        problems.push(`${key}.${lang} rendered ${JSON.stringify(rendered)}`);
      }
    }
  }
  assert.deepEqual(problems, []);
});

// Guardrail 3 — lazy Settings/ModelPicker. The sidebar's first paint must not build hidden
// settings/model DOM or fire `settings:get` / `listModels`; opening the drawer/view may.
function lazyAdapter(calls, extra = {}) {
  return {
    host: 'agy',
    getInitialState: () => ({ workspaceLabel: '/ws', sessionId: 's1' }),
    fetchBoard: async () => ({ workspace: '/ws', jobs: [] }),
    getSettings: async () => {
      calls.settings += 1;
      return { ok: true, config: { ui: { groupThreads: true } }, enabled_agents: {} };
    },
    patchSettings: async () => ({ ok: true, config: { ui: {} }, enabled_agents: {} }),
    listModels: async () => {
      calls.models += 1;
      return { ok: true, targets: {}, defaults: {} };
    },
    runDoctor: async () => {
      calls.doctor += 1;
      return { ok: true };
    },
    ...extra,
  };
}

test('lazyInit: first paint builds no Settings/ModelPicker DOM and fetches nothing', async () => {
  await withFakeBoardEnv(async ({ BraidBoard, container }) => {
    const calls = { settings: 0, models: 0, doctor: 0 };
    const board = BraidBoard.mount(container, lazyAdapter(calls));
    await flushMicrotasks();
    assert.deepEqual(calls, { settings: 0, models: 0, doctor: 0 });
    assert.equal(container.querySelector('.braid-model-section'), null);
    assert.equal(container.querySelector('.braid-set-root'), null);
    assert.equal(container.querySelectorAll('.braid-agent-toggle').length, 0);

    container.querySelector('.braid-gear-btn').click();
    await flushMicrotasks();
    assert.equal(calls.settings > 0, true, 'opening the drawer loads settings prefs');
    assert.equal(calls.models > 0, true, 'opening the drawer loads the model catalog');
    assert.ok(container.querySelector('.braid-model-section'));
    assert.equal(calls.doctor, 0, 'doctor stays behind the explicit scan button');
    board.destroy();

    const wbCalls = { settings: 0, models: 0, doctor: 0 };
    const wb = BraidBoard.mountWorkbench(container, lazyAdapter(wbCalls));
    await flushMicrotasks();
    assert.deepEqual(wbCalls, { settings: 0, models: 0, doctor: 0 });
    assert.equal(container.querySelector('.braid-set-root'), null);
    assert.equal(container.querySelector('.braid-set-tab'), null);

    container.querySelector('[data-wb-nav="settings"]').click();
    await flushMicrotasks();
    assert.ok(container.querySelector('.braid-set-tabs'), 'the settings view mounts on demand');
    assert.equal(wbCalls.settings > 0, true);
    wb.destroy();

    // A direct mountSettings call is still an explicit open: it mounts and fetches immediately.
    const directCalls = { settings: 0, models: 0, doctor: 0 };
    const inst = BraidBoard.mountSettings(container, lazyAdapter(directCalls));
    await flushMicrotasks();
    assert.equal(container.querySelectorAll('.braid-set-tab').length, 3);
    assert.equal(directCalls.settings > 0, true);
    inst.destroy();
  });
});

test('lazyInit: flow trace tab mounts only when opened', async () => {
  await withFakeBoardEnv(async ({ BraidBoard, container }) => {
    const calls = { settings: 0, models: 0, doctor: 0, detail: 0 };
    const job = {
      id: 'flow-lazy-1',
      target: 'flow',
      status: 'attention',
      reason: 'waiting_approval',
      workflow_phase: 'waiting_approval',
      prompt_preview: 'Staged flow',
      started_at: '2026-12-06T00:00:00Z',
      workflow: { phase: 'waiting_approval', execution_seq: 1, stages: [], tasks: {} },
    };
    const adapter = lazyAdapter(calls, {
      fetchBoard: async () => ({ workspace: '/ws', jobs: [job] }),
      fetchDetail: async () => {
        calls.detail += 1;
        return {
          ok: true,
          job_id: job.id,
          job,
          prompt: '',
          result_text: '',
          timeline: { items: [] },
          progress: { activities: [], touched_files: [] },
        };
      },
    });
    const wb = BraidBoard.mountWorkbench(container, adapter);
    await flushMicrotasks();
    assert.equal(container.querySelector('.braid-ins-trace'), null);

    container.querySelector('[data-ins-tab="trace"]').click();
    await flushMicrotasks();
    assert.ok(container.querySelector('.braid-ins-trace'), 'trace tab mounts when selected');
    assert.equal(calls.detail, 1, 'the selected flow detail is fetched once, not polled');
    wb.destroy();
  });
});

// The folded process head already reports duration, thoughts, tools and files, so the old
// execution-summary bar must not stack a second near-identical line above it.
function summaryAdapter(job, timeline) {
  return {
    host: 'agy',
    getInitialState: () => ({ workspaceLabel: '/ws', sessionId: 's1' }),
    fetchBoard: async () => ({ workspace: '/ws', jobs: [job] }),
    fetchDetail: async () => ({
      ok: true,
      job_id: job.id,
      job,
      prompt: job.prompt_preview,
      result_text: 'Answer.',
      timeline,
      progress: { activities: [], touched_files: [] },
    }),
    getSettings: async () => ({ ok: true, config: { ui: {} }, enabled_agents: {} }),
    listModels: async () => ({ ok: true, targets: {}, defaults: {} }),
  };
}

test('execSummary: yields to the process fold only when timeline data exists', async () => {
  await withFakeBoardEnv(async ({ BraidBoard, container }) => {
    const job = {
      id: 'summary-1',
      target: 'agy',
      status: 'done',
      model: 'm',
      prompt_preview: 'Audit the release',
      started_at: '2026-12-06T00:00:00Z',
    };
    const withTimeline = BraidBoard.mountWorkbench(
      container,
      summaryAdapter(job, {
        items: [{ kind: 'tool', id: 't1', tool: 'read_file', status: 'done' }],
        byte_offset: 10,
      })
    );
    await flushMicrotasks();
    container.querySelector('.braid-wb-card').click();
    await flushMicrotasks();
    const hiddenSummary = container.querySelector('.braid-exec-summary');
    assert.ok(hiddenSummary, 'the summary node stays mounted for keyed patching');
    assert.equal(hiddenSummary.hidden, true, 'timeline data hides the duplicate bar');
    assert.ok(container.querySelector('.braid-live-stream'), 'the process fold takes its place');
    withTimeline.destroy();

    const plain = BraidBoard.mountWorkbench(container, summaryAdapter(job, { items: [] }));
    await flushMicrotasks();
    container.querySelector('.braid-wb-card').click();
    await flushMicrotasks();
    const visibleSummary = container.querySelector('.braid-exec-summary');
    assert.ok(visibleSummary, 'without a timeline the summary bar is the only process signal');
    assert.equal(visibleSummary.hidden, false);
    plain.destroy();
  });
});

test('visualSystem: tokens.css defines button hierarchy, focus ring, and status tokens', () => {
  const tokensCss = fs.readFileSync(path.join(PARTS_DIR, 'tokens.css'), 'utf8');
  for (const needle of [
    '--braid-focus-ring-strong',
    '--braid-status-',
    '.braid-btn-primary',
    '.braid-btn-secondary',
    '.braid-btn-danger',
    ':focus-visible',
    '.braid-status-chip',
  ]) {
    assert.ok(tokensCss.includes(needle), `tokens.css should declare ${needle}`);
  }
});

// Wave 2 Step 09: the Version & Updates card renders version, toggle, check button, and the
// honest downgrade command for a non-auto-updatable install.
test('settingsUpdateCard: renders version, toggle, check and downgrade command', async () => {
  await withFakeBoardEnv(async ({ BraidBoard, container }) => {
    const update = {
      current_version: '1.5.0',
      latest_version: '1.6.0',
      update_available: true,
      checked_at: '2026-12-18T00:00:00Z',
      error: null,
      update_check_enabled: true,
      disabled_by_env: false,
      releases_url: 'https://github.com/RicardoZengg/braid/releases',
      install_mode: 'local-git',
      can_auto_update: false,
      downgrade_reason: 'git-checkout',
      upgrade_command: 'git pull && npm run sync:ui && node bin/braid.mjs install',
    };
    const adapter = {
      host: 'agy',
      getSettings: async () => ({
        ok: true,
        config: { ui: {} },
        enabled_agents: {},
        update,
      }),
      listModels: async () => ({ ok: true, targets: {}, defaults: {} }),
      checkUpdate: async () => ({ ok: true, update }),
      applyUpdate: async () => ({
        ok: false,
        downgraded: true,
        reason: 'git-checkout',
        upgrade_command: update.upgrade_command,
      }),
    };
    const inst = BraidBoard.mountSettings(container, adapter);
    await flushMicrotasks();
    container.querySelector('[data-settings-tab="runtime"]').click();
    await flushMicrotasks();

    const card = container.querySelector('[data-update-card="true"]');
    assert.ok(card, 'the Version & Updates card must render');
    assert.ok(container.querySelector('[data-setting-toggle="update-check"]'));
    assert.ok(container.querySelector('[data-action="check-update"]'));
    assert.equal(container.querySelector('[data-action="apply-update"]'), null);
    const text = collectText(card);
    assert.match(text, /1\.6\.0/u);
    assert.match(text, /git pull/u);
    assert.ok(container.querySelector('[data-action="copy-upgrade-cmd"]'));
    inst.destroy();
  });
});

// Wave 2 Step 09b: a per-agent slow-response tolerance switch lives under each model picker.
test('settingsAgents: per-agent slow-response switch patches defaults', async () => {
  await withFakeBoardEnv(async ({ BraidBoard, container }) => {
    const patches = [];
    const makeAdapter = (defaults) => ({
      host: 'agy',
      getSettings: async () => ({
        ok: true,
        config: defaults ? { defaults } : {},
        enabled_agents: {},
      }),
      listModels: async () => ({ ok: true, targets: {}, defaults: {} }),
      patchSettings: async (patch) => {
        patches.push(patch);
        return { ok: true, config: {}, enabled_agents: {} };
      },
    });

    // Default OFF: an understated toggle, no preset selector.
    const off = BraidBoard.mountSettings(container, makeAdapter(null), { initialTab: 'agents' });
    await flushMicrotasks();
    const offRow = container.querySelector('[data-slow-tolerance-target="codex"]');
    assert.ok(offRow, 'per-agent slow-response row must render');
    const offToggle = offRow.querySelector('[data-action="toggle-slow-tolerance"]');
    assert.ok(offToggle);
    assert.equal(offToggle.getAttribute('aria-checked'), 'false');
    assert.equal(offRow.querySelectorAll('[data-stall-preset]').length, 0);
    offToggle.click();
    await flushMicrotasks();
    assert.deepEqual(patches[0], { defaults: { codex: { stallTimeout: '10m' } } });
    off.destroy();

    // ON: 5m / 10m / 15m / none presets, each patching the per-target value.
    const on = BraidBoard.mountSettings(
      container,
      makeAdapter({ codex: { stallTimeout: '10m' } }),
      { initialTab: 'agents' }
    );
    await flushMicrotasks();
    const onRow = container.querySelector('[data-slow-tolerance-target="codex"]');
    assert.equal(
      onRow.querySelector('[data-action="toggle-slow-tolerance"]').getAttribute('aria-checked'),
      'true'
    );
    const presets = [...onRow.querySelectorAll('[data-stall-preset]')].map((b) =>
      b.getAttribute('data-stall-preset')
    );
    assert.deepEqual(presets, ['5m', '10m', '15m', 'none']);
    onRow.querySelector('[data-stall-preset="15m"]').click();
    await flushMicrotasks();
    assert.deepEqual(patches[patches.length - 1], { defaults: { codex: { stallTimeout: '15m' } } });
    on.destroy();

    // Toggling OFF clears the override back to the builtin default.
    const onAgain = BraidBoard.mountSettings(
      container,
      makeAdapter({ codex: { stallTimeout: '10m' } }),
      { initialTab: 'agents' }
    );
    await flushMicrotasks();
    await flushMicrotasks();
    const againRow = container.querySelector('[data-slow-tolerance-target="codex"]');
    assert.ok(againRow, 'the slow-response row must render on a fresh mount');
    const againToggle = againRow.querySelector('[data-action="toggle-slow-tolerance"]');
    assert.ok(againToggle);
    againToggle.click();
    await flushMicrotasks();
    assert.deepEqual(patches[patches.length - 1], { defaults: { codex: { stallTimeout: null } } });
    onAgain.destroy();
  });
});

test('workbenchSidebarResize: drag width, snap-collapse, and dblclick reset', async () => {
  await withFakeBoardEnv(async ({ BraidBoard, container, doc }) => {
    const calls = { settings: 0, models: 0, doctor: 0 };
    const wb = BraidBoard.mountWorkbench(container, lazyAdapter(calls));
    await flushMicrotasks();

    const root = container.querySelector('.braid-wb');
    const sidebar = container.querySelector('.braid-wb-sidebar');
    const resizer = container.querySelector('[data-action="resize-sidebar"]');
    assert.ok(root && sidebar && resizer, 'workbench renders draggable sidebar resizer');

    const props = new Map();
    root.style = {
      setProperty: (k, v) => props.set(k, v),
      removeProperty: (k) => props.delete(k),
    };
    root.getBoundingClientRect = () => ({ left: 0, width: 1200 });

    resizer.emit('pointerdown', { button: 0, preventDefault() {} });
    doc.emit('pointermove', { clientX: 320 });
    doc.emit('pointerup', {});
    assert.equal(props.get('--braid-wb-sidebar-w'), '320px');
    assert.equal(globalThis.localStorage.getItem('braid.wb.sidebarWidth'), '320');

    resizer.emit('pointerdown', { button: 0, preventDefault() {} });
    doc.emit('pointermove', { clientX: 90 });
    doc.emit('pointerup', {});
    assert.equal(sidebar.classList.contains('is-collapsed'), true, 'dragging < 130px collapses');

    resizer.emit('dblclick', {});
    assert.equal(props.has('--braid-wb-sidebar-w'), false, 'dblclick clears custom width');
    assert.equal(globalThis.localStorage.getItem('braid.wb.sidebarWidth'), null);
    assert.equal(sidebar.classList.contains('is-collapsed'), false, 'dblclick restores sidebar');

    wb.destroy();
  });
});
