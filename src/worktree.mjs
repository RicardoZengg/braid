import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { braidHomeDir, realpathNative } from './config.mjs';
import { sh } from './envelope.mjs';
import { liveJobStatus, loadTrajectoryJobs, repoRoot } from './job-store.mjs';
import { gitCommonDir, resolveFamilyTrajectories } from './repo-family.mjs';

const SAFE_WT_NAME_RE = /[^a-zA-Z0-9._-]+/gu;
const MAX_ENV_MIRROR_BYTES = 256 * 1024;
const ENV_MIRROR_NAMES = new Set(['.env', '.env.local', '.env.development', '.env.test']);
const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

function gitExec(args, cwd) {
  const fullArgs =
    process.platform === 'win32'
      ? ['-c', 'core.longpaths=true', '--no-optional-locks', ...args]
      : ['--no-optional-locks', ...args];
  return sh('git', fullArgs, { cwd });
}

function repoWorktreeBucket(workspaceRoot) {
  const root = repoRoot(workspaceRoot);
  // Anchor every git command on the main repo: inside a linked worktree repoRoot() is the
  // worktree itself, so `git worktree remove` / `git branch -D` would run in a directory we
  // are about to delete (and fail with ENOENT after the first removal).
  let canonical = root;
  try {
    const commonDir = gitCommonDir(root);
    canonical = realpathNative(commonDir ? path.dirname(commonDir) : root);
  } catch {}
  const slug =
    (path.basename(canonical) || 'repo').replace(SAFE_WT_NAME_RE, '-').replace(/^-+|-+$/gu, '') ||
    'repo';
  const hash = createHash('sha256').update(canonical).digest('hex').slice(0, 10);
  return { root: canonical, dir: path.join(braidHomeDir(), 'worktrees', `${slug}-${hash}`) };
}

function sanitizeWorktreeName(rawName) {
  const cleaned = String(rawName || '')
    .trim()
    .replace(SAFE_WT_NAME_RE, '-')
    .replace(/^-+|-+$/gu, '')
    .slice(0, 48);
  return cleaned || `wt-${randomBytes(3).toString('hex')}`;
}

function mirrorEnvFiles(srcRoot, dstRoot) {
  const copied = [];
  let entries;
  try {
    entries = fs.readdirSync(srcRoot, { withFileTypes: true });
  } catch {
    return copied;
  }
  for (const ent of entries) {
    if (!ENV_MIRROR_NAMES.has(ent.name)) continue;
    const src = path.join(srcRoot, ent.name);
    const dst = path.join(dstRoot, ent.name);
    try {
      if (fs.existsSync(dst)) continue;
      const st = fs.lstatSync(src);
      if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_ENV_MIRROR_BYTES) continue;
      fs.copyFileSync(src, dst);
      copied.push(ent.name);
    } catch {}
  }
  return copied;
}

function parseWorktreeListPorcelain(raw) {
  const list = [];
  let cur = null;
  for (const line of String(raw || '').split(/\r?\n/u)) {
    if (line.startsWith('worktree ')) {
      if (cur) list.push(cur);
      cur = { path: line.slice('worktree '.length).trim(), branch: null, head: null };
    } else if (cur && line.startsWith('HEAD ')) {
      cur.head = line.slice('HEAD '.length).trim();
    } else if (cur && line.startsWith('branch ')) {
      const ref = line.slice('branch '.length).trim();
      cur.branch = ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : ref;
    }
  }
  if (cur) list.push(cur);
  return list;
}

function normalizePathKey(p) {
  try {
    const rp = realpathNative(p);
    return process.platform === 'win32' ? rp.toLowerCase() : rp;
  } catch {
    const abs = path.resolve(p);
    return process.platform === 'win32' ? abs.toLowerCase() : abs;
  }
}

function inspectDirtyState(wtPath) {
  if (!fs.existsSync(wtPath)) return { dirty: false, count: 0 };
  const st = gitExec(['status', '--porcelain'], wtPath);
  if (st.code !== 0) return { dirty: false, count: 0 };
  const lines = st.out
    .split(/\r?\n/u)
    .map((l) => l.trim())
    .filter(Boolean);
  return { dirty: lines.length > 0, count: lines.length };
}

// `force` may discard user edits, but it must never kill work in flight: resolve the same repo
// family the job store uses so sibling-worktree jobs are visible from any family member.
function activeWorktreeJobIds(root, candidate, wtName) {
  const candidateKey = normalizePathKey(candidate);
  const ids = new Set();
  for (const entry of resolveFamilyTrajectories(root)) {
    for (const job of loadTrajectoryJobs(entry.trajectory_dir)) {
      if (liveJobStatus(job) !== 'running') continue;
      const pathMatch =
        typeof job.worktree_path === 'string' &&
        job.worktree_path &&
        normalizePathKey(job.worktree_path) === candidateKey;
      if (pathMatch || job.worktree_name === wtName) ids.add(job.id);
    }
  }
  return [...ids];
}

export function createManagedWorktree(workspaceRoot, { name = null, mirrorEnv = false } = {}) {
  const { root, dir: bucketDir } = repoWorktreeBucket(workspaceRoot);
  const head = gitExec(['rev-parse', '--verify', 'HEAD'], root);
  if (head.code !== 0) {
    throw new Error('`--worktree` requires a Git repository with at least one commit (HEAD).');
  }
  fs.mkdirSync(bucketDir, { recursive: true });
  const baseName = sanitizeWorktreeName(name);
  let finalName = baseName;
  let wtPath = path.join(bucketDir, finalName);
  let branch = `braid/${finalName}`;
  if (fs.existsSync(wtPath)) {
    finalName = `${baseName}-${randomBytes(2).toString('hex')}`;
    wtPath = path.join(bucketDir, finalName);
    branch = `braid/${finalName}`;
  }
  const add = gitExec(['worktree', 'add', '-b', branch, wtPath, 'HEAD'], root);
  if (add.code !== 0) {
    throw new Error(`Failed to create git worktree "${finalName}": ${add.err || add.out}`.trim());
  }
  const mirrored = mirrorEnv ? mirrorEnvFiles(root, wtPath) : [];
  return {
    name: finalName,
    path: wtPath,
    branch,
    repo_root: root,
    mirrored_env: mirrored,
  };
}

export function listManagedWorktrees(workspaceRoot) {
  const { root, dir: bucketDir } = repoWorktreeBucket(workspaceRoot);
  // The common case is "no managed worktrees": avoid two git spawns on a hot read path when
  // neither the bucket nor git's worktree registry exists. Stale registries still take the
  // full path so missing worktrees remain visible for cleanup.
  if (!fs.existsSync(bucketDir)) {
    const commonDir = gitCommonDir(root);
    if (!commonDir || !fs.existsSync(path.join(commonDir, 'worktrees'))) {
      return { ok: true, repo_root: root, bucket_dir: bucketDir, worktrees: [] };
    }
  }
  const rawList = gitExec(['worktree', 'list', '--porcelain'], root);
  const registered = rawList.code === 0 ? parseWorktreeListPorcelain(rawList.out) : [];
  const regByKey = new Map(registered.map((r) => [normalizePathKey(r.path), r]));

  const names = new Set();
  if (fs.existsSync(bucketDir)) {
    for (const ent of fs.readdirSync(bucketDir, { withFileTypes: true })) {
      if (ent.isDirectory()) names.add(ent.name);
    }
  }
  const bucketKey = normalizePathKey(bucketDir);
  for (const r of registered) {
    const key = normalizePathKey(r.path);
    if (key.startsWith(`${bucketKey}${path.sep}`)) {
      names.add(path.basename(r.path));
    }
  }

  const items = [];
  for (const wtName of [...names].sort()) {
    const wtPath = path.join(bucketDir, wtName);
    const exists = fs.existsSync(wtPath);
    const reg = regByKey.get(normalizePathKey(wtPath)) || null;
    const dirtyInfo = exists ? inspectDirtyState(wtPath) : { dirty: false, count: 0 };
    items.push({
      name: wtName,
      path: wtPath,
      branch: reg?.branch || `braid/${wtName}`,
      exists,
      registered: Boolean(reg),
      dirty: dirtyInfo.dirty,
      dirty_count: dirtyInfo.count,
    });
  }
  return { ok: true, repo_root: root, bucket_dir: bucketDir, worktrees: items };
}

/**
 * Monorepo: `--worktree` must keep the caller's package subdirectory instead of the repo root.
 * A subdirectory that is not in HEAD yet cannot exist in the worktree, so fall back to its root.
 * A missing `sourceCwd` means the repo root itself (flow specs may omit their cwd).
 */
export function resolveWorktreeAnchoredCwd(sourceCwd, repoRootDir, worktreePath) {
  const canonical = (p) => {
    try {
      return realpathNative(p);
    } catch {
      return path.resolve(p);
    }
  };
  const rel = path.relative(canonical(repoRootDir), canonical(sourceCwd || repoRootDir));
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    return { cwd: worktreePath, rel_subdir: null, anchored: false, missing_in_head: false };
  }
  const anchored = path.join(worktreePath, rel);
  let isDir = false;
  try {
    isDir = fs.statSync(anchored).isDirectory();
  } catch {}
  return isDir
    ? { cwd: anchored, rel_subdir: rel, anchored: true, missing_in_head: false }
    : { cwd: worktreePath, rel_subdir: rel, anchored: false, missing_in_head: true };
}

function isInsideBucket(bucketDir, candidatePath) {
  const rel = path.relative(path.resolve(bucketDir), path.resolve(candidatePath));
  return Boolean(rel) && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function removeWorktreeDirectory(root, candidate, force) {
  let removed = false;
  let lastErr = '';
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const rmArgs = ['worktree', 'remove', ...(force ? ['--force'] : []), candidate];
    const res = gitExec(rmArgs, root);
    if (res.code === 0) {
      removed = true;
      break;
    }
    lastErr = (res.err || res.out || '').trim();
    pause(120);
  }
  if (!removed && fs.existsSync(candidate)) {
    try {
      fs.rmSync(candidate, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
      removed = !fs.existsSync(candidate);
    } catch (err) {
      lastErr = err?.message || lastErr;
    }
  }
  // Prune only after the directory is gone, otherwise `.git/worktrees/<name>` survives and the
  // following `git branch -d/-D` still refuses to delete the branch.
  gitExec(['worktree', 'prune'], root);
  return { removed: removed || !fs.existsSync(candidate), lastErr };
}

export function cleanupManagedWorktree(workspaceRoot, nameOrPath, { force = false } = {}) {
  const target = String(nameOrPath || '').trim();
  if (!target) return { ok: false, error: 'Worktree name or path is required.' };
  const { root, dir: bucketDir } = repoWorktreeBucket(workspaceRoot);
  const candidate = path.isAbsolute(target)
    ? path.resolve(target)
    : path.resolve(bucketDir, target);
  if (!isInsideBucket(bucketDir, candidate)) {
    return {
      ok: false,
      error: `Refusing to remove path outside managed worktree directory: ${target}`,
    };
  }
  const wtName = path.basename(candidate);
  const activeJobs = activeWorktreeJobIds(root, candidate, wtName);
  if (activeJobs.length > 0) {
    return {
      ok: false,
      active_jobs: activeJobs,
      error:
        `Cannot remove worktree "${wtName}": running job(s) still active ` +
        `(${activeJobs.join(', ')}).`,
    };
  }
  if (fs.existsSync(candidate) && !force) {
    const dirtyInfo = inspectDirtyState(candidate);
    if (dirtyInfo.dirty) {
      return {
        ok: false,
        dirty: true,
        dirty_count: dirtyInfo.count,
        error:
          `Worktree "${wtName}" has ${dirtyInfo.count} uncommitted change(s); ` +
          'commit/stash them or pass --force to remove.',
      };
    }
  }
  const rm = removeWorktreeDirectory(root, candidate, force);
  if (!rm.removed) {
    return { ok: false, error: `Failed to remove worktree "${wtName}": ${rm.lastErr}` };
  }
  const branch = `braid/${wtName}`;
  const brRes = gitExec(['branch', force ? '-D' : '-d', branch], root);
  return {
    ok: true,
    name: wtName,
    path: candidate,
    branch,
    branch_deleted: brRes.code === 0,
  };
}
