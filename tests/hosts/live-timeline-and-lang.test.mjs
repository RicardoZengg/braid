import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { collectText, createFakeNode } from '../helpers/fake-dom.mjs';
import { ROOT_DIR } from '../helpers/paths.mjs';
import { BUILTIN_CONFIG } from '../../src/config-defaults.mjs';
import { patchGlobalConfig } from '../../src/config.mjs';
import { buildPromptEnvelope, resolveEnvelopeResponseLanguage } from '../../src/envelope.mjs';

const PARTS_DIR = path.join(ROOT_DIR, 'src', 'ui', 'parts');

// The live timeline parts are plain scripts inside the generated board bundle; load them in a bare
// context with the DOM helpers they expect so the semantic summaries can be asserted directly.
function loadTimelineParts() {
  const context = vm.createContext({
    console,
    el: (tag, cls, text) => {
      const node = createFakeNode(tag);
      node.className = cls || '';
      if (text !== undefined) node.textContent = String(text);
      return node;
    },
    renderFormattedMarkdown: () => createFakeNode('div'),
  });
  const read = (name) => fs.readFileSync(path.join(PARTS_DIR, name), 'utf8');
  vm.runInContext(
    `${read('i18n.js')}\n${read('dom-patch.js')}\n${read('timeline-format.js')}\n` +
      `${read('i18n-v13.js')};${read('telemetry-strip.js')};${read('inspector-timeline.js')}\n` +
      ';globalThis.__TL = { I18N, buildLiveEntries, renderLiveStream, renderLiveTimelineEntry, ' +
      'renderLiveToolRow, adoptLiveEntryContent, patchKeyedChildren, syncLiveStreamHead, ' +
      'resolveTimelineStats };',
    context
  );
  const api = context.__TL;
  return Object.assign({ en: api.I18N.en, zh: api.I18N.zh }, api);
}

function toolItem(id, tool, status, inputPreview) {
  return { kind: 'tool', id, tool, status, input_preview: inputPreview, output_preview: '' };
}

function summaryText(parts, item) {
  const row = parts.renderLiveToolRow(item, parts.en);
  assert.equal(row.tagName, 'details', 'every tool step is an expandable details row');
  assert.equal(Boolean(row.open), false, 'raw details start collapsed');
  return { row, text: collectText(row.children[0]) };
}

test('live tool summaries stay readable for full and truncated tool JSON', () => {
  const parts = loadTimelineParts();

  const read = summaryText(
    parts,
    toolItem(
      'r1',
      'read_file',
      'done',
      '{"file_path":"D:\\\\repo\\\\src\\\\ui\\\\parts\\\\board-cache.mjs","offset":1,"limit":40}'
    )
  );
  assert.match(read.text, /Read/);
  assert.match(read.text, /board-cache\.mjs/);
  assert.match(read.text, /L1–40/);
  assert.doesNotMatch(read.text, /file_path|\\/);
  assert.ok(read.row.children[1]);

  const truncatedRead = summaryText(
    parts,
    toolItem('r2', 'read', 'done', '{"file_path":"src/ui/parts/board-cache.mjs"')
  );
  assert.match(truncatedRead.text, /Read/);
  assert.match(truncatedRead.text, /board-cache\.mjs/);

  const edit = summaryText(
    parts,
    toolItem(
      'e1',
      'edit_file',
      'done',
      '{"file_path":"src/ui/parts/inspector-timeline.js","old_string":"const a = 1;",' +
        '"new_string":"const a = 2;"}'
    )
  );
  assert.match(edit.text, /Edit/);
  assert.match(edit.text, /inspector-timeline\.js/);
  assert.doesNotMatch(edit.text, /new_string|old_string|\{/);

  const write = summaryText(
    parts,
    toolItem(
      'w1',
      'write',
      'done',
      '{"file_path":"src/ui/parts/timeline-format.js",' +
        '"content":"export function helper() {\\n  return 1;'
    )
  );
  assert.match(write.text, /Create/);
  assert.match(write.text, /timeline-format\.js/);
  assert.doesNotMatch(write.text, /content|export function|\{/);

  const grep = summaryText(
    parts,
    toolItem('g1', 'grep', 'done', '{"pattern":"liveTool","path":"src/ui/parts"}')
  );
  assert.match(grep.text, /Search/);
  assert.match(grep.text, /liveTool/);
  assert.match(grep.text, /parts/);
  assert.doesNotMatch(grep.text, /pattern|\{/);

  // AGY tool events carry PascalCase parameters (`AbsolutePath`, `CommandLine`).
  const agyEdit = summaryText(
    parts,
    toolItem('e2', 'replace_file_content', 'done', '{"AbsolutePath":"src/a.mjs"}')
  );
  assert.match(agyEdit.text, /Edit/);
  assert.match(agyEdit.text, /a\.mjs/);
  const agyCommand = summaryText(
    parts,
    toolItem('x4', 'run_command', 'done', '{"CommandLine":"cd /repo; npm run lint"}')
  );
  assert.match(agyCommand.text, /npm run lint/);
  assert.doesNotMatch(agyCommand.text, /cd \/repo/);

  const described = summaryText(
    parts,
    toolItem(
      'x1',
      'pwsh',
      'done',
      '{"description":"Run lint","command":"cd D:\\\\ws\\\\braid; npm run lint"}'
    )
  );
  assert.match(described.text, /Run/);
  assert.match(described.text, /Run lint/);
  assert.doesNotMatch(described.text, /cd |\\{/);

  const bareCommand = summaryText(
    parts,
    toolItem('x2', 'bash', 'done', '{"command":"cd /repo/braid && npm run format:check"}')
  );
  assert.match(bareCommand.text, /npm run format:check/);
  assert.doesNotMatch(bareCommand.text, /cd \/repo/);

  const truncatedCommand = summaryText(
    parts,
    toolItem('x3', 'run_checks', 'done', '{"command":"npm run lin')
  );
  assert.match(truncatedCommand.text, /npm run lin/);
  assert.doesNotMatch(truncatedCommand.text, /\{/);

  // Raw input stays available inside the collapsed body for debugging.
  const rawBody = collectText(read.row.children[1]);
  assert.match(rawBody, /file_path/);
  assert.match(rawBody, /board-cache\.mjs/);
});

test('finished read/search steps fold into a burst while running tools stay visible', () => {
  const parts = loadTimelineParts();
  const running = toolItem('x1', 'pwsh', 'running', '{"command":"npm test"}');
  const read1 = toolItem('r1', 'read', 'done', '{"file_path":"src/a.mjs"}');
  const read2 = toolItem('r2', 'grep', 'done', '{"pattern":"foo","path":"src"}');
  const read3 = toolItem('r3', 'read', 'done', 'a.mjs');

  // A lone finished read never folds; a running read never folds either.
  assert.equal(parts.buildLiveEntries([read1]).length, 1);
  assert.equal(parts.buildLiveEntries([read1]).at(0).item.kind, 'tool');
  const withRunning = parts.buildLiveEntries([
    toolItem('rr', 'read', 'running', 'b.mjs'),
    read1,
    read2,
  ]);
  assert.deepEqual([...withRunning.map((entry) => entry.item.kind)], ['tool', 'burst']);

  const openKeys = new Set();
  const state = {
    openKeys,
    onToggle: (key, open) => (open ? openKeys.add(key) : openKeys.delete(key)),
  };
  const stream = parts.renderLiveStream({ items: [running, read1, read2] }, parts.en, true, state);
  const body = stream.querySelector('.braid-live-stream-body');
  assert.equal(body.children.length, 2);
  assert.ok(body.children[0].classList.contains('is-running'), 'running step stays independent');
  const burst = body.children[1];
  assert.equal(burst.className, 'braid-live-burst');
  assert.equal(burst.tagName, 'details');
  assert.equal(Boolean(burst.open), false, 'bursts are collapsed by default');
  const burstKey = 'burst:tool:r1';
  assert.equal(burst.dataset.liveKey, burstKey);
  assert.equal(burst.querySelectorAll('.braid-live-tool').length, 2);
  assert.match(collectText(burst.children[0]), /Review · 2 files & searches/);

  // Expanding the burst is remembered, then a delta appending one more read patches it in place.
  burst.open = true;
  burst.emit('toggle');
  assert.ok(openKeys.has(burstKey));
  const nextEntries = parts.buildLiveEntries([running, read1, read2, read3]);
  parts.patchKeyedChildren(body, nextEntries, {
    getKey: (entry) => entry.key,
    create: (entry) => parts.renderLiveTimelineEntry(entry, parts.en, state),
    update: (node, entry) =>
      parts.adoptLiveEntryContent(node, parts.renderLiveTimelineEntry(entry, parts.en, state)),
  });
  assert.equal(body.children.length, 2);
  assert.equal(body.children[1], burst, 'the expanded burst node keeps its identity');
  assert.equal(burst.open, true, 'expansion survives the incremental refresh');
  assert.equal(burst.querySelectorAll('.braid-live-tool').length, 3);
  assert.match(collectText(burst.querySelectorAll('.braid-live-tool').at(2)), /a\.mjs/);
  assert.ok(body.children[0].classList.contains('is-running'));
});

test('the process fold keeps one quiet header line and remembers a manual toggle', () => {
  const parts = loadTimelineParts();
  const timeline = {
    items: [toolItem('t1', 'pwsh', 'done', '{"command":"npm run lint"}')],
    total_thinking: 8,
    total_tool_calls: 10,
  };
  const running = parts.renderLiveStream(timeline, parts.en, true, {
    openKeys: new Set(),
    elapsedMs: 91_000,
  });
  assert.equal(running.tagName, 'details');
  assert.equal(running.open, true, 'a running process list reads open');
  const head = running.querySelector('.braid-live-head');
  assert.equal(head.children.length, 5, 'status dot, status line, counts, heartbeat and chevron');
  assert.equal(collectText(head.children[3]), 'No events yet');
  assert.match(collectText(head.children[1]), /Running · 1m 31s elapsed/);
  assert.match(collectText(head.children[2]), /8 thoughts, 10 tool calls/);
  assert.equal(running.querySelectorAll('.braid-live-chev').length, 1);

  // Touched files ride along in the same quiet stats line instead of a second summary bar.
  const withFiles = parts.renderLiveStream(timeline, parts.en, false, {
    openKeys: new Set(),
    elapsedMs: 91_000,
    touchedFiles: 3,
  });
  assert.match(collectText(withFiles.querySelector('.braid-live-head-stats')), /3 files/);

  const settled = parts.renderLiveStream(timeline, parts.en, false, {
    openKeys: new Set(),
    elapsedMs: 91_000,
  });
  assert.equal(settled.open, false, 'a settled process list reads collapsed');
  assert.match(collectText(settled.children[0]), /^Done in 1m 31s/);

  // The head clock ticks in place; the mounted row list is left alone.
  parts.syncLiveStreamHead(running, timeline, parts.en, true, {
    elapsedMs: 121_000,
    touchedFiles: 2,
  });
  assert.match(collectText(running.querySelector('.braid-live-head-status')), /2m 1s/);
  assert.match(collectText(running.querySelector('.braid-live-head-stats')), /2 files/);

  // A manual toggle outranks both defaults and survives the next incremental render.
  const state = { openKeys: new Set(), elapsedMs: 91_000 };
  state.onProcToggle = (open) => {
    state.procOpen = open;
  };
  const stream = parts.renderLiveStream(timeline, parts.en, true, state);
  assert.equal(stream.open, true);
  stream.open = false;
  stream.emit('toggle');
  assert.equal(state.procOpen, false);
  assert.equal(
    parts.renderLiveStream(timeline, parts.en, true, state).open,
    false,
    'the remembered collapse wins over the running default'
  );
});

test('thinking and tool rows stay single-line summaries with the raw detail folded away', () => {
  const parts = loadTimelineParts();
  const item = { kind: 'thinking', text: 'Plan the refactor\n- rename helpers\n- rerun lint' };
  const row = parts.renderLiveTimelineEntry({ key: 't0', idx: 0, item }, parts.en, {
    openKeys: new Set(),
  });
  assert.equal(row.tagName, 'details');
  assert.ok(!row.open, 'a thought reads as one gray line until clicked');
  assert.match(collectText(row.children[0]), /Plan the refactor/);
  assert.doesNotMatch(collectText(row.children[0]), /rename helpers/, 'only the first line peeks');
  assert.match(collectText(row.children[1]), /rename helpers/, 'the full thought stays folded');

  const read = parts.renderLiveToolRow(
    toolItem(
      'r9',
      'read_file',
      'done',
      '{"file_path":"src/ui/parts/board-cache.mjs","offset":1,"limit":40}'
    ),
    parts.en
  );
  assert.match(collectText(read.children[0]), /Read·board-cache\.mjs \(L1–40\)/);
  assert.equal(read.children.length, 2, 'raw input stays in the folded body');
});

test('ui.responseLanguage defaults, validation and envelope resolution', () => {
  assert.equal(BUILTIN_CONFIG.ui.responseLanguage, 'auto');
  assert.equal(resolveEnvelopeResponseLanguage({ ui: { lang: 'zh' } }), 'zh');
  assert.equal(resolveEnvelopeResponseLanguage({ ui: { lang: 'en' } }), 'en');
  assert.equal(resolveEnvelopeResponseLanguage({ ui: { lang: 'auto' } }), null);
  assert.equal(resolveEnvelopeResponseLanguage({}), null);
  assert.equal(resolveEnvelopeResponseLanguage(null), null);
  assert.equal(
    resolveEnvelopeResponseLanguage({ ui: { lang: 'zh', responseLanguage: 'zh' } }),
    'zh'
  );
  assert.equal(
    resolveEnvelopeResponseLanguage({ ui: { lang: 'zh', responseLanguage: 'en' } }),
    'en'
  );
  assert.equal(
    resolveEnvelopeResponseLanguage({ ui: { lang: 'zh', responseLanguage: 'off' } }),
    null
  );

  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'braid-response-lang-'));
  const prevHome = process.env.BRAID_HOME;
  process.env.BRAID_HOME = home;
  try {
    assert.throws(
      () => patchGlobalConfig({ ui: { responseLanguage: 'fr' } }),
      /invalid ui\.responseLanguage/u
    );
    const saved = patchGlobalConfig({ ui: { responseLanguage: 'zh' } });
    assert.equal(saved.config.ui.responseLanguage, 'zh');
  } finally {
    if (prevHome === undefined) delete process.env.BRAID_HOME;
    else process.env.BRAID_HOME = prevHome;
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('buildPromptEnvelope injects the response language and raw bypasses it', () => {
  const base = { cwd: '/repo/braid', branch: 'main', readonly: false, preExistingPorcelain: '' };
  const plain = buildPromptEnvelope(base);
  assert.doesNotMatch(plain.header, /Response language/u);
  assert.deepEqual(buildPromptEnvelope({ ...base, responseLanguage: null }), plain);

  const zh = buildPromptEnvelope({ ...base, responseLanguage: 'zh' });
  assert.equal(zh.separator, plain.separator);
  assert.equal(zh.header.split('\n').length, plain.header.split('\n').length + 1);
  assert.match(zh.header, /Simplified Chinese/u);
  assert.match(zh.header, /opening `Status: \.\.\.` line verbatim/u);

  const en = buildPromptEnvelope({ ...base, responseLanguage: 'en' });
  assert.match(en.header, /Write progress updates and your final report in English/u);

  const continuation = buildPromptEnvelope({
    ...base,
    isContinuation: true,
    responseLanguage: 'zh',
  });
  assert.match(continuation.header, /reply in Simplified Chinese/u);

  assert.deepEqual(buildPromptEnvelope({ ...base, raw: true, responseLanguage: 'zh' }), {
    header: '',
    separator: '',
  });
});
