import fs from 'node:fs';
import path from 'node:path';
import { gitBranch, sh } from './envelope.mjs';
import { gitHeadSha, readGitDiff } from './flow/git-delta.mjs';
import { invokeNativeReadonlyQuery, resolveCoreBackend } from './native-core.mjs';
import {
  loadTrajectoryJobs,
  normalizeWorkspaceDeltaPath,
  repoRoot,
  stripWorkspaceDeltaPrefix,
} from './job-store.mjs';
import { steerExecutionId } from './steer.mjs';
import { excerpt } from './observation.mjs';
import { resolveFamilyTrajectories } from './repo-family.mjs';
import { resolveBoardWorkspace } from './sidebar-state.mjs';

export const MAX_DIFF_VIEW_BYTES = 64 * 1024;
const MAX_UNTRACKED_PREVIEW_BYTES = 16 * 1024;

export function resolveTargetWorkspace(workspaceInput, trajectoryDir) {
  if (!trajectoryDir) return resolveBoardWorkspace(workspaceInput);
  const cwd =
    workspaceInput ||
    loadTrajectoryJobs(trajectoryDir).find((job) => job?.cwd)?.cwd ||
    trajectoryDir;
  return resolveBoardWorkspace(cwd);
}

function loadFamilyJobMap(workspace, trajectoryId) {
  const byId = new Map();
  const allJobs = [];
  for (const entry of resolveFamilyTrajectories(workspace)) {
    if (trajectoryId && path.basename(entry.trajectory_dir) !== trajectoryId) continue;
    for (const job of loadTrajectoryJobs(entry.trajectory_dir, { strict: true })) {
      if (!job?.id || byId.has(job.id)) continue;
      byId.set(job.id, { job, entry });
      allJobs.push(job);
    }
  }
  return { byId, allJobs };
}

// Single-trajectory map for legacy dirs whose workspace hash no longer resolves.
function loadTrajectoryJobMap(trajectoryDir, workspaceRoot) {
  const byId = new Map();
  const allJobs = [];
  for (const job of loadTrajectoryJobs(trajectoryDir, { strict: true })) {
    if (!job?.id || byId.has(job.id)) continue;
    byId.set(job.id, {
      job,
      entry: {
        workspace_root: workspaceRoot || job.cwd || trajectoryDir,
        trajectory_dir: trajectoryDir,
        is_primary: true,
        worktree_name: null,
      },
    });
    allJobs.push(job);
  }
  return { byId, allJobs };
}

export function loadJobMap(workspace, trajectoryDir) {
  return trajectoryDir
    ? loadTrajectoryJobMap(trajectoryDir, workspace)
    : loadFamilyJobMap(workspace);
}

function readJsonQuiet(filePath) {
  if (!filePath) return null;
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function normalizeJobFilePath(raw, root) {
  let s = stripWorkspaceDeltaPrefix(raw);
  if (!s) return '';
  if (path.isAbsolute(s) && root) {
    const rel = path.relative(root, s);
    if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) s = rel;
    else return '';
  }
  return normalizeWorkspaceDeltaPath(s);
}

function collectJobCandidateFiles(job, root) {
  const finalMeta = job.result_file ? readJsonQuiet(`${job.result_file}.status.json`) : null;
  const progress = readJsonQuiet(job.progress_file);
  const rawList = [
    ...(Array.isArray(job.workspace_delta) ? job.workspace_delta : []),
    ...(Array.isArray(finalMeta?.workspace_delta) ? finalMeta.workspace_delta : []),
    ...(Array.isArray(progress?.touched_files) ? progress.touched_files : []),
  ];
  const seen = new Set();
  const files = [];
  for (const item of rawList) {
    const clean = normalizeJobFilePath(item, root);
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    files.push(clean);
    if (files.length >= 50) break;
  }
  return files;
}

function buildUntrackedDiffChunk(root, relFile, budget) {
  if (budget < 128) return '';
  const abs = path.resolve(root, relFile);
  const rootPrefix = root.endsWith(path.sep) ? root : root + path.sep;
  if (!abs.startsWith(rootPrefix)) return '';
  try {
    const st = fs.lstatSync(abs);
    if (!st.isFile() || st.size > MAX_UNTRACKED_PREVIEW_BYTES) return '';
    const buf = fs.readFileSync(abs);
    if (buf.includes(0)) return '';
    const lines = buf.toString('utf8').split(/\r?\n/u);
    if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
    const header =
      `diff --git a/${relFile} b/${relFile}\n` +
      `new file\n--- /dev/null\n+++ b/${relFile}\n@@ -0,0 +1,${lines.length} @@\n`;
    const body = lines.map((l) => `+${l}`).join('\n');
    return excerpt(`${header}${body}`, budget).text;
  } catch {
    return '';
  }
}

// `git diff baseHead` only covers tracked paths, so a candidate absent from it is either really
// untracked or edited-then-restored. Only the former may become a `new file` patch.
function listUntrackedFiles(root, files) {
  if (files.length === 0) return new Set();
  const res = sh(
    'git',
    [
      '--no-optional-locks',
      '-c',
      'core.quotepath=false',
      'ls-files',
      '--others',
      '--exclude-standard',
      '-z',
      '--',
      ...files,
    ],
    { cwd: root }
  );
  if (res.code !== 0) return new Set();
  return new Set(res.out.split('\0').filter(Boolean));
}

function listAllUntrackedFiles(root) {
  const res = sh(
    'git',
    [
      '--no-optional-locks',
      '-c',
      'core.quotepath=false',
      'ls-files',
      '--others',
      '--exclude-standard',
      '-z',
    ],
    { cwd: root }
  );
  if (res.code !== 0) return [];
  return res.out.split('\0').filter(Boolean);
}

function appendUntrackedDiffChunks(diff, root, files, covered, knownUntracked = null) {
  const candidates = files.filter((file) => !covered.has(file));
  const untracked = knownUntracked || listUntrackedFiles(root, candidates);
  let out = diff;
  for (const f of candidates) {
    if (!untracked.has(f)) continue;
    const remain = MAX_DIFF_VIEW_BYTES - Buffer.byteLength(out, 'utf8');
    if (remain < 256) return { diff: out, truncated: true };
    const chunk = buildUntrackedDiffChunk(root, f, remain);
    if (chunk) out = out ? `${out}\n${chunk}` : chunk;
  }
  return { diff: out, truncated: false };
}

function parseUnifiedDiffStats(diffText) {
  const perFile = new Map();
  let cur = null;
  let totalAdded = 0;
  let totalRemoved = 0;
  for (const line of String(diffText || '').split(/\r?\n/u)) {
    const hdr = /^diff --git a\/(.+?) b\/(.+)$/u.exec(line);
    if (hdr) {
      cur = hdr[2];
      if (!perFile.has(cur)) perFile.set(cur, { path: cur, added: 0, removed: 0 });
      continue;
    }
    if (!cur) continue;
    if (line.startsWith('+') && !line.startsWith('+++')) {
      perFile.get(cur).added += 1;
      totalAdded += 1;
    } else if (line.startsWith('-') && !line.startsWith('---')) {
      perFile.get(cur).removed += 1;
      totalRemoved += 1;
    }
  }
  return {
    fileStats: [...perFile.values()],
    totals: { files: perFile.size, added: totalAdded, removed: totalRemoved },
  };
}

function normalizeDiffMode(mode) {
  const value = typeof mode === 'string' ? mode.trim() : '';
  return value === 'branch' || value === 'turn' ? value : 'workspace';
}

function isGitWorkTree(root) {
  return (
    sh('git', ['--no-optional-locks', 'rev-parse', '--is-inside-work-tree'], { cwd: root }).out ===
    'true'
  );
}

function resolveCommit(root, ref) {
  const res = sh(
    'git',
    ['--no-optional-locks', 'rev-parse', '--verify', '--quiet', `${ref}^{commit}`],
    { cwd: root }
  );
  return res.code === 0 && res.out ? res.out.trim() : null;
}

function commitExists(root, sha) {
  if (!sha) return false;
  return (
    sh('git', ['--no-optional-locks', 'cat-file', '-e', `${sha}^{commit}`], { cwd: root }).code ===
    0
  );
}

function mergeBaseFor(root, ref) {
  const res = sh('git', ['--no-optional-locks', 'merge-base', ref, 'HEAD'], { cwd: root });
  return res.code === 0 && res.out ? res.out.split(/\r?\n/u)[0].trim() : null;
}

function resolveBranchBase(root) {
  const currentHead = gitHeadSha(root);
  const originHead = sh('git', ['symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD'], {
    cwd: root,
  });
  if (originHead.code === 0 && originHead.out) {
    const ref = originHead.out.replace(/^refs\/remotes\//u, '');
    const sha = resolveCommit(root, ref);
    if (sha) {
      const mergeBase = mergeBaseFor(root, ref);
      if (mergeBase) return { baseRef: ref, mergeBase, head: sha };
    }
  }
  for (const ref of ['origin/main', 'origin/master', 'main', 'master']) {
    const sha = resolveCommit(root, ref);
    if (!sha) continue;
    // A local main/master that is HEAD gives a HEAD..HEAD baseline; only a real upstream branch
    // can anchor a branch diff.
    if (!ref.startsWith('origin/') && currentHead && sha === currentHead) continue;
    const mergeBase = mergeBaseFor(root, ref);
    if (mergeBase) return { baseRef: ref, mergeBase, head: sha };
  }
  return null;
}

function readBoundedGitDiff(root, args) {
  const res = sh(
    'git',
    ['--no-optional-locks', '-c', 'core.quotepath=false', 'diff', '--no-ext-diff', ...args, '--'],
    { cwd: root }
  );
  if (res.code !== 0 || !res.out) return '';
  const bounded = excerpt(res.out, MAX_DIFF_VIEW_BYTES);
  return bounded.truncated ? `${bounded.text}\n... [diff truncated]` : bounded.text;
}

function emptyBranchDiff(root, job, isGit) {
  return {
    is_git: isGit,
    branch: job.branch || gitBranch(root) || null,
    base_head: null,
    base_ref: null,
    merge_base: null,
    diff_scope: 'branch_vs_merge_base',
    unavailable_reason: 'no_base_branch',
    files: [],
    file_stats: [],
    totals: { files: 0, added: 0, removed: 0 },
    diff: '',
    truncated: false,
  };
}

// Git and bounded, regular-file-only untracked previews stay on the host.
function nativeDiff(job, mode, facts, diff = '', truncated = false) {
  if (resolveCoreBackend() === 'js' || !job.target || !job.status) return null;
  const result = invokeNativeReadonlyQuery('query.diff', {
    row: { job },
    mode,
    facts: { ...facts, [`${mode}_diff`]: diff },
  });
  if (result && truncated) result.truncated = true;
  return result;
}

function readBranchModeDiff(root, job) {
  const isGit = isGitWorkTree(root);
  const base = resolveBranchBase(root);
  const branch = job.branch || gitBranch(root) || null;
  if (!base)
    return (
      nativeDiff(job, 'branch', { is_git: isGit, branch }) ?? emptyBranchDiff(root, job, isGit)
    );
  let diff = readBoundedGitDiff(root, [base.mergeBase]);
  const initialStats = parseUnifiedDiffStats(diff);
  const covered = new Set(initialStats.fileStats.map((file) => file.path));
  let truncated = diff.includes('... [diff truncated]');
  if (!truncated) {
    const untracked = listAllUntrackedFiles(root);
    const appended = appendUntrackedDiffChunks(diff, root, untracked, covered, new Set(untracked));
    diff = appended.diff;
    truncated = appended.truncated;
  }
  const native = nativeDiff(
    job,
    'branch',
    {
      is_git: isGit,
      branch,
      origin_head: base.baseRef,
      refs: { [base.baseRef]: { head: base.head, merge_base: base.mergeBase } },
    },
    diff,
    truncated
  );
  if (native) return native;
  const parsed = parseUnifiedDiffStats(diff);
  return {
    is_git: isGit,
    branch,
    base_ref: base.baseRef,
    merge_base: base.mergeBase,
    base_head: base.mergeBase,
    diff_scope: 'branch_vs_merge_base',
    files: parsed.fileStats.map((file) => file.path),
    file_stats: parsed.fileStats,
    totals: parsed.totals,
    diff,
    truncated,
  };
}

function emptyTurnDiff(job, isGit, unavailableReason) {
  return {
    is_git: isGit,
    branch: job.branch || null,
    base_head: job.base_head || null,
    end_head: job.end_head || null,
    diff_scope: 'turn_commit_range',
    unavailable_reason: unavailableReason,
    shared_workspace: !job.worktree_path,
    attribution: job.worktree_path ? 'isolated_worktree' : 'shared_workspace_range',
    files: [],
    file_stats: [],
    totals: { files: 0, added: 0, removed: 0 },
    diff: '',
    truncated: false,
  };
}

function readTurnModeDiff(root, job) {
  const isGit = isGitWorkTree(root);
  const baseHead = job.base_head ? String(job.base_head).trim() : '';
  const endHead = job.end_head ? String(job.end_head).trim() : '';
  const valid = baseHead && endHead && commitExists(root, baseHead) && commitExists(root, endHead);
  const available = valid && baseHead !== endHead;
  const diff = available ? readBoundedGitDiff(root, [`${baseHead}..${endHead}`]) : '';
  const branch = job.branch || (available && gitBranch(root)) || null;
  const native = nativeDiff(
    { ...job, base_head: baseHead || null, end_head: endHead || null },
    'turn',
    { is_git: isGit, branch, commits: valid ? [baseHead, endHead] : [] },
    diff
  );
  if (native) return native;
  if (!baseHead || !endHead) return emptyTurnDiff(job, isGit, 'missing_commit_range');
  if (!valid) return emptyTurnDiff(job, isGit, 'commit_not_found');
  if (!available) return emptyTurnDiff(job, isGit, 'no_commits_in_turn');
  const parsed = parseUnifiedDiffStats(diff);
  return {
    is_git: isGit,
    branch,
    base_head: baseHead,
    end_head: endHead,
    diff_scope: 'turn_commit_range',
    shared_workspace: !job.worktree_path,
    attribution: job.worktree_path ? 'isolated_worktree' : 'shared_workspace_range',
    files: parsed.fileStats.map((file) => file.path),
    file_stats: parsed.fileStats,
    totals: parsed.totals,
    diff,
    truncated: diff.includes('... [diff truncated]'),
  };
}

export function readJobWorkspaceDiff(
  workspaceInput,
  jobId,
  { trajectoryDir = null, mode = 'workspace', trajectoryId, executionId } = {}
) {
  const workspace = resolveTargetWorkspace(workspaceInput, trajectoryDir);
  const id = typeof jobId === 'string' ? jobId.trim() : '';
  if (!id) return { ok: false, workspace, job_id: null, error: 'Job ID is required.' };
  const { byId } =
    trajectoryId && !trajectoryDir
      ? loadFamilyJobMap(workspace, trajectoryId)
      : loadJobMap(workspace, trajectoryDir);
  const found = byId.get(id);
  if (
    !found ||
    (executionId && steerExecutionId(found.job) !== executionId) ||
    (trajectoryId && path.basename(trajectoryDir || found.entry.trajectory_dir) !== trajectoryId)
  ) {
    return {
      ok: false,
      workspace,
      job_id: id,
      error: `No job "${id}" recorded in this workspace.`,
    };
  }
  const job = found.job;
  const cwd = job.cwd || workspace;
  const root = repoRoot(cwd);
  const diffMode = normalizeDiffMode(mode);
  if (diffMode === 'branch') {
    return {
      ok: true,
      diff_mode: 'branch',
      ...readBranchModeDiff(root, job),
      workspace,
      job_id: job.id,
      end_head: job.end_head || null,
    };
  }
  if (diffMode === 'turn') {
    return {
      ok: true,
      ...readTurnModeDiff(root, job),
      workspace,
      job_id: job.id,
      diff_mode: 'turn',
      end_head: job.end_head || null,
    };
  }
  const files = collectJobCandidateFiles(job, root);
  const liveHead = gitHeadSha(root);
  let baseHead = liveHead;
  if (job.base_head && liveHead) {
    const chk = sh('git', ['--no-optional-locks', 'cat-file', '-e', `${job.base_head}^{commit}`], {
      cwd: root,
    });
    if (chk.code === 0) baseHead = job.base_head;
  }
  const branch = job.branch || gitBranch(cwd) || null;
  let diff =
    baseHead && files.length > 0 ? readGitDiff(root, baseHead, files, MAX_DIFF_VIEW_BYTES) : '';
  const initialStats = parseUnifiedDiffStats(diff);
  const covered = new Set(initialStats.fileStats.map((f) => f.path));
  let truncated = diff.includes('... [diff truncated]');
  if (baseHead && !truncated) {
    const appended = appendUntrackedDiffChunks(diff, root, files, covered);
    diff = appended.diff;
    truncated = appended.truncated;
  }
  const native = nativeDiff(
    { ...job, workspace_delta: files },
    'workspace',
    {
      workspace,
      root,
      branch,
      head: liveHead,
      commits: baseHead ? [baseHead] : [],
    },
    diff,
    truncated
  );
  if (native) return native;
  const parsed = parseUnifiedDiffStats(diff);
  return {
    ok: true,
    workspace,
    job_id: job.id,
    is_git: Boolean(baseHead),
    branch,
    base_head: baseHead,
    diff_mode: 'workspace',
    end_head: job.end_head || null,
    // Historical turns have no snapshot: the preview is always the live workspace vs base.
    diff_scope: 'workspace_vs_base',
    files,
    file_stats: parsed.fileStats,
    totals: parsed.totals,
    diff,
    truncated,
  };
}
