/* Inspector live timeline: semantic tool summaries, read-burst folding, stable keys and rows. */
const READ_TOOL_RE =
  /(?:^|[\s_./:-])(read|view|grep|search|find|glob|list|ls|cat|outline|slice|inspect|status)(?:$|[\s_./:-])/i;
const EDIT_TOOL_RE =
  /(?:^|[\s_./:-])(edit|edits|write|patch|apply|create|delete|rm|mv|replace|rename|save)(?:$|[\s_./:-])/i;
const EXEC_TOOL_RE =
  /(?:^|[\s_./:-])(run|exec|bash|shell|cmd|command|terminal|powershell|sh)(?:$|[\s_./:-])/i;

// Live tool families: narrower than the trace classifiers above so a name is summarized once.
const LIVE_READ_TOOL_RE =
  /(?:^|[\s_./:-])(read(?:_file|_slices)?|view(?:_file)?|cat|outline|find(?:_by_name)?|glob|list(?:_dir)?|ls)(?:$|[\s_./:-])/i;
const LIVE_SEARCH_TOOL_RE =
  /(?:^|[\s_./:-])(grep(?:_search)?|search|batch_search|find(?:_by_name)?|glob|list(?:_dir)?|ls)(?:$|[\s_./:-])/i;
const LIVE_EDIT_TOOL_RE =
  /(?:^|[\s_./:-])(edit(?:_file|s)?|write(?:_to_file)?|replace(?:_file_content|_content)?|patch|apply_edits|create(?:_file)?|delete(?:_file)?)(?:$|[\s_./:-])/i;
const LIVE_EXEC_TOOL_RE =
  /(?:^|[\s_./:-])(pwsh|powershell|bash|sh|cmd|run_command|run_checks|command_execution|exec|shell)(?:$|[\s_./:-])/i;
const LIVE_WRITE_TOOL_RE =
  /(?:^|[\s_./:-])(write|write_to_file|create|create_file|new|new_file|save)(?:$|[\s_./:-])/i;
const LIVE_DELETE_TOOL_RE = /(?:^|[\s_./:-])(delete|delete_file|remove|rm|unlink)(?:$|[\s_./:-])/i;

const ARG_PATH_KEYS = [
  'file_path',
  'filePath',
  'path',
  'Path',
  'AbsolutePath',
  'target_file',
  'abs_path',
  'filename',
];
const ARG_DIR_KEYS = ['dir', 'directory', 'folder', 'path', 'Path', 'root', 'cwd', 'workspace'];
const ARG_PATTERN_KEYS = ['pattern', 'query', 'regex', 'glob', 'Pattern', 'Query', 'q'];
const ARG_SUMMARY_KEYS = ['description', 'toolSummary', 'summary', 'title', 'label'];
const PARTIAL_ARG_RE =
  /"([A-Za-z0-9_]+)"\s*:\s*(?:"((?:[^"\\]|\\.)*)"?|(-?\d+(?:\.\d+)?)|(true|false))/g;

function classifyActivityKind(act) {
  const tool = String((act && (act.tool || act.kind || act.label)) || '').toLowerCase();
  if (tool.includes('warn') || tool.includes('err') || (act && act.error)) return 'warn';
  if (READ_TOOL_RE.test(tool)) return 'read';
  if (EDIT_TOOL_RE.test(tool)) return 'edit';
  if (EXEC_TOOL_RE.test(tool)) return 'exec';
  return 'step';
}

function groupActivitiesForTimeline(activities) {
  const raw = Array.isArray(activities) ? activities : [];
  const entries = [];
  let readBuf = [];
  const flushReads = () => {
    if (readBuf.length >= 2) entries.push({ kind: 'burst', items: readBuf.slice() });
    else if (readBuf.length === 1) entries.push(readBuf[0]);
    readBuf = [];
  };
  for (const act of raw) {
    const label = formatActivityItem(act);
    if (!label) continue;
    const category = classifyActivityKind(act);
    const entry = { kind: 'item', category, label, raw: act };
    if (category === 'read') readBuf.push(entry);
    else {
      flushReads();
      entries.push(entry);
    }
  }
  flushReads();
  return entries;
}

function resolveTimelineItems(detail) {
  const tl = detail && detail.timeline;
  return tl && Array.isArray(tl.items) ? tl.items : [];
}

// Stable identity for a timeline row: tool calls keep their id, everything else its ordinal.
function timelineItemKey(item, idx) {
  const kind = (item && item.kind) || 'text';
  if (kind === 'tool' && item && item.id !== undefined && item.id !== null)
    return `tool:${item.id}`;
  return `${kind}:${idx}`;
}

// Changes only when the row's rendered content changes, so an unchanged row is never re-painted.
function timelineItemSig(item) {
  if (!item) return '';
  return [
    item.kind,
    item.status,
    item.tool,
    item.text,
    item.input_preview,
    item.output_preview,
    item.error ? 1 : 0,
  ]
    .map((part) => (part === undefined || part === null ? '' : String(part)))
    .join('\u0001');
}

function liveToolFamily(tool) {
  const name = String(tool || '');
  if (LIVE_SEARCH_TOOL_RE.test(name)) return 'search';
  if (LIVE_READ_TOOL_RE.test(name)) return 'read';
  if (LIVE_EDIT_TOOL_RE.test(name)) return 'edit';
  if (LIVE_EXEC_TOOL_RE.test(name)) return 'exec';
  return 'step';
}

function clipText(raw, max = 72) {
  const text = String(raw ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!text) return '';
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function stringArg(value) {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (Array.isArray(value)) return value.map(stringArg).filter(Boolean).join(' ');
  return '';
}

function unescapePartial(raw) {
  return String(raw).replace(/\\(u[0-9a-fA-F]{4}|.)/gu, (match, group) => {
    if (group.length === 5 && group[0] === 'u') {
      return String.fromCharCode(parseInt(group.slice(1), 16));
    }
    const map = { n: '\n', t: '\t', r: '\r', '"': '"', '\\': '\\', '/': '/' };
    return map[group] ?? group;
  });
}

// A truncated preview starts like JSON but never parses: salvage the leading scalar fields.
function partialToolArgs(raw) {
  const args = {};
  for (const match of raw.matchAll(PARTIAL_ARG_RE)) {
    if (Object.hasOwn(args, match[1])) continue;
    if (match[2] !== undefined) args[match[1]] = unescapePartial(match[2]);
    else if (match[3] !== undefined) args[match[1]] = Number(match[3]);
    else args[match[1]] = match[4] === 'true';
  }
  return args;
}

function parseToolArgs(preview) {
  const raw = String(preview || '').trim();
  if (!raw) return {};
  if (raw[0] === '{' || raw[0] === '[' || raw[0] === '"') {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) return { _items: parsed };
      if (parsed && typeof parsed === 'object') return parsed;
      if (typeof parsed === 'string') return { _text: parsed };
    } catch {
      /* truncated preview: fall through to the field salvager */
    }
    if (raw[0] === '{' || raw[0] === '[') return partialToolArgs(raw);
    return {};
  }
  return { _text: raw };
}

function pickArg(args, keys) {
  if (!args) return '';
  for (const key of keys) {
    if (!Object.hasOwn(args, key)) continue;
    const value = stringArg(args[key]).trim();
    if (value) return value;
  }
  return '';
}

function baseNameOf(rawPath) {
  const text = String(rawPath || '')
    .trim()
    .replace(/…+$/u, '');
  if (!text) return '';
  const parts = text.replace(/\\/g, '/').split('/').filter(Boolean);
  return clipText(parts.length > 0 ? parts[parts.length - 1] : text, 48);
}

function positiveInt(raw) {
  const value = Number(String(raw ?? '').trim());
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}
function lineRangeLabel(args) {
  const start = positiveInt(pickArg(args, ['startLine', 'start_line', 'StartLine', 'offset']));
  const end = positiveInt(pickArg(args, ['endLine', 'end_line', 'EndLine']));
  const limit = positiveInt(pickArg(args, ['limit', 'count']));
  if (start && end) return `L${start}–${end}`;
  if (start && limit) return `L${start}–${start + limit - 1}`;
  if (!start && limit) return limit > 1 ? `L1–${limit}` : 'L1';
  return start ? `L${start}` : '';
}

function nestedPattern(args) {
  const list = Array.isArray(args.queries)
    ? args.queries
    : Array.isArray(args._items)
      ? args._items
      : [];
  for (const entry of list) {
    if (entry && typeof entry === 'object') {
      const pattern = pickArg(entry, ARG_PATTERN_KEYS);
      if (pattern) return pattern;
    }
    const text = stringArg(entry).trim();
    if (text) return text;
  }
  return '';
}

function readChips(args) {
  const chips = [];
  const name = baseNameOf(pickArg(args, ARG_PATH_KEYS) || stringArg(args._text));
  if (name) chips.push(name);
  const range = lineRangeLabel(args);
  if (range) chips.push(range);
  return chips;
}
function searchChips(args) {
  const chips = [];
  const pattern = clipText(pickArg(args, ARG_PATTERN_KEYS) || nestedPattern(args), 56);
  if (pattern) chips.push(pattern);
  const name = baseNameOf(pickArg(args, ARG_DIR_KEYS));
  if (name && name !== pattern) chips.push(name);
  if (chips.length === 0) {
    const fallback = clipText(stringArg(args._text), 56);
    if (fallback) chips.push(fallback);
  }
  return chips;
}
function editChips(args) {
  const paths = [];
  const direct = pickArg(args, ARG_PATH_KEYS);
  if (direct) paths.push(direct);
  const edits = Array.isArray(args.edits)
    ? args.edits
    : Array.isArray(args._items)
      ? args._items
      : [];
  for (const entry of edits) {
    const path =
      entry && typeof entry === 'object' ? pickArg(entry, ARG_PATH_KEYS) : stringArg(entry);
    if (path) paths.push(path);
  }
  const names = [];
  for (const path of paths) {
    const name = baseNameOf(path);
    if (name && !names.includes(name)) names.push(name);
  }
  if (names.length > 2) return [names[0], `+${names.length - 1}`];
  if (names.length > 0) return names;
  const fallback = baseNameOf(stringArg(args._text));
  return fallback ? [fallback] : [];
}
function commandArg(args) {
  const direct = pickArg(args, ['command', 'CommandLine', 'commandLine']);
  if (direct) return direct;
  const commands = Array.isArray(args.commands) ? args.commands : [];
  for (const entry of commands) {
    const text =
      entry && typeof entry === 'object'
        ? stringArg(entry.command).trim() || stringArg(entry.name).trim()
        : stringArg(entry).trim();
    if (text) return text;
  }
  return '';
}

function compactCommand(raw) {
  let text = String(raw || '')
    .replace(/\s+/g, ' ')
    .trim();
  for (let i = 0; i < 2; i += 1) {
    const next = text
      .replace(/^(?:cd|pushd)\s+(?:"[^"]*"|'[^']*'|[^;&|]+?)\s*(?:&&|;)\s*/iu, '')
      .trim();
    if (next === text) break;
    text = next;
  }
  return clipText(text, 96);
}

function execChips(args) {
  const description = clipText(pickArg(args, ARG_SUMMARY_KEYS), 80);
  const text =
    description || compactCommand(commandArg(args)) || clipText(stringArg(args._text), 96);
  return text ? [text] : [];
}

function genericChips(args) {
  let text = clipText(
    pickArg(args, [...ARG_SUMMARY_KEYS, ...ARG_PATH_KEYS, 'query', 'command']) ||
      stringArg(args._text),
    72
  );
  if (!text) return [];
  if (text.startsWith('{')) {
    text = clipText(
      text
        .replace(/^\{|\}$/gu, '')
        .replace(/"[^"]+"\s*:\s*/gu, '')
        .replace(/[",]/gu, ' '),
      72
    );
  }
  return text ? [text] : [];
}

/** A quiet one-line summary: verb (tr.liveVerb*) plus short chips (file, pattern, command). */
function summarizeToolActivity(tool, preview, tr) {
  const name = String(tool || '').trim() || 'tool';
  const args = parseToolArgs(preview);
  switch (liveToolFamily(name)) {
    case 'read':
      return { verb: tr.liveVerbRead, chips: readChips(args) };
    case 'search':
      return { verb: tr.liveVerbSearch, chips: searchChips(args) };
    case 'edit': {
      const verb = LIVE_DELETE_TOOL_RE.test(name)
        ? tr.liveVerbDelete
        : LIVE_WRITE_TOOL_RE.test(name)
          ? tr.liveVerbCreate
          : tr.liveVerbEdit;
      return { verb, chips: editChips(args) };
    }
    case 'exec':
      return { verb: tr.liveVerbRun, chips: execChips(args) };
    default:
      return { verb: clipText(name, 28), chips: genericChips(args) };
  }
}

function isReadOnlyToolItem(item) {
  if (!item || item.kind !== 'tool' || item.status !== 'done') return false;
  const family = liveToolFamily(item.tool);
  return family === 'read' || family === 'search';
}

/** Folds runs of >=2 finished read/search tools into one quiet, expandable burst row. */
function buildLiveEntries(items) {
  const list = Array.isArray(items) ? items : [];
  const out = [];
  let buffer = [];
  const flush = () => {
    if (buffer.length >= 2) {
      out.push({
        key: `burst:${buffer[0].key}`,
        idx: buffer[0].idx,
        sig: buffer.map((entry) => entry.sig).join('\u0001'),
        item: { kind: 'burst', items: buffer.slice() },
      });
    } else if (buffer.length === 1) {
      out.push(buffer[0]);
    }
    buffer = [];
  };
  list.forEach((item, idx) => {
    const entry = { key: timelineItemKey(item, idx), idx, sig: timelineItemSig(item), item };
    if (isReadOnlyToolItem(item)) {
      buffer.push(entry);
      return;
    }
    flush();
    out.push(entry);
  });
  flush();
  return out;
}

function attachLiveToggle(box, key, liveState) {
  if (!key) return;
  box.dataset.liveKey = key;
  if (liveState && liveState.openKeys && liveState.openKeys.has(key)) box.open = true;
  if (liveState && typeof liveState.onToggle === 'function') {
    box.addEventListener('toggle', () => liveState.onToggle(key, box.open));
  }
}

function renderLiveToolRow(item, tr, key, liveState) {
  const summary = summarizeToolActivity(item.tool, item.input_preview, tr);
  const box = el('details', `braid-live-tool is-${item.status || 'running'}`);
  attachLiveToggle(box, key, liveState);
  const row = el('summary', 'braid-live-tool-row');
  const mark = item.status === 'error' ? '✗' : item.status === 'done' ? '✓' : '◌';
  row.appendChild(el('span', 'braid-live-tool-mark braid-mono', mark));
  row.appendChild(el('span', 'braid-live-tool-verb', summary.verb || ''));
  for (const chip of summary.chips) {
    row.appendChild(el('span', 'braid-live-chip braid-mono', chip));
  }
  row.title =
    item.status === 'error'
      ? tr.liveToolError
      : item.status === 'done'
        ? tr.liveToolDone
        : tr.liveToolRunning;
  box.appendChild(row);

  const input = String(item.input_preview || '').trim();
  const output = String(item.output_preview || '').trim();
  if (input || output) {
    const raw = el('div', 'braid-live-tool-raw');
    if (input) raw.appendChild(el('pre', 'braid-live-tool-pre braid-mono', input));
    if (output) raw.appendChild(el('pre', 'braid-live-tool-pre is-output braid-mono', output));
    box.appendChild(raw);
  }
  return box;
}

function renderLiveBurstRow(item, tr, key, liveState) {
  const box = el('details', 'braid-live-burst');
  attachLiveToggle(box, key, liveState);
  const summary = el('summary', 'braid-live-burst-summary');
  summary.appendChild(el('span', 'braid-live-tool-mark braid-mono', '✓'));
  summary.appendChild(el('span', 'braid-live-tool-verb', tr.insBurstLabel(item.items.length)));
  box.appendChild(summary);
  const list = el('div', 'braid-live-burst-list');
  for (const entry of item.items) {
    list.appendChild(renderLiveToolRow(entry.item, tr, entry.key, liveState));
  }
  box.appendChild(list);
  return box;
}

function renderLiveThinkingBlock(item, tr, key, openKeys, onToggle) {
  const box = el('details', 'braid-live-thinking');
  box.dataset.liveKey = key;
  if (openKeys && openKeys.has(key)) box.open = true;
  const summary = el('summary', 'braid-live-thinking-summary', tr.liveThinkingLabel);
  box.appendChild(summary);
  box.appendChild(el('div', 'braid-live-thinking-text', item.text || ''));
  if (onToggle) box.addEventListener('toggle', () => onToggle(key, box.open));
  return box;
}

/** One row of the live stream; also used to patch a mounted row in place. */
function renderLiveTimelineEntry(entry, tr, liveState) {
  const item = entry && entry.item ? entry.item : entry;
  if (!item) return el('div', 'braid-ins-muted', '');
  const openKeys = liveState && liveState.openKeys;
  const onToggle = liveState && liveState.onToggle;
  if (item.kind === 'burst') return renderLiveBurstRow(item, tr, entry.key, liveState);
  if (item.kind === 'thinking') {
    return renderLiveThinkingBlock(item, tr, `t${entry.idx}`, openKeys, onToggle);
  }
  if (item.kind === 'text') {
    const md = el('div', 'braid-ins-md braid-live-text');
    md.appendChild(
      renderFormattedMarkdown(item.text || '', {
        copyLabel: tr.copyText,
        copiedLabel: tr.copiedInline,
      })
    );
    return md;
  }
  if (item.kind === 'tool') return renderLiveToolRow(item, tr, entry.key, liveState);
  if (item.kind === 'error') return el('div', 'braid-live-error', item.text || '');
  return el('div', 'braid-ins-muted', item.text || '');
}

/** Copies a freshly rendered row over a mounted one so its identity (and selection) survives. */
function adoptLiveEntryContent(node, fresh) {
  if (!node || !fresh) return node;
  node.className = fresh.className;
  node.title = fresh.title;
  if (fresh.dataset && fresh.dataset.liveKey) node.dataset.liveKey = fresh.dataset.liveKey;
  if (fresh.open) node.open = true;
  else if ('open' in node) node.open = false;
  for (const child of Array.prototype.slice.call(node.children || [])) node.removeChild(child);
  for (const child of Array.prototype.slice.call(fresh.children || [])) node.appendChild(child);
  return node;
}

function renderLiveStream(timeline, tr, isRunning, liveState) {
  const box = el('div', 'braid-live-stream');
  box.appendChild(el('div', 'braid-live-stream-title', tr.liveStreamTitle));
  const items = resolveTimelineItems({ timeline });
  const body = el('div', 'braid-live-stream-body');
  if (items.length === 0) {
    // A job that has only streamed plain text so far still has something to show.
    const streamingText = (timeline && timeline.streaming_text) || '';
    body.appendChild(el('div', 'braid-ins-muted', streamingText || tr.liveStreamEmpty));
  } else {
    patchKeyedChildren(body, buildLiveEntries(items), {
      getKey: (entry) => entry.key,
      create: (entry) => renderLiveTimelineEntry(entry, tr, liveState),
    });
  }
  box.appendChild(body);
  if (isRunning) {
    const foot = el('div', 'braid-live-stream-foot');
    foot.appendChild(el('span', 'braid-live-pulse'));
    foot.appendChild(el('span', '', tr.liveStreamFooter));
    box.appendChild(foot);
  }
  return box;
}
