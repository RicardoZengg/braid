import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { BUILTIN_CONFIG, braidHomeDir } from './config.mjs';
import { invokeNativeCoreAction } from './native-core.mjs';

const SELF_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SELF_DIR, '..');
const DEFAULT_BRAID_BIN = path.join(REPO_ROOT, 'bin', 'braid.mjs');
export const DEFAULT_UPDATE_URL = 'https://api.github.com/repos/RicardoZengg/braid/releases/latest';
export const RELEASES_PAGE_URL = 'https://github.com/RicardoZengg/braid/releases';
export const DEFAULT_UPDATE_TTL_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_NOTIFY_COOLDOWN_MS = 12 * 60 * 60 * 1000;
const DEFAULT_FETCH_TIMEOUT_MS = 1500;

function readPackageVersion() {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
    return typeof pkg?.version === 'string' && pkg.version.trim() ? pkg.version.trim() : '1.8.3';
  } catch {
    return '1.8.3';
  }
}

export const PACKAGE_VERSION = readPackageVersion();

const KNOWN_LEGACY_DEFAULTS = {
  'mappings.codex.astra': ['gpt-6-astra', 'gpt-6.1-astra'],
  'mappings.codex.sol': ['gpt-6.1-sol'],
  'defaults.codex.model': ['gpt-6.1-sol'],
  'defaults.codex.askModel': ['gpt-6.1-sol'],
};

function parseSemver(raw) {
  const clean = String(raw || '')
    .trim()
    .replace(/^v/i, '');
  const m = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/.exec(clean);
  if (!m) return null;
  return {
    parts: [Number(m[1]), Number(m[2]), Number(m[3])],
    pre: m[4] || '',
  };
}

export function compareSemver(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) return 0;
  const decision = invokeNativeCoreAction('compare_version', { a: pa, b: pb });
  if (decision) return decision.order;
  for (let i = 0; i < 3; i += 1) {
    if (pa.parts[i] !== pb.parts[i]) return pa.parts[i] > pb.parts[i] ? 1 : -1;
  }
  if (pa.pre === pb.pre) return 0;
  if (!pa.pre) return 1;
  if (!pb.pre) return -1;
  return pa.pre > pb.pre ? 1 : -1;
}

export function updateCheckCachePath() {
  return path.join(braidHomeDir(), 'update-check.json');
}

export function isUpdateCheckDisabled(config = null) {
  return updatePolicy({ config }).skip === 'disabled';
}

function updatePolicy(
  {
    config,
    ignoreConfigDisable = false,
    offline = false,
    force = false,
    url,
    ttlMs,
    fetchImpl = globalThis.fetch,
  },
  cache
) {
  const checked = Date.parse(cache?.checkedAt || '');
  const endpoint = url || process.env.BRAID_UPDATE_URL || DEFAULT_UPDATE_URL;
  const facts = {
    env: String(process.env.BRAID_NO_UPDATE_CHECK || '').toLowerCase(),
    enabled: config?.updateCheck !== false,
    manual: ignoreConfigDisable === true,
    offline: Boolean(offline),
    force: Boolean(force),
    fetch: typeof fetchImpl === 'function',
    testEnv: Boolean(process.env.NODE_TEST_CONTEXT || process.env.CI),
    customUrl: endpoint !== DEFAULT_UPDATE_URL,
    age: Number.isFinite(checked) ? Date.now() - checked : null,
    ttl: resolveTtlMs(ttlMs),
    failed: Boolean(cache?.error),
  };
  const decision = invokeNativeCoreAction('update_policy', facts);
  if (decision) return { ...decision, endpoint };
  let skip = null;
  if (['1', 'true'].includes(facts.env) || (!facts.enabled && !facts.manual)) skip = 'disabled';
  else if (offline) skip = 'offline';
  else if (facts.testEnv && !facts.customUrl) skip = 'test-env';
  else if (!facts.fetch) skip = 'no-fetch';
  const ttl = facts.failed ? Math.min(facts.ttl, FAILURE_BACKOFF_MS) : facts.ttl;
  return { skip, cached: !force && facts.age !== null && facts.age < ttl, endpoint };
}

const FAILURE_BACKOFF_MS = 10 * 60 * 1000;

function resolveTtlMs(explicitTtlMs) {
  if (Number.isFinite(explicitTtlMs) && explicitTtlMs >= 0) return explicitTtlMs;
  const fromEnv = Number(process.env.BRAID_UPDATE_TTL_MS);
  return Number.isFinite(fromEnv) && fromEnv >= 0 ? fromEnv : DEFAULT_UPDATE_TTL_MS;
}

export function readUpdateCache(cachePath = updateCheckCachePath()) {
  try {
    if (!fs.existsSync(cachePath)) return null;
    const parsed = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function writeUpdateCache(payload, cachePath = updateCheckCachePath()) {
  try {
    fs.mkdirSync(path.dirname(cachePath), { recursive: true });
    fs.writeFileSync(cachePath, JSON.stringify(payload, null, 2) + '\n');
  } catch {}
}

function buildUpdateResult({
  ok,
  latestVersion = null,
  cached = false,
  skipped = false,
  reason = null,
  error = null,
  checkedAt = null,
}) {
  const updateAvailable = Boolean(
    latestVersion && compareSemver(latestVersion, PACKAGE_VERSION) > 0
  );
  return {
    ok,
    current_version: PACKAGE_VERSION,
    latest_version: latestVersion,
    update_available: updateAvailable,
    releases_url: RELEASES_PAGE_URL,
    cached,
    skipped,
    ...(reason ? { reason } : {}),
    ...(error ? { error } : {}),
    ...(checkedAt ? { checked_at: checkedAt } : {}),
  };
}

function normalizeRemoteVersion(raw) {
  const clean = String(raw || '')
    .trim()
    .replace(/^v/i, '');
  return parseSemver(clean) ? clean : '';
}

// GitHub Releases uses `tag_name` (and flags drafts); npm/`package.json` uses `version`.
function versionFromRemotePayload(data) {
  const tag = typeof data?.tag_name === 'string' ? data.tag_name.trim() : '';
  if (tag) return data.draft === true ? '' : normalizeRemoteVersion(tag);
  return normalizeRemoteVersion(data?.version);
}

async function fetchRemoteVersion(url, timeoutMs, fetchImpl) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchImpl(url, {
      signal: controller.signal,
      headers: {
        Accept: 'application/vnd.github+json, application/json',
        'User-Agent': `braid/${PACKAGE_VERSION}`,
      },
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const version = versionFromRemotePayload(await res.json());
    if (!version) throw new Error('missing valid version in remote release metadata');
    return version;
  } finally {
    clearTimeout(timer);
  }
}

function cachedCheckResult(cache) {
  return buildUpdateResult({
    ok: !cache.error,
    latestVersion: cache.latestVersion || null,
    cached: true,
    error: cache.error || null,
    checkedAt: cache.checkedAt,
  });
}

function skippedCheckResult(cache, reason) {
  return buildUpdateResult({
    ok: false,
    latestVersion: cache?.latestVersion || null,
    cached: Boolean(cache?.latestVersion),
    skipped: true,
    reason,
    checkedAt: cache?.checkedAt || null,
  });
}

async function performNetworkCheck({ cache, cachePath, url, timeoutMs, fetchImpl }) {
  const now = new Date().toISOString();
  let latestVersion;
  try {
    latestVersion = await fetchRemoteVersion(url, timeoutMs, fetchImpl);
  } catch (err) {
    const message = err?.name === 'AbortError' ? `timed out after ${timeoutMs}ms` : err.message;
    const prevLatest = cache?.latestVersion || null;
    writeUpdateCache(
      { ...(cache || {}), checkedAt: now, latestVersion: prevLatest, error: message },
      cachePath
    );
    return buildUpdateResult({
      ok: false,
      latestVersion: prevLatest,
      error: message,
      checkedAt: now,
    });
  }
  const result = buildUpdateResult({ ok: true, latestVersion, checkedAt: now });
  writeUpdateCache({ ...(cache || {}), checkedAt: now, latestVersion, error: null }, cachePath);
  return result;
}

export async function checkForUpdate(opts = {}) {
  const { fetchImpl = globalThis.fetch } = opts;
  const cachePath = opts.cachePath || updateCheckCachePath();
  const cache = readUpdateCache(cachePath);
  const { skip, cached, endpoint } = updatePolicy(opts, cache);
  // A user-triggered check ignores `config.updateCheck === false` but never the env hard-stop.
  if (skip === 'disabled') {
    return buildUpdateResult({ ok: false, skipped: true, reason: 'disabled' });
  }
  // An explicit `offline` request outranks a cached failure: the caller asked for no
  // network, not for the previous network error.
  if (skip) return skippedCheckResult(cache, skip);
  if (cached) return cachedCheckResult(cache);

  const timeoutMs =
    opts.timeoutMs || Number(process.env.BRAID_UPDATE_TIMEOUT_MS) || DEFAULT_FETCH_TIMEOUT_MS;
  return performNetworkCheck({ cache, cachePath, url: endpoint, timeoutMs, fetchImpl });
}

export function triggerBackgroundUpdateCheck({
  config = null,
  ttlMs,
  binPath = DEFAULT_BRAID_BIN,
  cachePath = updateCheckCachePath(),
} = {}) {
  const { skip, cached } = updatePolicy({ config, ttlMs }, readUpdateCache(cachePath));
  if (skip || cached) return false;
  try {
    const child = spawn(process.execPath, [binPath, '_update_check'], {
      cwd: os.tmpdir(),
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    child.unref();
    return true;
  } catch {
    return false;
  }
}

export function consumeCachedUpdateNotice({
  config = null,
  cooldownMs = DEFAULT_NOTIFY_COOLDOWN_MS,
  cachePath = updateCheckCachePath(),
} = {}) {
  if (isUpdateCheckDisabled(config)) return null;
  const cache = readUpdateCache(cachePath);
  if (!cache?.latestVersion) return null;
  if (compareSemver(cache.latestVersion, PACKAGE_VERSION) <= 0) return null;

  const sameVersion = cache.lastNotifiedVersion === cache.latestVersion;
  const notifiedTs = Date.parse(cache.lastNotifiedAt || '');
  if (sameVersion && Number.isFinite(notifiedTs) && Date.now() - notifiedTs < cooldownMs) {
    return null;
  }

  writeUpdateCache(
    {
      ...cache,
      lastNotifiedVersion: cache.latestVersion,
      lastNotifiedAt: new Date().toISOString(),
    },
    cachePath
  );
  return (
    `[braid] update available: ${PACKAGE_VERSION} -> ${cache.latestVersion}. ` +
    `Run \`braid doctor\` for upgrade steps.`
  );
}

function readBuiltinByDottedKey(dotted) {
  let cur = BUILTIN_CONFIG;
  for (const part of dotted.split('.')) {
    if (!cur || typeof cur !== 'object') return undefined;
    cur = cur[part];
  }
  return cur;
}

export function detectStaleConfigOverrides(overrides = {}) {
  const findings = [];
  for (const [key, legacyValues] of Object.entries(KNOWN_LEGACY_DEFAULTS)) {
    const info = overrides[key];
    if (!info) continue;
    const builtinValue = readBuiltinByDottedKey(key);
    if (builtinValue === undefined || info.value === builtinValue) continue;
    if (!legacyValues.includes(info.value)) continue;
    findings.push({
      key,
      current_value: info.value,
      builtin_value: builtinValue,
      scope: info.scope,
      source: info.source,
    });
  }
  return findings;
}

export function formatUpdateStatusLine(info) {
  if (!info) return 'skipped';
  if (info.skipped) {
    return info.latest_version && info.update_available
      ? `AVAILABLE ${info.current_version} -> ${info.latest_version} (cached)`
      : `skipped (${info.reason || 'disabled'})`;
  }
  if (!info.ok) {
    return info.update_available
      ? `AVAILABLE ${info.current_version} -> ${info.latest_version} ` +
          `(cached; error: ${info.error})`
      : `check failed (${info.error || 'offline'})`;
  }
  if (info.update_available) {
    return `AVAILABLE ${info.current_version} -> ${info.latest_version}`;
  }
  return `UP TO DATE (${info.current_version})`;
}

// ---- Install-mode detection & explicit update application -------------------------------

function normalizeMatchPath(rawPath) {
  const slashed = String(rawPath || '').replace(/\\/gu, '/');
  return process.platform === 'win32' ? slashed.toLowerCase() : slashed;
}

function updateHostArg(currentHost) {
  const host = String(currentHost || 'agy').toLowerCase();
  return host === 'cli' || host === '' ? 'agy' : host;
}

function withTargetVersion(command, targetVersion) {
  return command.replace('<version>', targetVersion || 'latest');
}

/**
 * Detects how this Braid install was delivered and whether it may rewrite itself in place.
 * Priority is fixed: a git checkout always wins, then host plugin caches, then global npm.
 */
export function detectInstallMode({
  currentHost = 'agy',
  repoRoot: rootPath = REPO_ROOT,
  homeDir = os.homedir(),
  env = process.env,
  existsSync = fs.existsSync,
  accessSync = fs.accessSync,
  targetVersion = null,
} = {}) {
  void homeDir; // documented injectable seam; unused by the current priority table
  const host = String(currentHost || env.BRAID_HOST || 'agy').toLowerCase();
  const root = normalizeMatchPath(rootPath);
  const git = existsSync(path.join(rootPath, '.git'));
  let writable = true;
  try {
    accessSync(path.dirname(rootPath), fs.constants.W_OK);
  } catch {
    writable = false;
  }
  const facts = { host, root, git, writable };
  const decision = invokeNativeCoreAction('update_mode', facts) ?? legacyInstallMode(facts);
  const manual = {
    'local-git': 'git pull && npm run sync:ui && node bin/braid.mjs install',
    'codex-remote-cache': 'Update Braid from Codex Plugins Manager (or reinstall from marketplace)',
    'dsh-remote-plugin': 'Update Braid from DSH Plugin Manager and restart DSH Desktop',
  };
  const command =
    manual[decision.install_mode] ||
    'npm install -g @ricardozengg/braid@<version> && braid install --host ' + updateHostArg(host);
  return { ...decision, upgrade_command: withTargetVersion(command, targetVersion) };
}

function legacyInstallMode({ host, root, git, writable }) {
  const mode = (install_mode, downgrade_reason) => ({
    install_mode,
    downgrade_reason,
    can_auto_update: !downgrade_reason,
  });
  if (git) return mode('local-git', 'git-checkout');
  if (host === 'codex')
    return root.includes('/.codex/plugins/cache/braid/')
      ? mode('codex-remote-cache', 'codex-remote-plugin')
      : mode('codex-local-marketplace', 'codex-local-plugin');
  if (host === 'dsh')
    return mode(
      root.includes('/.dsh/profiles/') && root.includes('/node_modules/')
        ? 'dsh-remote-plugin'
        : 'dsh-local-path',
      'dsh-inprocess-plugin'
    );
  return mode('global-npm', writable ? null : 'readonly-prefix');
}

/**
 * Zero-network read of the cached update snapshot plus install-mode metadata. Safe to call on
 * every `settings:get`: it only reads `update-check.json` and the local filesystem.
 */
export function readCachedUpdateSnapshot({
  config = null,
  cachePath = updateCheckCachePath(),
  currentHost = 'agy',
  repoRoot: rootPath = REPO_ROOT,
  ...installOpts
} = {}) {
  const cache = readUpdateCache(cachePath);
  const latest = cache?.latestVersion || null;
  return {
    current_version: PACKAGE_VERSION,
    latest_version: latest,
    update_available: Boolean(latest && compareSemver(latest, PACKAGE_VERSION) > 0),
    checked_at: cache?.checkedAt || null,
    error: cache?.error || null,
    update_check_enabled: config?.updateCheck !== false,
    disabled_by_env: isUpdateCheckDisabled(),
    releases_url: RELEASES_PAGE_URL,
    ...detectInstallMode({
      currentHost,
      repoRoot: rootPath,
      targetVersion: latest,
      ...installOpts,
    }),
  };
}

const STRICT_SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u;

function isPermissionError(err) {
  const code = err && err.code;
  if (code === 'EACCES' || code === 'EPERM' || code === 'EROFS') return true;
  return /EACCES|EPERM|EROFS|permission denied/iu.test(String((err && err.message) || err || ''));
}

function defaultRunCommand(cmd, args) {
  return new Promise((resolve) => {
    let child;
    try {
      // Node >= 20.12 rejects spawning .cmd/.bat directly with shell: false (EINVAL on Windows).
      const isWinBatch = process.platform === 'win32' && /\.(?:cmd|bat)$/iu.test(String(cmd || ''));
      const execCmd = isWinBatch ? process.env.ComSpec || 'cmd.exe' : cmd;
      const execArgs = isWinBatch ? ['/d', '/s', '/c', cmd, ...args] : args;
      child = spawn(execCmd, execArgs, { windowsHide: true, shell: false });
    } catch (error) {
      resolve({ ok: false, error });
      return;
    }
    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', (chunk) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr?.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
    });
    child.once('error', (error) => resolve({ ok: false, error }));
    child.once('close', (code) => resolve({ ok: code === 0, code, stdout, stderr }));
  });
}

async function resolveRunningJobs(listRunningJobs) {
  if (Array.isArray(listRunningJobs)) return listRunningJobs;
  if (typeof listRunningJobs === 'function') {
    const res = await listRunningJobs();
    return Array.isArray(res) ? res : [];
  }
  try {
    const [{ listAllTrajectories }, jobStore] = await Promise.all([
      import('./job-manage.mjs'),
      import('./job-store.mjs'),
    ]);
    const running = [];
    for (const traj of listAllTrajectories() || []) {
      const dir = traj && traj.trajectory_dir;
      if (!dir) continue;
      for (const job of jobStore.loadTrajectoryJobs(dir) || []) {
        const status =
          typeof jobStore.liveJobStatus === 'function'
            ? jobStore.liveJobStatus(job)
            : job && job.status;
        if (status === 'running' || status === 'queued') {
          running.push({ id: job.id, status, trajectory_dir: dir });
        }
      }
    }
    return running;
  } catch {
    return [];
  }
}

/**
 * Explicit, user-approved update only — never called from a background path. Runs the locked
 * `npm install -g @ricardozengg/braid@<version>` then `braid install --host <host>`.
 */
export async function applyBraidUpdate({
  targetVersion,
  currentHost = 'agy',
  repoRoot: rootPath = REPO_ROOT,
  listRunningJobs = null,
  runCommand = null,
  ...installOpts
} = {}) {
  const cleanVersion = String(targetVersion == null ? '' : targetVersion)
    .trim()
    .replace(/^v/iu, '');
  if (!STRICT_SEMVER.test(cleanVersion)) {
    return { ok: false, applied: false, error: 'Invalid target version.' };
  }
  const hostArg = updateHostArg(currentHost);
  const mode = detectInstallMode({
    currentHost,
    repoRoot: rootPath,
    targetVersion: cleanVersion,
    ...installOpts,
  });

  const runningJobs = await resolveRunningJobs(listRunningJobs);
  if (runningJobs.length) {
    return {
      ok: false,
      applied: false,
      downgraded: true,
      reason: 'running-jobs',
      running_jobs: runningJobs,
      upgrade_command: mode.upgrade_command,
      message: 'Cannot auto-update while delegated jobs are running or queued.',
    };
  }
  if (!mode.can_auto_update) {
    return {
      ok: false,
      applied: false,
      downgraded: true,
      reason: mode.downgrade_reason,
      install_mode: mode.install_mode,
      upgrade_command: mode.upgrade_command,
      message: `Automatic update is unavailable (${mode.install_mode}).`,
    };
  }

  const run = typeof runCommand === 'function' ? runCommand : defaultRunCommand;
  const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const steps = [];
  let install;
  try {
    install = await run(npmCmd, ['install', '-g', `@ricardozengg/braid@${cleanVersion}`]);
  } catch (error) {
    install = { ok: false, error };
  }
  steps.push({ step: 'npm-install', ok: Boolean(install && install.ok) });
  if (!install || !install.ok) {
    const errDetail = (install && (install.error || install.stderr)) || null;
    if (isPermissionError(errDetail)) {
      return {
        ok: false,
        applied: false,
        downgraded: true,
        reason: 'readonly-prefix',
        upgrade_command: mode.upgrade_command,
        error: errDetail,
        steps,
      };
    }
    const message =
      (install && install.error && install.error.message) ||
      (install && typeof install.stderr === 'string' && install.stderr.trim()) ||
      'npm install failed.';
    return { ok: false, applied: false, error: message, steps };
  }

  let reinstall;
  try {
    reinstall = await run(process.execPath, [DEFAULT_BRAID_BIN, 'install', '--host', hostArg]);
  } catch (error) {
    reinstall = { ok: false, error };
  }
  steps.push({ step: 'host-reinstall', ok: Boolean(reinstall && reinstall.ok) });
  if (!reinstall || !reinstall.ok) {
    if (isPermissionError(reinstall && reinstall.error)) {
      return {
        ok: false,
        applied: false,
        downgraded: true,
        reason: 'readonly-prefix',
        upgrade_command: mode.upgrade_command,
        error: reinstall.error,
        steps,
      };
    }
    const message =
      (reinstall && reinstall.error && reinstall.error.message) || 'Host reinstall failed.';
    return { ok: false, applied: false, error: message, steps };
  }

  return {
    ok: true,
    applied: true,
    previous_version: PACKAGE_VERSION,
    target_version: cleanVersion,
    host: hostArg,
    restart_required: true,
    releases_url: RELEASES_PAGE_URL,
    steps,
  };
}
