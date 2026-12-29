import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// `--version` must not pull in the update-check graph, so read `package.json` directly.
function readPackageVersion() {
  try {
    const pkgPath = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'package.json');
    const version = JSON.parse(fs.readFileSync(pkgPath, 'utf8')).version;
    return typeof version === 'string' && version.trim() ? version.trim() : '0.0.0';
  } catch {
    return '0.0.0';
  }
}

export const PACKAGE_VERSION = readPackageVersion();

export const MAX_INLINE_BYTES = 512 * 1024;
export const MAX_BACKGROUND_TIMEOUT = '120m';
export const DEFAULT_FLOW_TIMEOUT = MAX_BACKGROUND_TIMEOUT;
export const MAX_RETAINED_JOBS = 50;
export const DEFAULT_MAX_RETAINED_DAYS = 5;
export const UNLIMITED_TIMEOUT = 'none';
export const DEFAULT_SEND_TIMEOUT = UNLIMITED_TIMEOUT;
export const DEFAULT_ASK_TIMEOUT = '2m';
export const DEFAULT_WAIT_TIMEOUT = '100s';
// A `none` worker is never killed by `--wait`: the wait window is a one-shot collection budget.
export const DEFAULT_SEND_WAIT_TIMEOUT = '20m';
// Shared by worker shutdown, flow settlement and signal-triggered cancellation.
export const DEFAULT_CANCEL_GRACE_MS = process.platform === 'win32' ? 10000 : 3000;

export const JOB_EXIT_CODES = {
  done: 0,
  running: 2,
  error: 3,
  crashed: 3,
  canceled: 4,
  attention: 5,
};

let inWorker = false;

export function setWorkerMode(active) {
  inWorker = Boolean(active);
}

export function die(msg, code = 1) {
  if (inWorker) throw new Error(msg);
  process.stderr.write(`braid error: ${msg}\n`);
  throw Object.assign(new Error(msg), { exitCode: code, alreadyPrinted: true });
}

const DURATION_UNITS_MS = {
  ms: 1,
  s: 1000,
  m: 60 * 1000,
  h: 3600 * 1000,
};

export function durationToMs(raw) {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  if (typeof raw !== 'string' || !raw.trim()) return NaN;
  const m = /^(\d+(?:\.\d+)?)\s*(ms|s|m|h)?$/i.exec(raw.trim());
  if (!m) return NaN;
  const unit = (m[2] || 's').toLowerCase();
  return Math.round(Number(m[1]) * DURATION_UNITS_MS[unit]);
}

export const MAX_BACKGROUND_MS = durationToMs(MAX_BACKGROUND_TIMEOUT);

export function isUnlimitedTimeout(raw) {
  return typeof raw === 'string' && raw.trim().toLowerCase() === UNLIMITED_TIMEOUT;
}

/** `'none'` means "no wall clock": the worker runs until its harness turn settles. */
export function resolveSendBudgetMs(rawTimeout) {
  if (isUnlimitedTimeout(rawTimeout)) return null;
  return durationToMs(rawTimeout);
}

/** A wait budget never kills the worker: `none` waits one fixed window instead of forever. */
export function resolveWaitBudgetMs(workerTimeout, graceMs = 30_000) {
  if (isUnlimitedTimeout(workerTimeout)) return durationToMs(DEFAULT_SEND_WAIT_TIMEOUT);
  return durationToMs(workerTimeout) + graceMs;
}

/**
 * `--wait` follow-through for `send/continue/restart/handoff`: an unlimited worker has no wall
 * clock, so its collection wait must not stop at the 20m collection window. An explicit
 * `--wait-timeout` (`none` means forever) always wins; a finite worker keeps its +grace budget.
 */
export function resolveCompositeWaitBudgetMs(
  workerTimeout,
  waitOverrideMs = null,
  graceMs = 30_000
) {
  if (waitOverrideMs !== null && waitOverrideMs !== undefined) return waitOverrideMs;
  if (isUnlimitedTimeout(workerTimeout)) return Infinity;
  return durationToMs(workerTimeout) + graceMs;
}

export function parseWaitTimeoutOverride(raw) {
  if (isUnlimitedTimeout(raw)) return Infinity;
  const ms = durationToMs(raw);
  if (!Number.isFinite(ms) || ms <= 0) {
    throw new Error(`invalid --wait-timeout "${raw}" (examples: none, 100s, 20m)`);
  }
  return ms;
}

/** Finite positive duration only (`ask`, outer `flow` budget, config patch): `none` is rejected. */
export function parseFiniteTimeout(
  rawTimeout,
  fallback,
  { maxMs = MAX_BACKGROUND_MS, label = 'timeout' } = {}
) {
  const timeout = rawTimeout === undefined || rawTimeout === null ? fallback : rawTimeout;
  if (isUnlimitedTimeout(timeout)) {
    throw new Error(`${label} "${timeout}" is not allowed here (expected a finite duration)`);
  }
  const ms = durationToMs(timeout);
  if (!Number.isFinite(ms) || ms <= 0) {
    throw new Error(`invalid ${label} "${timeout}" (examples: 100s, 2m, 120m)`);
  }
  if (ms > maxMs) {
    throw new Error(`${label} "${timeout}" exceeds maximum ${MAX_BACKGROUND_TIMEOUT} ceiling`);
  }
  return typeof timeout === 'number' ? `${timeout}ms` : String(timeout).trim();
}

const VALUE_FLAGS = new Set([
  '--to',
  '--from',
  '--id',
  '--job',
  '--model',
  '--effort',
  '--timeout',
  '--stall-timeout',
  '--wait-timeout',
  '--prompt',
  '--prompt-file',
  '--operation-id',
  '--execution-id',
  '--base-commit',
  '--target',
  '--host',
  '--config',
  '--port',
  '--verify',
  '--days',
  '--older-than',
  '--scenario',
  '--files',
  '--caller-host',
  '--caller-session',
  '--caller-title',
  '--session',
]);

const OPTIONAL_VALUE_FLAGS = new Set(['--worktree', '--trajectory']);

const BOOL_FLAGS = new Set([
  '--readonly',
  '--writable',
  '--mirror-env',
  '--foreground',
  '--restricted',
  '--unrestricted',
  '--full-access',
  '--raw',
  '--last',
  '--stdin',
  '--json',
  '--wait',
  '--markdown',
  '--force',
  '--init',
  '--global',
  '--workspace',
  '--empty-workspaces',
  '--no-codex-cli',
  '--no-open',
  '--dry-run',
  '--receipt',
  '--redact',
  '--all',
  '--check',
  '--ping',
  '--fix',
  '--offline',
  '--refresh',
  '--fast',
  '--fail-fast',
  '--execute',
  '--help',
  '-h',
  '--version',
  '-v',
]);

const BOOL_FLAG_ALIASES = {
  '-h': 'help',
  '--help': 'help',
  '-v': 'version',
  '--version': 'version',
  '--no-codex-cli': 'noCodexCli',
  '--no-open': 'noOpen',
  '--dry-run': 'dryRun',
  '--empty-workspaces': 'emptyWorkspaces',
  '--mirror-env': 'mirrorEnv',
  '--full-access': 'unrestricted',
  '--unrestricted': 'unrestricted',
  '--fail-fast': 'failFast',
};

const VALUE_FLAG_ALIASES = {
  '--prompt-file': 'promptFile',
  '--operation-id': 'operationId',
  '--execution-id': 'executionId',
  '--job': 'id',
  '--older-than': 'olderThan',
  '--stall-timeout': 'stallTimeout',
  '--wait-timeout': 'waitTimeout',
  '--caller-host': 'callerHost',
  '--caller-session': 'callerSession',
  '--caller-title': 'callerTitle',
  '--base-commit': 'baseCommit',
};

function assignBoolFlag(opts, token) {
  const key = BOOL_FLAG_ALIASES[token] || token.slice(2);
  opts[key] = true;
}

function assignValueFlag(opts, flag, val) {
  const key = VALUE_FLAG_ALIASES[flag] || flag.slice(2);
  if (key === 'files') {
    opts.files = [...(Array.isArray(opts.files) ? opts.files : []), val];
    return;
  }
  opts[key] = val;
}

function tryConsumeInlineValueFlag(opts, token) {
  if (!token.startsWith('--') || !token.includes('=')) return false;
  const eq = token.indexOf('=');
  const flag = token.slice(0, eq);
  if (!VALUE_FLAGS.has(flag) && !OPTIONAL_VALUE_FLAGS.has(flag)) return false;
  assignValueFlag(opts, flag, token.slice(eq + 1));
  return true;
}

export function parseCliArgs(argv) {
  const opts = { _: [] };
  const hasSubcmd = argv.length > 0 && !argv[0].startsWith('-');
  const subcmd = hasSubcmd ? argv[0] : null;
  let i = hasSubcmd ? 1 : 0;

  while (i < argv.length) {
    const token = argv[i];
    if (token === '--') {
      opts._.push(...argv.slice(i + 1));
      break;
    }
    if (BOOL_FLAGS.has(token)) {
      assignBoolFlag(opts, token);
      i += 1;
      continue;
    }
    if (OPTIONAL_VALUE_FLAGS.has(token)) {
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('-')) {
        assignValueFlag(opts, token, next);
        i += 2;
      } else {
        assignBoolFlag(opts, token);
        i += 1;
      }
      continue;
    }
    if (VALUE_FLAGS.has(token)) {
      const next = argv[i + 1];
      if (
        next === undefined ||
        next === '--' ||
        BOOL_FLAGS.has(next) ||
        VALUE_FLAGS.has(next) ||
        OPTIONAL_VALUE_FLAGS.has(next)
      ) {
        die(`${token} requires a value`);
      }
      assignValueFlag(opts, token, next);
      i += 2;
      continue;
    }
    if (tryConsumeInlineValueFlag(opts, token)) {
      i += 1;
      continue;
    }
    if (token.startsWith('-')) {
      die(`unknown flag "${token}" (pass task text via --prompt, --prompt-file, or --stdin)`);
    }
    opts._.push(token);
    i += 1;
  }
  // `--writable` is the explicit negation of `--readonly`: it must override an inherited
  // readonly parent, while an omitted flag keeps `opts.readonly === undefined` (inherit).
  if (opts.writable) {
    if (opts.readonly) die('cannot combine `--readonly` and `--writable`');
    opts.readonly = false;
  }
  return { subcmd, opts };
}

export function validatePermissionsFlags(opts) {
  if (opts.restricted && opts.unrestricted) {
    die('cannot combine `--restricted` and `--unrestricted`');
  }
}

function loadRawPromptText(opts) {
  if (opts.prompt !== undefined) return String(opts.prompt);
  if (opts.promptFile !== undefined) {
    try {
      return fs.readFileSync(opts.promptFile, 'utf8');
    } catch (err) {
      die(`cannot read --prompt-file "${opts.promptFile}": ${err.message}`);
    }
  }
  return fs.readFileSync(0, 'utf8');
}

export function readTaskPrompt(opts) {
  const sources = [
    opts.prompt !== undefined,
    opts.promptFile !== undefined,
    Boolean(opts.stdin),
  ].filter(Boolean).length;
  if (sources === 0) {
    die(
      'task prompt required: pass exactly one of ' +
        '`--prompt <text>`, `--prompt-file <path>`, or `--stdin`'
    );
  }
  if (sources > 1) {
    die('ambiguous prompt source: pass only ONE of `--prompt`, `--prompt-file`, or `--stdin`');
  }
  const text = loadRawPromptText(opts);
  if (!text.trim()) die('task prompt cannot be empty');
  if (Buffer.byteLength(text, 'utf8') > MAX_INLINE_BYTES) {
    die(
      `task prompt exceeds ${MAX_INLINE_BYTES} bytes ceiling; ` +
        'reference files in the workspace instead of inlining them.'
    );
  }
  return text;
}

export function parseValidSendTimeout(rawTimeout, fallback = DEFAULT_SEND_TIMEOUT) {
  const timeout = rawTimeout === undefined || rawTimeout === null ? fallback : rawTimeout;
  if (isUnlimitedTimeout(timeout)) return UNLIMITED_TIMEOUT;
  const ms = durationToMs(timeout);
  if (!Number.isFinite(ms) || ms <= 0) {
    throw new Error(`invalid timeout "${timeout}" (examples: none, 10m, 60m, 300s)`);
  }
  if (ms > MAX_BACKGROUND_MS) {
    throw new Error(`timeout "${timeout}" exceeds maximum ${MAX_BACKGROUND_TIMEOUT} ceiling`);
  }
  return typeof timeout === 'number' ? `${timeout}ms` : String(timeout).trim();
}

export function validateSendTimeout(rawTimeout, fallback = DEFAULT_SEND_TIMEOUT) {
  try {
    return parseValidSendTimeout(rawTimeout, fallback);
  } catch (err) {
    const cliMsg = err.message
      .replace(/^invalid timeout /u, 'invalid --timeout ')
      .replace(/^timeout /u, '--timeout ');
    die(cliMsg);
  }
}

/** `--stall-timeout`: `null` when unset, `'none'` for unlimited, else a validated duration. */
export function parseOptionalStallTimeout(raw) {
  if (raw === undefined || raw === null) return null;
  const value = String(raw).trim();
  if (!value) return null;
  if (isUnlimitedTimeout(value)) return UNLIMITED_TIMEOUT;
  return parseValidSendTimeout(value);
}

export function pickExplicitPermission(opts, fallback = null) {
  if (opts.restricted) return 'restricted';
  if (opts.unrestricted) return 'unrestricted';
  return fallback;
}

export function printHelp() {
  const lines = [
    `braid v${PACKAGE_VERSION} — Persona-free point-to-point cross-harness ` +
      'headless session primitive',
    '',
    'Usage:',
    '  braid send --to <agy|codex|claude|dsh|grok> [--readonly|--writable]',
    '    [--restricted|--unrestricted] [--worktree [name]] [--mirror-env] [--verify <cmd>]',
    '    [--wait] [--raw] [--model <id>] [--effort <low|medium|high|xhigh|max>]',
    '    [--timeout <dur>] [--wait-timeout <dur|none>] [--stall-timeout <dur|none>]',
    '    [--config <path>]',
    '    [--caller-host <host>] [--caller-session <id>] [--caller-title <title>]',
    '    (--prompt <t> | --prompt-file <p> | --stdin)',
    '  braid ask  --to <agy|codex|claude|dsh|grok> [--restricted|--unrestricted]',
    '    [--model <id>] [--effort <lvl>] [--timeout <dur>] [--config <path>]',
    '    (--prompt <t> | --prompt-file <p> | --stdin)',
    '  braid continue (--id <job-id> | --last [--to <target>]) [--wait]',
    '    [--wait-timeout <dur|none>] [--stall-timeout <dur|none>]',
    '    [--restricted|--unrestricted] [--timeout <dur>] [--model <id>] [--effort <lvl>]',
    '    [--caller-host <host>] [--caller-session <id>] [--caller-title <title>]',
    '    (--prompt <t> | --prompt-file <p> | --stdin)',
    '  braid steer <job-id> [--operation-id <id>] [--dry-run] [--json]',
    '    (--prompt <t> | --prompt-file <p> | --stdin)',
    '    Interrupts a running job if needed; resumes only after verified exit.',
    '  braid steer <job-id> --receipt --operation-id <id> [--json]',
    '    Optional selection: --trajectory <id> --execution-id <id>',
    '  braid wait [<job-id>...] [--timeout <dur>] [--stall-timeout <dur|none>] [--fail-fast]',
    '  braid observe [<job-id>]',
    '  braid result [<job-id>] [--markdown] [--redact]',
    '  braid cancel <job-id>',
    '  braid callback retry <job-id> <webhook|command> [--config <path>]',
    '  braid restart <job-id> [--wait] [--wait-timeout <dur|none>] [--stall-timeout <dur|none>]',
    '    [--timeout <dur>]',
    '  braid handoff <job-id> --to <agy|codex|claude|dsh|grok> [--prompt <note>]',
    '    [--readonly|--writable] [--model <id>] [--effort <lvl>] [--timeout <dur>]',
    '    [--wait] [--wait-timeout <dur|none>] [--json]',
    '  braid fork <job-id> [--to <agy|codex|claude|dsh|grok>] [--model <id>] [--effort <lvl>]',
    '    [--worktree <name|auto>] [--base-commit <sha|ref>] [--readonly|--writable]',
    '    [--prompt <t> | --prompt-file <p> | --stdin] [--timeout <dur>] [--wait] [--json]',
    '  braid status [<job-id>]',
    '  braid flow <name|path> [--wait] [--foreground] [--restricted|--unrestricted]',
    '    [--timeout <dur>] [--config <path>] [--json] (--prompt <t> | --prompt-file <p> | --stdin)',
    '    (`--restricted` propagates restricted target permissions across child harness turns)',
    '  braid flow list [--json] | status <flow-id> [--json] | trace [<id>] ' +
      '[--markdown|--json]',
    '  braid flow validate <name|path> [--config <path>] [--json]',
    '  braid flow init [<template>] [<name>] [--global] [--force] [--json]',
    '  braid flow approve <flow-id> [<stage-key>] [--wait] [--json]',
    '  braid flow resume <flow-id> [--wait] [--json]',
    '  braid flow cancel <flow-id> [--json]',
    '  braid flow rerun <flow-id> --from <stage> [--wait] [--json]',
    '  braid flow spawn <worker> [--timeout <dur>] [--json]',
    '    (--prompt <t> | --prompt-file <p> | --stdin)',
    '  braid worktree list [--json] | cleanup <name|path> [--force] [--json]',
    '  braid worktree preflight <name|path> [--target <ref>] [--json]',
    '  braid worktree summary <name|path> [--target <ref>] [--json]',
    '  braid route [--scenario <name>] [--readonly] [--worktree] [--effort <lvl>]',
    '    [--caller-host <host>] [--session <id>] [--files <a,b>] [--config <path>] [--json]',
    '    [--execute] [--prompt <t> | --prompt-file <p> | --stdin]',
    '    (read-only suggestion by default; --execute only dispatches an auto_safe decision)',
    '  braid route cooldown [--json]',
    '  braid route reset [--target <id>] [--model <m>] [--all] [--json]',
    '  braid models [--to <target>] [--refresh|--fast] [--json]',
    '  braid config set <group>.<target>.<key>=<value> [...] [--json]',
    '  braid config [--init [--global | --workspace | --trajectory] [--force]]',
    '    [--config <path>] [--json]',
    '  braid doctor [--check] [--ping] [--fix [--dry-run]] [--offline] [--json]',
    '  braid update [--check] [--json]',
    '  braid usage [--days <n>] [--all] [--json]',
    '  braid prune [--older-than <dur>] [--all --empty-workspaces | --trajectory <id>]',
    '    [--force] [--dry-run] [--json]',
    '  braid install [--host all|agy|codex|dsh|claude|grok] [--dry-run] [--force] [--json]',
    '  braid uninstall [--host all|agy|codex|dsh|claude|grok] [--dry-run] [--json]',
    '  braid ui [--port <n>] [--no-open] [--json]',
    '',
    'Exit codes for `wait` / `--wait` / `status <id>`:',
    '  0 = done | 2 = running | 3 = error/crashed | 4 = canceled | 5 = attention (resumable)',
    '',
  ];
  process.stdout.write(lines.join('\n'));
}
