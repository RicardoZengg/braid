import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { braidHomeDir, realpathNative } from './config.mjs';
import { sh } from './envelope.mjs';
import { redactSensitiveText } from './guardrails.mjs';
import { liveJobStatus, loadTrajectoryJobs, repoRoot } from './job-store.mjs';
import { invokeNativeStateOp } from './native-core.mjs';
import { gitCommonDir, resolveFamilyTrajectories } from './repo-family.mjs';

const SAFE_WT_NAME_RE = /[^a-zA-Z0-9._-]+/gu;
const MAX_ENV_MIRROR_BYTES = 256 * 1024;
const ENV_MIRROR_NAMES = new Set(['.env', '.env.local', '.env.development', '.env.test']);
const DAY_MS = 24 * 60 * 60 * 1000;
const MERGE_TREE_PREFLIGHT_NOTE =
  'Commit-tree preflight only (git merge-tree --write-tree): moves no refs and leaves both ' +
  'working trees untouched, but writes temporary tree objects into the Git object database. ' +
  'Dirty working-tree state is reported separately.';
const DETACHED_HEAD_NOTE =
  'Main repository HEAD is detached; pass targetRef / --target <ref> to name the target branch. ' +
  'No merge was performed.';
const UNSUPPORTED_MERGE_TREE_NOTE =
  'git merge-tree --write-tree is unavailable (Git older than 2.38 or unsupported flag); ' +
  'no merge was attempted.';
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

// 只核验登记与分支，不走完整清单的脏文件、提交和合并探测。
export function matchesManagedWorktree(workspaceRoot, branch) {
  const { root, dir } = repoWorktreeBucket(workspaceRoot);
  const key = normalizePathKey(workspaceRoot);
  if (!branch || normalizePathKey(path.dirname(workspaceRoot)) !== normalizePathKey(dir))
    return false;
  const list = gitExec(['worktree', 'list', '--porcelain'], root);
  return (
    list.code === 0 &&
    parseWorktreeListPorcelain(list.out).some(
      (item) => normalizePathKey(item.path) === key && item.branch === branch
    )
  );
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

function parsePorcelainPath(line) {
  let rest = line.slice(3).trim();
  const arrow = rest.indexOf(' -> ');
  if (arrow >= 0) rest = rest.slice(arrow + 4).trim();
  return rest.replace(/^"(.*)"$/u, '$1');
}

function inspectDirtyState(wtPath) {
  if (!fs.existsSync(wtPath)) {
    return {
      dirty: false,
      count: 0,
      files: [],
      breakdown: { staged: [], unstaged: [], untracked: [] },
    };
  }
  const statusArgs =
    process.platform === 'win32'
      ? ['-c', 'core.longpaths=true', '--no-optional-locks', 'status', '--porcelain']
      : ['--no-optional-locks', 'status', '--porcelain'];
  const statusRes = spawnSync('git', statusArgs, {
    cwd: wtPath,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
    windowsHide: true,
  });
  const st = { code: statusRes.status ?? -1, out: statusRes.stdout || '' };
  if (st.code !== 0) {
    return {
      dirty: false,
      count: 0,
      files: [],
      breakdown: { staged: [], unstaged: [], untracked: [] },
    };
  }
  const lines = st.out
    .split(/\r?\n/u)
    .map((l) => l.trimEnd())
    .filter(Boolean);
  const files = [];
  const breakdown = { staged: [], unstaged: [], untracked: [] };
  const pushUnique = (list, file) => {
    if (file && !list.includes(file)) list.push(file);
  };
  for (const line of lines) {
    if (line.length < 4) continue;
    const file = parsePorcelainPath(line);
    if (!file) continue;
    pushUnique(files, file);
    if (line.startsWith('??')) {
      pushUnique(breakdown.untracked, file);
      continue;
    }
    if (line[0] !== ' ') pushUnique(breakdown.staged, file);
    if (line[1] !== ' ') pushUnique(breakdown.unstaged, file);
  }
  return { dirty: lines.length > 0, count: lines.length, files, breakdown };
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

export function createManagedWorktree(
  workspaceRoot,
  { name = null, mirrorEnv = false, baseCommit = null } = {}
) {
  const { root, dir: bucketDir } = repoWorktreeBucket(workspaceRoot);
  const rawBase = baseCommit === null || baseCommit === undefined ? '' : String(baseCommit).trim();
  if (rawBase && rawBase.startsWith('-')) {
    throw new Error(`Invalid --base-commit "${rawBase}": flag-like refs are not accepted.`);
  }
  let startSha;
  if (rawBase) {
    const resolved = gitExec(['rev-parse', '--verify', `${rawBase}^{commit}`], root);
    if (resolved.code !== 0 || !resolved.out.trim()) {
      throw new Error(
        `Invalid --base-commit "${rawBase}": commit not resolvable in this repository.`
      );
    }
    startSha = resolved.out.trim().split(/\s+/u)[0];
  } else {
    const head = gitExec(['rev-parse', '--verify', 'HEAD^{commit}'], root);
    if (head.code !== 0 || !head.out.trim()) {
      throw new Error('`--worktree` requires a Git repository with at least one commit (HEAD).');
    }
    startSha = head.out.trim();
  }
  const home = path.resolve(braidHomeDir());
  fs.mkdirSync(home, { recursive: true });
  const baseName = sanitizeWorktreeName(name);
  let finalName = baseName;
  let wtPath = path.join(bucketDir, finalName);
  let branch = `braid/${finalName}`;
  if (fs.existsSync(wtPath)) {
    finalName = `${baseName}-${randomBytes(2).toString('hex')}`;
    wtPath = path.join(bucketDir, finalName);
    branch = `braid/${finalName}`;
  }
  const created = invokeNativeStateOp('worktree_create', {
    home,
    root,
    name: finalName,
    base: startSha,
    mirrorEnv: Boolean(mirrorEnv),
  });
  if (created) return created;
  fs.mkdirSync(bucketDir, { recursive: true });
  const add = gitExec(['worktree', 'add', '-b', branch, wtPath, startSha], root);
  if (add.code !== 0) {
    throw new Error(`Failed to create git worktree "${finalName}": ${add.err || add.out}`.trim());
  }
  const mirrored = mirrorEnv ? mirrorEnvFiles(root, wtPath) : [];
  return {
    name: finalName,
    path: wtPath,
    branch,
    repo_root: root,
    base_commit: startSha,
    mirrored_env: mirrored,
  };
}

function gitVersionSupportsMergeTree(runGit, cwd) {
  const res = runGit(['--version'], cwd);
  if (res.code !== 0) return false;
  const match = /git version (\d+)\.(\d+)/u.exec(`${res.out || ''}\n${res.err || ''}`);
  if (!match) return false;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  return major > 2 || (major === 2 && minor >= 38);
}

function mainRepoHeadInfo(runGit, root) {
  const sym = runGit(['symbolic-ref', '--quiet', '--short', 'HEAD'], root);
  const branch = sym.code === 0 ? sym.out.trim() : '';
  if (!branch || branch === 'HEAD') return { detached: true, branch: null, head: null };
  const head = runGit(['rev-parse', '--verify', 'HEAD^{commit}'], root);
  if (head.code !== 0 || !head.out.trim()) return { detached: true, branch: null, head: null };
  return { detached: false, branch, head: head.out.trim() };
}

function parseMergeTreeConflicts(raw) {
  const conflicts = [];
  const add = (file) => {
    const clean = String(file || '').trim();
    if (clean && !conflicts.includes(clean)) conflicts.push(clean);
  };
  for (const line of String(raw || '').split(/\r?\n/u)) {
    const stage = /^[0-7]{6}\s+[0-9a-fA-F]+\s+[123]\t(.+)$/u.exec(line);
    if (stage) {
      add(stage[1]);
      continue;
    }
    const msg = /^CONFLICT \([^)]+\): .* in (.+)$/u.exec(line);
    if (msg) add(msg[1]);
  }
  return conflicts;
}

/**
 * Non-destructive merge preflight for a managed worktree. Reports the commit-tree merge result
 * (`git merge-tree --write-tree`, which writes temporary tree objects to the Git object database
 * but moves no refs and never touches a working tree) separately from `git status --porcelain`
 * working-tree dirtiness. Never runs `git merge`.
 */
export function preflightManagedWorktree(
  workspaceRoot,
  nameOrPath,
  { targetRef = null, git = null } = {}
) {
  // Keep capability probes and `merge-tree --write-tree` as plain git invocations so a git
  // shim/wrapper sees the exact documented argv; other locked commands keep `--no-optional-locks`.
  const runGit =
    typeof git === 'function'
      ? git
      : (args, cwd) =>
          args[0] === '--version' || args[0] === 'merge-tree'
            ? sh('git', args, { cwd })
            : gitExec(args, cwd);
  const target = String(nameOrPath || '').trim();
  const emptyDirty = {
    dirty: false,
    count: 0,
    files: [],
    breakdown: { staged: [], unstaged: [], untracked: [] },
  };
  if (!target) {
    return {
      ok: false,
      name: null,
      path: null,
      branch: null,
      worktree_head: null,
      target_ref: null,
      target_head: null,
      status: 'error',
      reason: 'missing_worktree_name',
      conflicts: [],
      dirty: false,
      dirty_count: 0,
      dirty_files: [],
      dirty_breakdown: emptyDirty.breakdown,
      note: '',
      error: 'Worktree name or path is required.',
    };
  }
  const { root, dir: bucketDir } = repoWorktreeBucket(workspaceRoot);
  const candidate = path.isAbsolute(target)
    ? path.resolve(target)
    : path.resolve(bucketDir, target);
  const wtName = path.basename(candidate);
  const base = {
    ok: false,
    name: wtName,
    path: candidate,
    branch: `braid/${wtName}`,
    worktree_head: null,
    target_ref: null,
    target_head: null,
    status: 'error',
    reason: null,
    conflicts: [],
    dirty: false,
    dirty_count: 0,
    dirty_files: [],
    dirty_breakdown: emptyDirty.breakdown,
    note: '',
  };
  const fail = (reason, error) => ({ ...base, reason, error });
  if (!isInsideBucket(bucketDir, candidate)) {
    return fail(
      'worktree_outside_managed_bucket',
      `Refusing to preflight path outside managed worktree directory: ${target}`
    );
  }
  const exists = fs.existsSync(candidate);
  if (!exists) return fail('worktree_missing', `Worktree "${wtName}" directory does not exist.`);
  let realCandidate;
  let realBucket;
  try {
    realCandidate = fs.realpathSync(candidate);
    realBucket = fs.realpathSync(bucketDir);
  } catch {
    return fail(
      'worktree_outside_managed_bucket',
      `Refusing to preflight unresolvable worktree path: ${target}`
    );
  }
  if (!isInsideBucket(realBucket, realCandidate)) {
    return fail(
      'worktree_outside_managed_bucket',
      `Refusing to preflight symlink escaping managed worktree directory: ${target}`
    );
  }
  const listRes = runGit(['worktree', 'list', '--porcelain'], root);
  const registered = listRes.code === 0 ? parseWorktreeListPorcelain(listRes.out) : [];
  const candidateKey = normalizePathKey(candidate);
  const realCandidateKey = normalizePathKey(realCandidate);
  const reg =
    registered.find((r) => {
      const key = normalizePathKey(r.path);
      return key === candidateKey || key === realCandidateKey;
    }) || null;
  if (!reg) {
    return fail('worktree_not_registered', `Path "${candidate}" is not a registered git worktree.`);
  }
  if (reg.branch) base.branch = reg.branch;
  if (reg.head) base.worktree_head = reg.head;
  const dirtyInfo = inspectDirtyState(realCandidate);
  base.dirty = dirtyInfo.dirty;
  base.dirty_count = dirtyInfo.count;
  base.dirty_files = dirtyInfo.files;
  base.dirty_breakdown = dirtyInfo.breakdown;
  if (!base.worktree_head) {
    const head = runGit(['rev-parse', '--verify', 'HEAD^{commit}'], candidate);
    if (head.code === 0 && head.out.trim()) base.worktree_head = head.out.trim();
  }
  if (!base.worktree_head) {
    return fail(
      'worktree_head_unresolvable',
      `Worktree "${wtName}" HEAD commit is not resolvable.`
    );
  }

  const explicitTarget =
    targetRef === null || targetRef === undefined ? '' : String(targetRef).trim();
  if (explicitTarget && explicitTarget.startsWith('-')) {
    return fail('invalid_target_ref', `Invalid --target "${explicitTarget}".`);
  }
  let targetHead;
  let targetLabel;
  if (explicitTarget) {
    const resolved = runGit(['rev-parse', '--verify', `${explicitTarget}^{commit}`], root);
    if (resolved.code !== 0 || !resolved.out.trim()) {
      return fail(
        'invalid_target_ref',
        `Target ref "${explicitTarget}" is not a resolvable commit in this repository.`
      );
    }
    targetHead = resolved.out.trim().split(/\s+/u)[0];
    targetLabel = explicitTarget;
  } else {
    const mainHead = mainRepoHeadInfo(runGit, root);
    if (mainHead.detached) {
      return {
        ...base,
        ok: true,
        status: 'unavailable',
        reason: 'detached_head_requires_target_ref',
        note: DETACHED_HEAD_NOTE,
      };
    }
    targetLabel = mainHead.branch;
    targetHead = mainHead.head;
  }
  const withTarget = { ...base, target_ref: targetLabel, target_head: targetHead };

  if (!gitVersionSupportsMergeTree(runGit, root)) {
    return {
      ...withTarget,
      ok: true,
      status: 'unavailable',
      reason: 'git_merge_tree_unsupported',
      note: UNSUPPORTED_MERGE_TREE_NOTE,
    };
  }
  // The host supplies the ref label and dirty-file breakdown, not a second merge-tree.
  if (typeof git !== 'function') {
    let result;
    try {
      result = invokeNativeStateOp('worktree_preflight', {
        home: path.resolve(braidHomeDir()),
        root,
        path: candidate,
        target: targetHead,
      });
    } catch (err) {
      return { ...withTarget, reason: 'merge_tree_failed', error: err.message };
    }
    if (result) {
      const unsupported = result.status === 'unavailable';
      return {
        ...withTarget,
        ok: true,
        status: result.status,
        branch: result.branch,
        worktree_head: result.worktree_head,
        target_head: result.target_head,
        dirty: result.dirty,
        conflicts: result.conflicts,
        reason: unsupported ? 'git_merge_tree_unsupported' : null,
        note: unsupported ? UNSUPPORTED_MERGE_TREE_NOTE : MERGE_TREE_PREFLIGHT_NOTE,
      };
    }
  }
  const merge = runGit(['merge-tree', '--write-tree', targetHead, base.worktree_head], root);
  const combined = `${merge.out || ''}\n${merge.err || ''}`;
  const unsupported =
    merge.code === 129 ||
    /unknown option|usage:\s*git merge-tree|unrecognized|not a git command/iu.test(combined);
  if (unsupported) {
    return {
      ...withTarget,
      ok: true,
      status: 'unavailable',
      reason: 'git_merge_tree_unsupported',
      note: UNSUPPORTED_MERGE_TREE_NOTE,
    };
  }
  if (merge.code === 0) {
    return {
      ...withTarget,
      ok: true,
      status: 'clean',
      reason: null,
      conflicts: [],
      note: MERGE_TREE_PREFLIGHT_NOTE,
    };
  }
  if (merge.code === 1) {
    return {
      ...withTarget,
      ok: true,
      status: 'conflict',
      reason: null,
      conflicts: parseMergeTreeConflicts(merge.out),
      note: MERGE_TREE_PREFLIGHT_NOTE,
    };
  }
  return {
    ...withTarget,
    ok: false,
    status: 'error',
    reason: 'merge_tree_failed',
    error: combined.trim() || `git merge-tree exited with code ${merge.code}.`,
  };
}

function findLatestWorktreeJob(root, wtPath, wtName) {
  let latest = null;
  for (const entry of resolveFamilyTrajectories(root)) {
    for (const job of loadTrajectoryJobs(entry.trajectory_dir)) {
      const pathMatch =
        typeof job.worktree_path === 'string' &&
        job.worktree_path &&
        normalizePathKey(job.worktree_path) === normalizePathKey(wtPath);
      if (!pathMatch && job.worktree_name !== wtName) continue;
      const at = String(job.finished_at || job.started_at || '');
      if (!latest || at > latest.at) latest = { job, at };
    }
  }
  return latest?.job || null;
}

function shortSha(sha) {
  return String(sha || '').slice(0, 10) || '-';
}

function clipSummaryText(raw, { maxLines = 30, maxChars = 1600 } = {}) {
  const lines = String(raw || '')
    .split(/\r?\n/u)
    .filter((line) => line.trim());
  let text = lines.slice(0, maxLines).join('\n');
  let truncated = lines.length > maxLines;
  if (text.length > maxChars) {
    text = `${text.slice(0, maxChars)}…`;
    truncated = true;
  }
  if (text) return { text: redactSensitiveText(text), truncated };
  return { text: '', truncated };
}

function formatWorktreeVerification(job) {
  if (!job) return 'No linked job.';
  const verification = job.verification;
  const command = String(verification?.command || job.verify_cmd || '').trim();
  let status;
  if (!verification) status = command ? 'NOT RUN' : 'NOT RUN (not configured)';
  else if (verification.ok) status = 'PASS';
  else if (verification.timed_out) status = 'FAIL (timeout)';
  else status = `FAIL (exit ${verification.exit_code ?? '?'})`;
  const cmdPart = command ? ` — \`${redactSensitiveText(command)}\`` : '';
  const jobPart =
    `Job \`${redactSensitiveText(job.id || 'unknown')}\` ` +
    `(${job.target || 'unknown'}, ${liveJobStatus(job)})`;
  return `${jobPart}: ${status}${cmdPart}`;
}

/**
 * Redacted Markdown delivery summary for a managed worktree: branch, commits, diff stat,
 * commit-tree preflight conflicts, separate working-tree dirtiness and the linked latest job's
 * `--verify` evidence. Read-only.
 */
export function buildWorktreeDeliverySummary(
  workspaceRoot,
  nameOrPath,
  { targetRef = null, job = null, preflight: precomputedPreflight = null } = {}
) {
  const preflight =
    precomputedPreflight || preflightManagedWorktree(workspaceRoot, nameOrPath, { targetRef });
  if (!preflight.ok || preflight.status === 'error') {
    return {
      ok: false,
      error: preflight.error || preflight.note || 'Worktree preflight failed.',
      preflight,
      summary: '',
      bytes: 0,
      truncated: false,
    };
  }
  const { root } = repoWorktreeBucket(workspaceRoot);
  const linkedJob = job || findLatestWorktreeJob(root, preflight.path, preflight.name);
  let compareRef = preflight.target_head || null;
  if (!compareRef && linkedJob) {
    const candidate = linkedJob.worktree_base_commit || linkedJob.base_head || null;
    if (candidate) {
      const resolved = gitExec(['rev-parse', '--verify', `${candidate}^{commit}`], root);
      if (resolved.code === 0 && resolved.out.trim()) compareRef = resolved.out.trim();
    }
  }
  const logRange = compareRef
    ? `${compareRef}..${preflight.worktree_head}`
    : preflight.worktree_head;
  const logRes = gitExec(['log', '--oneline', '-n', '20', logRange], root);
  const commits = clipSummaryText(logRes.code === 0 ? logRes.out : '', {
    maxLines: 10,
    maxChars: 1200,
  });
  let diffRes = { code: 0, out: '', err: '' };
  if (compareRef && compareRef !== preflight.worktree_head) {
    diffRes = gitExec(['diff', '--stat', `${compareRef}...${preflight.worktree_head}`], root);
  }
  const diffStat = clipSummaryText(diffRes.code === 0 ? diffRes.out : '', {
    maxLines: 24,
    maxChars: 1400,
  });
  const dirty = preflight.dirty_breakdown || { staged: [], unstaged: [], untracked: [] };
  const dirtyCounts =
    `(staged ${dirty.staged.length}, unstaged ${dirty.unstaged.length}, ` +
    `untracked ${dirty.untracked.length})`;
  const dirtyLine = preflight.dirty
    ? `dirty — ${preflight.dirty_count} uncommitted change(s) ${dirtyCounts}` +
      (preflight.dirty_files.length
        ? `: ${preflight.dirty_files
            .slice(0, 8)
            .map((f) => `\`${f}\``)
            .join(', ')}` +
          (preflight.dirty_files.length > 8 ? ` (+${preflight.dirty_files.length - 8} more)` : '')
        : '')
    : 'clean — no uncommitted changes detected';
  const conflictLine =
    preflight.status === 'conflict'
      ? `- Conflicts (${preflight.conflicts.length}): ` +
        (preflight.conflicts.length
          ? preflight.conflicts.map((f) => `\`${f}\``).join(', ')
          : '(paths unavailable)')
      : '';
  const lines = [
    '## Worktree Delivery Summary',
    '',
    `- Worktree: \`${preflight.name}\` · Branch: \`${preflight.branch}\``,
    `- Head: \`${shortSha(preflight.worktree_head)}\` (${preflight.worktree_head})`,
    preflight.target_ref
      ? `- Target: \`${preflight.target_ref}\` (${shortSha(preflight.target_head)})`
      : '- Target: unavailable (no target ref resolved)',
    `- Commit-tree preflight: ${preflight.status}` +
      (preflight.reason ? ` (${preflight.reason})` : ''),
    ...(conflictLine ? [conflictLine] : []),
    `- Working tree: ${dirtyLine}`,
    preflight.note ? `- Note: ${preflight.note}` : '',
    '',
    '### Commits',
    '',
    '```text',
    commits.text || '(none)',
    '```',
    '',
    '### Diff stat',
    '',
    '```text',
    diffStat.text || '(none)',
    '```',
    '',
    '### Verification evidence',
    '',
    formatWorktreeVerification(linkedJob),
  ].filter((line) => line !== '');
  const summary = redactSensitiveText(lines.join('\n'));
  return {
    ok: true,
    summary,
    bytes: Buffer.byteLength(summary, 'utf8'),
    truncated: commits.truncated || diffStat.truncated,
    preflight,
    job_id: linkedJob?.id || null,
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
  const mainHead =
    names.size > 0
      ? mainRepoHeadInfo((args, cwd) => gitExec(args, cwd), root)
      : { detached: true, head: null };

  const items = [];
  for (const wtName of [...names].sort()) {
    const wtPath = path.join(bucketDir, wtName);
    const exists = fs.existsSync(wtPath);
    const reg = regByKey.get(normalizePathKey(wtPath)) || null;
    const dirtyInfo = exists ? inspectDirtyState(wtPath) : { dirty: false, count: 0 };
    let wtHead = reg?.head || null;
    if (exists && !wtHead) {
      const head = gitExec(['rev-parse', '--verify', 'HEAD^{commit}'], wtPath);
      if (head.code === 0 && head.out.trim()) wtHead = head.out.trim();
    }
    let mergedIntoHead = null;
    if (exists && !mainHead.detached && mainHead.head && wtHead) {
      const ancestor = gitExec(['merge-base', '--is-ancestor', wtHead, mainHead.head], root);
      if (ancestor.code === 0) mergedIntoHead = true;
      else if (ancestor.code === 1) mergedIntoHead = false;
    }
    let idleDays = null;
    if (exists) {
      const logRes = gitExec(['log', '-1', '--format=%ct'], wtPath);
      let stampMs = Number(logRes.out) * 1000;
      if (logRes.code !== 0 || !Number.isFinite(stampMs) || stampMs <= 0) {
        try {
          stampMs = fs.statSync(wtPath).mtimeMs;
        } catch {
          stampMs = NaN;
        }
      }
      if (Number.isFinite(stampMs)) {
        idleDays = Math.max(0, Math.floor((Date.now() - stampMs) / DAY_MS));
      }
    }
    items.push({
      name: wtName,
      path: wtPath,
      branch: reg?.branch || `braid/${wtName}`,
      exists,
      registered: Boolean(reg),
      dirty: dirtyInfo.dirty,
      dirty_count: dirtyInfo.count,
      merged_into_head: mergedIntoHead,
      idle_days: idleDays,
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
  const branch = `braid/${wtName}`;
  try {
    const result = invokeNativeStateOp('worktree_plan_cleanup', {
      home: path.resolve(braidHomeDir()),
      root,
      path: candidate,
      force: Boolean(force),
      apply: true,
    });
    if (result) {
      if (!result.directory_removed)
        return { ok: false, error: `Failed to remove worktree "${wtName}".` };
      return {
        ok: true,
        name: wtName,
        path: candidate,
        branch,
        branch_deleted: result.branch_deleted,
      };
    }
  } catch (err) {
    return { ok: false, error: `Failed to remove worktree "${wtName}": ${err.message}` };
  }
  const rm = removeWorktreeDirectory(root, candidate, force);
  if (!rm.removed) {
    return { ok: false, error: `Failed to remove worktree "${wtName}": ${rm.lastErr}` };
  }
  const brRes = gitExec(['branch', force ? '-D' : '-d', branch], root);
  return {
    ok: true,
    name: wtName,
    path: candidate,
    branch,
    branch_deleted: brRes.code === 0,
  };
}
