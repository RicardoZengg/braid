import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { flushMicrotasks, withFakeBoardEnv } from '../helpers/fake-dom.mjs';
import { ROOT_DIR } from '../helpers/paths.mjs';

const PARTS_DIR = path.join(ROOT_DIR, 'src', 'ui', 'parts');
const DSH_BRIDGE_PATH = path.join(ROOT_DIR, 'dsh', 'client-bridge.js');

// Guardrail 1 — line ratchet.
const NEW_UI_FILE_MAX_LINES = 500;
const DSH_BRIDGE_MAX_LINES = 500;
// Non-increasing ratchet for files that were already too big when the guardrail landed.
// Lower a ceiling when a file shrinks; delete the entry once the file fits in 500 lines.
const LEGACY_LINE_BASELINES = {
  'diff-review.js': 521,
  'i18n.js': 807,
  'icons.js': 527,
  'model-picker.css': 1024,
  'settings.css': 816,
  'tokens.css': 809,
};

// Guardrail 2 — theme tokens. The token source of truth plus brand artwork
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

function countFileLines(filePath) {
  const lines = fs.readFileSync(filePath, 'utf8').replace(/\r\n/g, '\n').split('\n');
  if (lines.at(-1) === '') lines.pop();
  return lines.length;
}

function lineCount(name) {
  return countFileLines(path.join(PARTS_DIR, name));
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
    .filter((name) => /^i18n-.+\.js$/u.test(name))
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

test('lineRatchet: src/ui/parts files never grow past their line ceiling', () => {
  const files = [...partNames('.js'), ...partNames('.css')].sort();
  const problems = [];
  for (const name of files) {
    const ceiling = LEGACY_LINE_BASELINES[name] ?? NEW_UI_FILE_MAX_LINES;
    const lines = lineCount(name);
    if (lines > ceiling) problems.push(`${name}: ${lines} lines > ceiling ${ceiling}`);
  }
  for (const [name, ceiling] of Object.entries(LEGACY_LINE_BASELINES)) {
    if (!files.includes(name)) {
      problems.push(`${name}: baseline is stale, the file is gone`);
    } else if (lineCount(name) <= NEW_UI_FILE_MAX_LINES) {
      problems.push(`${name}: baseline is retired (${ceiling}), delete the entry`);
    }
  }
  const dshBridgeLines = countFileLines(DSH_BRIDGE_PATH);
  if (dshBridgeLines > DSH_BRIDGE_MAX_LINES) {
    problems.push(
      `dsh/client-bridge.js: ${dshBridgeLines} lines > ceiling ${DSH_BRIDGE_MAX_LINES}`
    );
  }
  assert.deepEqual(problems, []);
});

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
  const dshBridgeLines = countFileLines(DSH_BRIDGE_PATH);
  if (dshBridgeLines > DSH_BRIDGE_MAX_LINES) {
    problems.push(
      `dsh/client-bridge.js: ${dshBridgeLines} lines > ceiling ${DSH_BRIDGE_MAX_LINES}`
    );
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
