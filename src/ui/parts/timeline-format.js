/* Timeline formatting: tool-family detection, arg salvage and the quiet one-line summaries. */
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
  if (range) chips.push(`(${range})`);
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

/** Thought / tool / note counts for the folded process header; server totals beat item counts. */
function resolveTimelineStats(timeline) {
  const items = timeline && Array.isArray(timeline.items) ? timeline.items : [];
  const count = (kind) => items.filter((item) => item && item.kind === kind).length;
  const total = (value, fallback) => (Number.isFinite(value) ? value : fallback);
  return {
    thoughts: total(timeline && timeline.total_thinking, count('thinking')),
    tools: total(timeline && timeline.total_tool_calls, count('tool')),
    notes: count('text'),
  };
}

/** "1 分 31 秒" / "1m 31s": the units live in i18n, the arithmetic stays here. */
function formatProcDuration(ms, tr) {
  const total = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
  return tr.liveProcSpan(Math.floor(total / 60), total % 60);
}
