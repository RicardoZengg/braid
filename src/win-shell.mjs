import fs from 'node:fs';
import path from 'node:path';
import { spawnSync as cpSpawnSync } from 'node:child_process';

// A `SHELL` pointing at PowerShell/cmd would drag delegated agents back into non-POSIX syntax.
const CMD_SHELL_RE = /(?:^|[\\/])(?:pwsh|powershell|cmd)(?:\.exe)?$/iu;
const BASH_BASENAME_RE = /^(?:bash|sh)\.exe$/iu;
const WHERE_TIMEOUT_MS = 2000;

let cachePrimed = false;
let cachedBashPath = null;

/** Test hook: forget the cached probe so the next call re-detects. */
export function clearWindowsShellCache() {
  cachePrimed = false;
  cachedBashPath = null;
}

function firstExisting(candidates, existsSync) {
  for (const candidate of candidates) {
    const value = String(candidate || '').trim();
    if (!value) continue;
    try {
      if (existsSync(value)) return value;
    } catch {}
  }
  return null;
}

// git.exe lives in `<git>\cmd`, `<git>\bin` or `<git>\mingw64\bin`; bash sits one level up.
function bashCandidatesFromGitExe(gitExe) {
  const base = path.dirname(String(gitExe).trim());
  return [
    path.join(base, '..', 'bin', 'bash.exe'),
    path.join(base, '..', 'usr', 'bin', 'bash.exe'),
  ];
}

// Windows env keys are case-insensitive and a PATH entry may be quoted; never read `PATH` blindly.
function envPathKey(env) {
  return Object.keys(env).find((name) => name.toLowerCase() === 'path') || 'PATH';
}

function envPathEntries(env, delimiter = path.delimiter) {
  return String(env[envPathKey(env)] || '')
    .split(delimiter)
    .map((entry) => entry.trim().replace(/^"|"$/gu, ''))
    .filter(Boolean);
}

// The scan only serves Windows installs, so Windows `;` splitting applies on every host OS.
function resolveFromPathScan(env, existsSync) {
  for (const dir of envPathEntries(env, path.win32.delimiter)) {
    const gitExe = firstExisting([path.join(dir, 'git.exe')], existsSync);
    if (!gitExe) continue;
    const bash = firstExisting(bashCandidatesFromGitExe(gitExe), existsSync);
    if (bash) return bash;
  }
  return null;
}

// Only a PATH miss pays for spawning `where.exe`; its answer is the same shape as a PATH hit.
function resolveFromWhere(env, spawnSync, existsSync) {
  let res;
  try {
    res = spawnSync('where.exe', ['git'], {
      env,
      encoding: 'utf8',
      windowsHide: true,
      timeout: WHERE_TIMEOUT_MS,
    });
  } catch {
    return null;
  }
  if ((res?.status ?? -1) !== 0) return null;
  const gitExes = String(res.stdout || '')
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter(Boolean);
  return firstExisting(
    gitExes.flatMap((gitExe) => bashCandidatesFromGitExe(gitExe)),
    existsSync
  );
}

function commonGitBashPaths(env) {
  const programFiles = String(env.ProgramFiles || '').trim();
  const programFilesX86 = String(env['ProgramFiles(x86)'] || '').trim();
  const localAppData = String(env.LOCALAPPDATA || '').trim();
  return [
    programFiles && path.join(programFiles, 'Git', 'bin', 'bash.exe'),
    programFiles && path.join(programFiles, 'Git', 'usr', 'bin', 'bash.exe'),
    programFilesX86 && path.join(programFilesX86, 'Git', 'bin', 'bash.exe'),
    localAppData && path.join(localAppData, 'Programs', 'Git', 'bin', 'bash.exe'),
  ];
}

function detect({
  platform = process.platform,
  env = process.env,
  existsSync = fs.existsSync,
  spawnSync = cpSpawnSync,
} = {}) {
  if (platform !== 'win32') return null;
  if (
    String(env.BRAID_WINDOWS_SHELL || '')
      .trim()
      .toLowerCase() === 'default'
  )
    return null;
  const shell = String(env.SHELL || '').trim();
  const shellBash = BASH_BASENAME_RE.test(path.win32.basename(shell)) ? shell : null;
  const explicit = firstExisting(
    [env.BRAID_GIT_BASH, env.CLAUDE_CODE_GIT_BASH_PATH, shellBash],
    existsSync
  );
  if (explicit) return explicit;
  const fromPath = resolveFromPathScan(env, existsSync);
  if (fromPath) return fromPath;
  const fromWhere = resolveFromWhere(env, spawnSync, existsSync);
  if (fromWhere) return fromWhere;
  return firstExisting(commonGitBashPaths(env), existsSync);
}

/**
 * Absolute Git Bash path on Windows, `null` everywhere else (or when the user opted out).
 * Only the argument-less call is cached; an injected env/fs always re-detects.
 */
export function resolveWindowsGitBash(opts = {}) {
  if (Object.keys(opts).length > 0) return detect(opts);
  if (!cachePrimed) {
    cachedBashPath = detect({});
    cachePrimed = true;
  }
  return cachedBashPath;
}

// `<git>\bin\bash.exe` and `<git>\usr\bin\bash.exe` both reduce to the same Git root.
function gitBashDirs(bashPath) {
  const binDir = path.dirname(bashPath);
  const parent = path.dirname(binDir);
  const root = path.basename(parent).toLowerCase() === 'usr' ? path.dirname(parent) : parent;
  return [binDir, path.join(root, 'usr', 'bin')];
}

function existingDir(dirPath) {
  try {
    return fs.statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Child-process env for delegated work: POSIX `SHELL` plus Git's own dirs appended to PATH.
 * Returns `baseEnv` untouched when no Git Bash applies, so macOS/Linux delegation is unchanged.
 */
export function buildDelegationShellEnv(baseEnv = process.env, opts = {}) {
  // A caller-supplied env must be probed on its own: the cached probe belongs to `process.env`.
  const bashPath =
    opts.bashPath === undefined
      ? baseEnv === process.env
        ? resolveWindowsGitBash()
        : resolveWindowsGitBash({ env: baseEnv })
      : opts.bashPath;
  if (!bashPath) return baseEnv;
  const env = { ...baseEnv };
  const shell = String(env.SHELL || '').trim();
  if (!shell || CMD_SHELL_RE.test(shell)) env.SHELL = bashPath;
  if (!env.CLAUDE_CODE_GIT_BASH_PATH) env.CLAUDE_CODE_GIT_BASH_PATH = bashPath;
  if (!env.BRAID_GIT_BASH) env.BRAID_GIT_BASH = bashPath;
  // Keep whichever case Windows already exposes, never both: a duplicate key shadows PATH.
  const pathKey = envPathKey(env);
  const current = String(env[pathKey] || '').trim();
  const seen = new Set(envPathEntries(env).map((entry) => entry.toLowerCase()));
  const appended = [];
  for (const dir of gitBashDirs(bashPath)) {
    const key = dir.toLowerCase();
    if (seen.has(key)) continue;
    if (dir !== path.dirname(bashPath) && !existingDir(dir)) continue;
    seen.add(key);
    appended.push(dir);
  }
  if (appended.length > 0) {
    env[pathKey] = [current, ...appended].filter(Boolean).join(path.delimiter);
  }
  return env;
}

/** `spawnSync`/`spawn` `shell` option: the Git Bash path when detected, else Node's default. */
export function resolveShellOption(opts = {}) {
  return resolveWindowsGitBash(opts) || true;
}
