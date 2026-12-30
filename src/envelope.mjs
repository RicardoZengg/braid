import { spawnSync } from 'node:child_process';

const MAX_DIRTY_STATUS_LINES = 100;
const MAX_DIRTY_STATUS_BYTES = 16 * 1024;
export const FOOTER_WARNING_HEADER = '[braid warning]';
export const FOOTER_DELTA_HEADER = '[braid workspace delta]';
const FOOTER_VERIFICATION_PREFIX = '[braid verification:';
const FOOTER_FLOW_PROFILE_PREFIX = '[braid flow profile:';
const RESPONSE_LANGUAGE_NOTES = {
  zh:
    '- Response language: Write progress updates and your final report in Simplified Chinese ' +
    '(keep code, file paths, commands, identifiers, and the opening `Status: ...` line verbatim).',
  en:
    '- Response language: Write progress updates and your final report in English ' +
    '(keep code, file paths, commands, identifiers, and the opening `Status: ...` line verbatim).',
};

/** `ui.responseLanguage` → 'zh' | 'en' | null (null = leave the envelope untouched). */
export function resolveEnvelopeResponseLanguage(config) {
  const ui = (config && config.ui) || {};
  const pref = String(ui.responseLanguage || 'auto').toLowerCase();
  if (pref === 'off') return null;
  if (pref === 'zh' || pref === 'en') return pref;
  // 'auto' (and unknown values) follow an explicitly chosen UI language only.
  const lang = String(ui.lang || '').toLowerCase();
  return lang === 'zh' || lang === 'en' ? lang : null;
}
const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
const buildFooterRe = (headers) =>
  new RegExp(
    `(?:^|\\r?\\n)\\r?\\n?---\\r?\\n(?:${headers.map(escapeRegex).join('|')})[\\s\\S]*$`,
    'u'
  );
const DELIVERABLE_FOOTER_RE = buildFooterRe([
  FOOTER_DELTA_HEADER,
  FOOTER_WARNING_HEADER,
  FOOTER_VERIFICATION_PREFIX,
  FOOTER_FLOW_PROFILE_PREFIX,
]);
const DELIVERABLE_MACHINE_FOOTER_RE = buildFooterRe([
  FOOTER_DELTA_HEADER,
  FOOTER_VERIFICATION_PREFIX,
  FOOTER_FLOW_PROFILE_PREFIX,
]);

export function stripDeliverableFooter(rawText, { keepWarning = false } = {}) {
  const re = keepWarning ? DELIVERABLE_MACHINE_FOOTER_RE : DELIVERABLE_FOOTER_RE;
  return String(rawText || '')
    .replace(re, '')
    .trim();
}

export function formatStandingInstructions(instructions) {
  const trimmed = String(instructions || '').trim();
  return trimmed ? `[Standing Instructions]\n${trimmed}` : '';
}

export function sh(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    windowsHide: true,
    ...opts,
  });
  return { code: r.status ?? -1, out: (r.stdout || '').trim(), err: (r.stderr || '').trim() };
}

// A literal arrow or newline in a path must not turn into a rename or another report line.
export function quoteGitPath(file) {
  return /[\s"\\\p{Cc}]|^'|'$/u.test(file) ? JSON.stringify(file) : file;
}

// Uses -uall so nested untracked files appear; revisit if huge untracked dirs stall status.
// `core.quotepath=false` keeps CJK paths literal so delta/porcelain consumers can match them.
export function gitPorcelain(cwd, statusMap) {
  if (statusMap === null) return null;
  if (statusMap) {
    return Array.from(statusMap, ([file, { status, from }]) => {
      const source = from ? `${quoteGitPath(from)} -> ` : '';
      return `${status} ${source}${quoteGitPath(file)}`;
    }).join('\n');
  }
  const r = spawnSync(
    'git',
    ['--no-optional-locks', '-c', 'core.quotepath=false', 'status', '--porcelain=v1', '-uall'],
    {
      cwd,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
      windowsHide: true,
    }
  );
  return (r.status ?? -1) === 0 ? (r.stdout || '').trimEnd() : null;
}

export function gitBranch(cwd) {
  const r = sh('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd });
  return r.code === 0 && r.out ? r.out : 'none';
}

export function parsePorcelainPaths(porcelain) {
  if (!porcelain) return new Map();
  const map = new Map();
  if (porcelain instanceof Map) {
    for (const [file, { status }] of porcelain) map.set(file, status);
    return map;
  }
  for (const line of porcelain.split('\n')) {
    if (!line.trim()) continue;
    const status = line.slice(0, 2);
    const rest = line.slice(3).trim();
    const arrow = rest.indexOf(' -> ');
    const file = arrow >= 0 ? rest.slice(arrow + 4) : rest;
    map.set(file, status);
  }
  return map;
}

export function formatDirtyContext(porcelain) {
  if (!porcelain) return '';
  const lines = porcelain.split('\n').filter(Boolean);
  if (!lines.length) return '';
  const shown = [];
  let totalBytes = 0;
  for (const line of lines) {
    if (shown.length >= MAX_DIRTY_STATUS_LINES) break;
    const lineBytes = Buffer.byteLength(line, 'utf8') + 1;
    if (totalBytes + lineBytes > MAX_DIRTY_STATUS_BYTES) break;
    shown.push(line);
    totalBytes += lineBytes;
  }
  const omitted = lines.length - shown.length;
  return (
    `Pre-existing dirty workspace paths (${lines.length} total` +
    (omitted > 0 ? `, ${omitted} omitted` : '') +
    `) — do not revert or touch unrelated edits:\n` +
    shown.map((l) => `  ${l}`).join('\n')
  );
}

/**
 * Compute working-tree changes between `before` and `after` porcelain outputs.
 */
export function computePorcelainDelta(before, after) {
  if (before === null || after === null) return [];
  const prev = parsePorcelainPaths(before);
  const next = parsePorcelainPaths(after);
  const render = before instanceof Map ? quoteGitPath : String;
  const changed = [];
  for (const [file, status] of next) {
    if (prev.get(file) !== status) changed.push(`${status.trim() || 'M'} ${render(file)}`);
  }
  for (const [file] of prev) {
    if (!next.has(file)) changed.push(`reverted/cleaned ${render(file)}`);
  }
  return changed;
}

export function buildPromptEnvelope({
  cwd,
  branch,
  readonly,
  preExistingPorcelain,
  isContinuation = false,
  raw = false,
  responseLanguage = null,
  windowsGitBash = null,
}) {
  if (raw) return { header: '', separator: '' };
  const language = responseLanguage === 'zh' || responseLanguage === 'en' ? responseLanguage : null;
  if (isContinuation) {
    const modeNote =
      (readonly
        ? '[braid follow-up | mode: readonly — do not create, edit, or delete files]'
        : '[braid follow-up | mode: writable — ' +
          'never run git commit/push/reset/checkout unless explicitly asked]') +
      '\n(Headless turn: never wait on stdin; to hand a decision back, emit one ' +
      '<braid-decision> block with its options and end your turn cleanly.)';
    const languageNote =
      language === 'zh'
        ? '\n\nreply in Simplified Chinese.'
        : language === 'en'
          ? '\n\nreply in English.'
          : '';
    return { header: modeNote + languageNote, separator: '\n\n' };
  }

  const lines = [
    '[braid delegation context]',
    `- Workspace: ${cwd} (git branch: ${branch}, date: ${new Date().toISOString().slice(0, 10)})`,
    readonly
      ? '- Access mode: READ-ONLY. Inspect and analyze freely; ' +
        'do NOT create, edit, or delete any files.'
      : '- Access mode: WRITABLE. You may edit workspace files needed for the task.',
    '- Safety guardrails (default-closed unless the task explicitly asks): ' +
      'never run `git commit`, `git push`, `git reset`, `git clean`, branch switches, ' +
      'package publishes, or destructive system commands.',
    '- Non-interactive: run headless and never wait on stdin; when you need the parent to ' +
      'decide, emit one `<braid-decision>{"kind":"plan|option","summary":"...",' +
      '"options":["A: ...","B: ..."]}</braid-decision>` block and end your turn cleanly.',
    '- Begin your final response with `Status: DONE`, `Status: DONE_WITH_CONCERNS`, ' +
      'or `Status: BLOCKED` followed by a concise, concrete report.',
  ];
  if (language) lines.push(RESPONSE_LANGUAGE_NOTES[language]);
  if (windowsGitBash) {
    lines.push(
      `- Shell (Windows): Default to Git Bash (\`${windowsGitBash}\`, POSIX syntax) for shell ` +
        'commands; do not use PowerShell unless Windows-only APIs are explicitly required.'
    );
  }
  const dirtyBlock = !readonly ? formatDirtyContext(preExistingPorcelain) : '';
  if (dirtyBlock) lines.push(`- ${dirtyBlock}`);
  return { header: lines.join('\n'), separator: '\n\n[Task]\n' };
}

/**
 * Minimal persona-free protocol envelope (~15 lines).
 * Bypassed completely when `raw` is true (e.g., upper frameworks like HOPF).
 */
export function wrapPrompt(opts) {
  const { header, separator } = buildPromptEnvelope(opts);
  return header ? `${header}${separator}${opts.prompt}` : opts.prompt;
}
