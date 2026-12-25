import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { braidHomeDir, realpathNative, workspaceTrajectoryDir } from './config.mjs';
import { sh } from './envelope.mjs';
import { readTextRetry, replaceFile, withStateLock } from './state-lock.mjs';

const WORKTREE_CACHE_TTL_MS = 120000;
const commonDirCache = new Map();
const worktreeListCache = new Map();
const registeredTrajectories = new Map();
const nestedRepoCache = new Map();
const familyWatchers = new Map();

function closeFamilyWatcher(dirPath) {
  const entry = familyWatchers.get(dirPath);
  if (!entry) return;
  familyWatchers.delete(dirPath);
  clearTimeout(entry.timer);
  try {
    entry.watcher.close();
  } catch {}
}

function closeAllFamilyWatchers() {
  for (const dirPath of [...familyWatchers.keys()]) closeFamilyWatcher(dirPath);
}

// An fs.watch handle left open on a deleted dir never fires again and hangs exit on Windows.
process.once('beforeExit', closeAllFamilyWatchers);

// A worktree add/remove or a repo-index rewrite must invalidate now, not after the 2-minute TTL.
// Invalidation is one-shot: the next cache miss re-arms the watcher if the dir still exists.
function watchFamilyDir(dirPath, caches, accept = () => true) {
  if (!dirPath || familyWatchers.has(dirPath)) return;
  try {
    const watcher = fs.watch(dirPath, { persistent: false }, (_event, filename) => {
      if (!fs.existsSync(dirPath) || accept(filename)) {
        for (const cache of caches) cache.clear();
        closeFamilyWatcher(dirPath);
      }
    });
    watcher.on('error', () => closeFamilyWatcher(dirPath));
    watcher.unref();
    // Idle watchers die with the cache entries they guard.
    const timer = setTimeout(() => closeFamilyWatcher(dirPath), WORKTREE_CACHE_TTL_MS);
    timer.unref();
    familyWatchers.set(dirPath, { watcher, timer });
  } catch {}
}

function ensureFamilyWatchers(commonDir) {
  watchFamilyDir(path.join(braidHomeDir(), 'repo-index'), [
    commonDirCache,
    registeredTrajectories,
    nestedRepoCache,
  ]);
  if (!commonDir) return;
  // The common dir itself only matters for the `worktrees` entry appearing or disappearing.
  watchFamilyDir(
    commonDir,
    [worktreeListCache, commonDirCache],
    (filename) => !filename || filename === 'worktrees'
  );
  watchFamilyDir(path.join(commonDir, 'worktrees'), [worktreeListCache, commonDirCache]);
}

function canonicalizeExistingPath(targetPath) {
  const normalized = path.normalize(path.resolve(targetPath));
  try {
    return realpathNative(normalized);
  } catch {
    return normalized;
  }
}

const GIT_ENV_OVERRIDES = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_CEILING_DIRECTORIES'];

function hasGitEnvOverride() {
  return GIT_ENV_OVERRIDES.some((name) => Boolean(process.env[name]));
}

function readTrimmedFile(filePath) {
  try {
    return fs.readFileSync(filePath, 'utf8').trim();
  } catch {
    return '';
  }
}

function resolveGitDirCommon(gitDir) {
  const relCommon = readTrimmedFile(path.join(gitDir, 'commondir'));
  const target = relCommon ? path.resolve(gitDir, relCommon) : gitDir;
  if (!fs.existsSync(path.join(target, 'HEAD'))) return undefined;
  return canonicalizeExistingPath(target);
}

function resolveDotGitCommon(dir, dotGit) {
  let stat;
  try {
    stat = fs.statSync(dotGit);
  } catch {
    return null;
  }
  if (stat.isDirectory()) return resolveGitDirCommon(dotGit);
  if (!stat.isFile()) return undefined;
  const raw = readTrimmedFile(dotGit);
  const match = /^gitdir:\s*(.+)$/mu.exec(raw);
  if (!match) return undefined;
  return resolveGitDirCommon(path.resolve(dir, match[1].trim()));
}

// Pure-fs fast path avoids ~80-140ms Windows `git.exe` spawns per trajectory on cold loads.
// Returns string (found), null (confirmed non-git), or undefined (ambiguous -> spawn `git`).
function resolveGitCommonDirFast(startDir) {
  if (hasGitEnvOverride()) return undefined;
  try {
    if (!fs.statSync(startDir).isDirectory()) return null;
  } catch {
    return null;
  }
  let cur = startDir;
  for (let depth = 0; depth < 64; depth += 1) {
    if (path.basename(cur) === '.git') return undefined;
    const found = resolveDotGitCommon(cur, path.join(cur, '.git'));
    if (found !== null) return found;
    if (
      fs.existsSync(path.join(cur, 'HEAD')) &&
      fs.existsSync(path.join(cur, 'objects')) &&
      fs.existsSync(path.join(cur, 'refs'))
    ) {
      return undefined;
    }
    const parent = path.dirname(cur);
    if (parent === cur) return null;
    cur = parent;
  }
  return undefined;
}

export function gitCommonDir(cwd = process.cwd(), { fresh = false } = {}) {
  const key = path.resolve(cwd);
  if (!fresh) {
    const cached = commonDirCache.get(key);
    if (cached && Date.now() - cached.at < WORKTREE_CACHE_TTL_MS) {
      return cached.value;
    }
  }
  let value = resolveGitCommonDirFast(key);
  if (value === undefined) {
    let r = sh('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd: key });
    if (r.code !== 0 || !r.out) {
      r = sh('git', ['rev-parse', '--git-common-dir'], { cwd: key });
    }
    const raw = r.code === 0 && r.out ? r.out.trim() : '';
    value = raw ? canonicalizeExistingPath(path.resolve(key, raw)) : null;
  }
  commonDirCache.set(key, { value, at: Date.now() });
  ensureFamilyWatchers(value);
  return value;
}

export function isInSameRepoFamily(currentCwd, currentRoot, targetRoot, { fresh = true } = {}) {
  if (!targetRoot) return true;
  const cwdCommon = gitCommonDir(currentCwd, { fresh });
  const targetCommon = gitCommonDir(targetRoot, { fresh });
  if (cwdCommon && targetCommon) return cwdCommon === targetCommon;
  if (cwdCommon || targetCommon) return false;
  return canonicalizeExistingPath(currentRoot) === canonicalizeExistingPath(targetRoot);
}

export function repoIndexFilePath(commonDir) {
  const hash = createHash('sha256').update(commonDir).digest('hex').slice(0, 16);
  return path.join(braidHomeDir(), 'repo-index', `${hash}.json`);
}

function readRepoIndex(filePath) {
  try {
    const parsed = JSON.parse(readTextRetry(filePath));
    if (parsed && Array.isArray(parsed.trajectories)) return parsed;
  } catch {}
  return { common_git_dir: null, trajectories: [] };
}

function writeRepoIndex(indexFile, commonDir, trajectories) {
  const tmpFile = `${indexFile}.tmp-${process.pid}`;
  try {
    fs.writeFileSync(
      tmpFile,
      JSON.stringify({ common_git_dir: commonDir, trajectories }, null, 2) + '\n'
    );
    replaceFile(tmpFile, indexFile);
  } finally {
    fs.rmSync(tmpFile, { force: true });
  }
}

export function registerRepoTrajectory(workspaceRoot) {
  if (!workspaceRoot) return null;
  const canonicalRoot = canonicalizeExistingPath(workspaceRoot);
  const trajDir = workspaceTrajectoryDir(canonicalRoot);
  const cachedIndex = registeredTrajectories.get(trajDir);
  if (cachedIndex && fs.existsSync(cachedIndex)) return cachedIndex;
  const commonDir = gitCommonDir(canonicalRoot);
  if (!commonDir) return null;
  const indexFile = repoIndexFilePath(commonDir);
  const matches = (item) =>
    item.trajectory_dir === trajDir && item.workspace_root === canonicalRoot;
  // 只读命中时避免锁目录事件反复重置 SSE 的刷新定时器。写入前在锁内再次确认。
  if (readRepoIndex(indexFile).trajectories.some(matches)) {
    registeredTrajectories.set(trajDir, indexFile);
    return indexFile;
  }
  fs.mkdirSync(path.dirname(indexFile), { recursive: true });
  withStateLock(`${indexFile}.lock`, () => {
    const { trajectories } = readRepoIndex(indexFile);
    if (trajectories.some(matches)) return;
    const next = trajectories.filter((item) => item.trajectory_dir !== trajDir);
    next.push({
      workspace_root: canonicalRoot,
      trajectory_dir: trajDir,
      updated_at: new Date().toISOString(),
    });
    writeRepoIndex(indexFile, commonDir, next);
  });
  registeredTrajectories.set(trajDir, indexFile);
  return indexFile;
}

function parseWorktreePorcelain(stdout) {
  const roots = [];
  for (const line of String(stdout || '').split(/\r?\n/u)) {
    if (line.startsWith('worktree ')) {
      const wtPath = line.slice('worktree '.length).trim();
      if (wtPath) roots.push(canonicalizeExistingPath(wtPath));
    }
  }
  return roots;
}

function listRepoWorktreeRootsFast(commonDir) {
  if (!commonDir || hasGitEnvOverride() || path.basename(commonDir) !== '.git') return null;
  const worktreesDir = path.join(commonDir, 'worktrees');
  try {
    const entries = fs.readdirSync(worktreesDir);
    if (entries.length > 0) return null;
  } catch (err) {
    if (err?.code !== 'ENOENT') return null;
  }
  const mainRoot = canonicalizeExistingPath(path.dirname(commonDir));
  return fs.existsSync(mainRoot) ? [mainRoot] : null;
}

export function listRepoWorktreeRoots(cwd, commonDir) {
  const cacheKey = commonDir || path.resolve(cwd);
  const cached = worktreeListCache.get(cacheKey);
  if (cached && Date.now() - cached.at < WORKTREE_CACHE_TTL_MS) {
    return cached.roots;
  }
  const fastRoots = listRepoWorktreeRootsFast(commonDir);
  const roots =
    fastRoots ||
    (() => {
      const r = sh('git', ['worktree', 'list', '--porcelain'], { cwd });
      return r.code === 0 ? parseWorktreePorcelain(r.out) : [];
    })();
  worktreeListCache.set(cacheKey, { roots, at: Date.now() });
  // The first linked worktree creates `<commonDir>/worktrees`; watch it from here on.
  ensureFamilyWatchers(commonDir);
  return roots;
}

export function clearRepoFamilyCaches() {
  commonDirCache.clear();
  worktreeListCache.clear();
  registeredTrajectories.clear();
  nestedRepoCache.clear();
  closeAllFamilyWatchers();
}

function sameNormalizedPath(a, b) {
  if (!a || !b) return false;
  const normA = canonicalizeExistingPath(a);
  const normB = canonicalizeExistingPath(b);
  return process.platform === 'win32'
    ? normA.toLowerCase() === normB.toLowerCase()
    : normA === normB;
}

export function lookupWorkspaceRootInRepoIndex(trajDir) {
  if (!trajDir) return null;
  const indexDir = path.join(braidHomeDir(), 'repo-index');
  let entries;
  try {
    entries = fs.readdirSync(indexDir, { withFileTypes: true });
  } catch {
    return null;
  }
  for (const ent of entries) {
    if (!ent.isFile() || !ent.name.endsWith('.json')) continue;
    const parsed = readRepoIndex(path.join(indexDir, ent.name));
    for (const item of parsed.trajectories) {
      if (item?.workspace_root && sameNormalizedPath(item.trajectory_dir, trajDir)) {
        return item.workspace_root;
      }
    }
  }
  return null;
}

export function removeTrajectoryFromRepoIndex(trajDir) {
  if (!trajDir) return 0;
  const indexDir = path.join(braidHomeDir(), 'repo-index');
  let entries;
  try {
    entries = fs.readdirSync(indexDir, { withFileTypes: true });
  } catch {
    return 0;
  }
  let removed = 0;
  for (const ent of entries) {
    if (!ent.isFile() || !ent.name.endsWith('.json')) continue;
    const indexFile = path.join(indexDir, ent.name);
    try {
      withStateLock(`${indexFile}.lock`, () => {
        const parsed = readRepoIndex(indexFile);
        const next = parsed.trajectories.filter(
          (item) => !item || !sameNormalizedPath(item.trajectory_dir, trajDir)
        );
        if (next.length === parsed.trajectories.length) return;
        if (next.length) writeRepoIndex(indexFile, parsed.common_git_dir, next);
        else fs.unlinkSync(indexFile);
        removed += parsed.trajectories.length - next.length;
      });
    } catch {}
  }
  clearRepoFamilyCaches();
  return removed;
}

function readTrajectoryWorkspaceRoot(trajDir) {
  let parsed = null;
  try {
    parsed = JSON.parse(readTextRetry(path.join(trajDir, 'state.json')));
  } catch {}
  const raw = typeof parsed?.workspace_root === 'string' ? parsed.workspace_root.trim() : '';
  return raw || lookupWorkspaceRootInRepoIndex(trajDir);
}

// A shell workspace can hold independent nested Git repos with trajectories of their own. They
// register into the same directory, so one cached scan lists every existing trajectory root; the
// watcher invalidates it the moment a repo registers instead of waiting for the TTL.
function listNestedRepoTrajectories() {
  const cached = nestedRepoCache.get('scan');
  if (cached && Date.now() - cached.at < WORKTREE_CACHE_TTL_MS) return cached.entries;
  const dir = path.join(braidHomeDir(), 'trajectories');
  let listed = [];
  try {
    listed = fs.readdirSync(dir, { withFileTypes: true });
  } catch {}
  const entries = [];
  for (const ent of listed) {
    if (!ent.isDirectory()) continue;
    const trajDir = path.join(dir, ent.name);
    const root = readTrajectoryWorkspaceRoot(trajDir);
    if (!root) continue;
    const canonical = canonicalizeExistingPath(root);
    try {
      if (!fs.statSync(canonical).isDirectory()) continue;
    } catch {
      continue;
    }
    entries.push({ trajectory_dir: trajDir, workspace_root: canonical });
  }
  nestedRepoCache.set('scan', { entries, at: Date.now() });
  watchFamilyDir(dir, [nestedRepoCache]);
  return entries;
}

function listRepoIndexEntries() {
  const cached = nestedRepoCache.get('repo-index');
  if (cached && Date.now() - cached.at < WORKTREE_CACHE_TTL_MS) return cached.entries;
  const dir = path.join(braidHomeDir(), 'repo-index');
  let listed = [];
  try {
    listed = fs.readdirSync(dir, { withFileTypes: true });
  } catch {}
  const entries = [];
  for (const ent of listed) {
    if (!ent.isFile() || !ent.name.endsWith('.json')) continue;
    const parsed = readRepoIndex(path.join(dir, ent.name));
    if (!parsed.common_git_dir) continue;
    const commonGitDir = canonicalizeExistingPath(parsed.common_git_dir);
    const repoRoot =
      path.basename(commonGitDir) === '.git' ? path.dirname(commonGitDir) : commonGitDir;
    entries.push({
      common_git_dir: commonGitDir,
      repo_root: canonicalizeExistingPath(repoRoot),
      trajectories: parsed.trajectories,
    });
  }
  nestedRepoCache.set('repo-index', { entries, at: Date.now() });
  watchFamilyDir(dir, [commonDirCache, registeredTrajectories, nestedRepoCache]);
  return entries;
}

function normalizePathKey(p) {
  const norm = canonicalizeExistingPath(p);
  return process.platform === 'win32' ? norm.toLowerCase() : norm;
}

function isStrictDescendantDir(parentRoot, childRoot) {
  if (!childRoot) return false;
  const parent = process.platform === 'win32' ? parentRoot.toLowerCase() : parentRoot;
  const child = process.platform === 'win32' ? childRoot.toLowerCase() : childRoot;
  const rel = path.relative(parent, child);
  if (!rel || path.isAbsolute(rel)) return false;
  return rel.split(path.sep)[0] !== '..';
}

export function resolveFamilyTrajectories(workspaceRoot) {
  const primaryRoot = canonicalizeExistingPath(workspaceRoot);
  const primaryTrajDir = workspaceTrajectoryDir(primaryRoot);
  const primaryEntry = {
    workspace_root: primaryRoot,
    trajectory_dir: primaryTrajDir,
    is_primary: true,
    worktree_name: null,
  };

  const byTrajDir = new Map([[primaryTrajDir, primaryEntry]]);
  const addSibling = (wtRoot, trajDir, nestedRepoName = null) => {
    if (!trajDir || byTrajDir.has(trajDir)) return;
    byTrajDir.set(trajDir, {
      workspace_root: wtRoot,
      trajectory_dir: trajDir,
      is_primary: false,
      worktree_name: path.basename(wtRoot) || wtRoot,
      ...(nestedRepoName ? { nested_repo_name: nestedRepoName } : {}),
    });
  };
  const addNested = (childRoot, trajDir) => {
    if (!trajDir || byTrajDir.has(trajDir)) return;
    if (!isStrictDescendantDir(primaryRoot, childRoot)) return;
    // Never a worktree_name: a nested repo is no managed worktree, so no `wt:` badge or cleanup.
    byTrajDir.set(trajDir, {
      workspace_root: childRoot,
      trajectory_dir: trajDir,
      is_primary: false,
      worktree_name: null,
      nested_repo_name: path.relative(primaryRoot, childRoot).split(path.sep).join('/'),
    });
  };

  const commonDir = gitCommonDir(primaryRoot);
  const seenCommonDirs = new Set();
  if (commonDir) {
    seenCommonDirs.add(normalizePathKey(commonDir));
    for (const wtRoot of listRepoWorktreeRoots(primaryRoot, commonDir)) {
      addSibling(wtRoot, workspaceTrajectoryDir(wtRoot));
    }
    const indexed = readRepoIndex(repoIndexFilePath(commonDir));
    for (const item of indexed.trajectories) {
      if (item && item.trajectory_dir && item.workspace_root) {
        addSibling(item.workspace_root, item.trajectory_dir);
      }
    }
  }

  const addNestedRepoWorktrees = (nestedRoot, nestedCommonDir, indexedTrajectories) => {
    const commonKey = normalizePathKey(nestedCommonDir);
    if (seenCommonDirs.has(commonKey)) return;
    seenCommonDirs.add(commonKey);
    const nestedName = path.relative(primaryRoot, nestedRoot).split(path.sep).join('/');
    const includeMember = (memberRoot, trajDir) => {
      if (!memberRoot || !trajDir) return;
      if (isStrictDescendantDir(primaryRoot, memberRoot)) addNested(memberRoot, trajDir);
      else addSibling(memberRoot, trajDir, nestedName);
    };
    if (fs.existsSync(nestedRoot)) {
      for (const wtRoot of listRepoWorktreeRoots(nestedRoot, nestedCommonDir)) {
        includeMember(wtRoot, workspaceTrajectoryDir(wtRoot));
      }
    }
    for (const item of indexedTrajectories || []) {
      if (item && item.trajectory_dir && item.workspace_root) {
        includeMember(item.workspace_root, item.trajectory_dir);
      }
    }
  };

  for (const item of listNestedRepoTrajectories()) {
    if (!isStrictDescendantDir(primaryRoot, item.workspace_root)) continue;
    addNested(item.workspace_root, item.trajectory_dir);
    const childCommon = gitCommonDir(item.workspace_root);
    if (childCommon) {
      addNestedRepoWorktrees(
        item.workspace_root,
        childCommon,
        readRepoIndex(repoIndexFilePath(childCommon)).trajectories
      );
    }
  }

  // Also include nested repos whose only trajectories live in out-of-tree linked worktrees.
  for (const idx of listRepoIndexEntries()) {
    if (!isStrictDescendantDir(primaryRoot, idx.repo_root)) continue;
    addNestedRepoWorktrees(idx.repo_root, idx.common_git_dir, idx.trajectories);
  }

  return [...byTrajDir.values()];
}
