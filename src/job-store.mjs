import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { loadEffectiveConfig, workspaceTrajectoryDir } from './config.mjs';
import { sh } from './envelope.mjs';
import { cleanJobArtifacts, planArtifactCleanup } from './job-artifacts.mjs';
import { registerRepoTrajectory, resolveFamilyTrajectories } from './repo-family.mjs';
import { fileExistsRetry, readTextRetry, replaceFile, withStateLock } from './state-lock.mjs';
import { atomicJSON } from './stream-worker.mjs';
import { die, DEFAULT_MAX_RETAINED_DAYS, MAX_RETAINED_JOBS } from './cli-args.mjs';

const TERMINAL_STATUSES = new Set(['done', 'canceled', 'error', 'crashed', 'attention']);
const repoRootCache = new Map();

function findGitToplevelFast(cwd) {
  if (process.env.GIT_DIR || process.env.GIT_WORK_TREE) return null;
  const abs = path.resolve(cwd);
  if (!fs.existsSync(abs)) return path.normalize(abs);
  let dir = abs;
  for (;;) {
    if (path.basename(dir) === '.git') return null;
    if (fs.existsSync(path.join(dir, '.git'))) return path.normalize(dir);
    const parent = path.dirname(dir);
    if (parent === dir) return path.normalize(abs);
    dir = parent;
  }
}

export function repoRoot(cwd = process.cwd()) {
  if (repoRootCache.has(cwd)) return repoRootCache.get(cwd);
  // Walking up for `.git` avoids ~70–90ms Windows `git.exe` spawns on every cold trajectory read.
  let root = findGitToplevelFast(cwd);
  if (!root) {
    const r = sh('git', ['rev-parse', '--show-toplevel'], { cwd });
    root = r.code === 0 && r.out ? path.normalize(r.out) : path.resolve(cwd);
  }
  repoRootCache.set(cwd, root);
  return root;
}

/**
 * Out-of-workspace trajectory & state directory (`~/.braid/trajectories/<slug>-<sha256_16>/`).
 * Keeps user repositories 100% clean while preserving state and raw delegation trajectories.
 */
export function workspaceStateDir(root = repoRoot()) {
  const dir = workspaceTrajectoryDir(root);
  fs.mkdirSync(path.join(dir, 'jobs'), { recursive: true });
  return dir;
}

function stateFilePath(root = repoRoot(), { create = true } = {}) {
  // Read paths must not create `~/.braid/trajectories/<slug>/` just by looking.
  const dir = create ? workspaceStateDir(root) : workspaceTrajectoryDir(root);
  return path.join(dir, 'state.json');
}

function lockDirPath(root = repoRoot()) {
  return path.join(workspaceStateDir(root), 'state.lock');
}

function loadStateFile(file) {
  let raw;
  try {
    raw = readTextRetry(file);
  } catch (error) {
    if (error?.code === 'ENOENT') return { jobs: [], sessions: {} };
    throw error;
  }
  const parsed = JSON.parse(raw);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Invalid braid state file: ${file}`);
  }
  return parsed;
}

export function loadState(root = repoRoot()) {
  return loadStateFile(stateFilePath(root, { create: false }));
}

export function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

function readFinalStatusMeta(job) {
  if (!job?.result_file) return null;
  try {
    const final = JSON.parse(readTextRetry(job.result_file + '.status.json'));
    if (final.execution_seq && final.execution_seq !== job.workflow?.execution_seq) return null;
    return final;
  } catch {
    return null;
  }
}

// 仅由本轮 worker 的退出监听调用。已发布的终态优先于进程退出推断。
export function recoverWorkerExit(id, root, pid, executionSeq) {
  return updateState((state) => {
    const job = state.jobs.find((item) => item.id === id);
    if (!job || job.pid !== pid || (job.workflow?.execution_seq ?? 1) !== executionSeq) return null;
    if (job.status === 'running') {
      const final = readFinalStatusMeta(job);
      if (TERMINAL_STATUSES.has(final?.status)) {
        const { status, reason, finished_at, failure_certainty, warnings, native, verification } =
          final;
        Object.assign(job, {
          status,
          reason,
          finished_at,
          failure_certainty,
          warnings,
          native,
          verification,
        });
      } else {
        job.status = job.cancel_requested_at ? 'canceled' : 'crashed';
        job.reason = job.cancel_requested_at ? 'canceled' : 'worker_crashed';
        job.finished_at = new Date().toISOString();
      }
    }
    for (const receipt of job.callback_receipts || []) {
      if (receipt.execution_seq !== executionSeq || receipt.status !== 'pending') continue;
      receipt.status = 'unknown';
      receipt.error = 'Delivery interrupted. Verify with the receiver.';
    }
    return job;
  }, root);
}

export function liveJobStatus(job) {
  if (TERMINAL_STATUSES.has(job.status)) return job.status;
  // 分段流终态报告先于 state.json 发布。父进程仍在提交时，避免 wait 提前返回未落盘的终态。
  if (job.workflow && pidAlive(job.pid)) return 'running';
  const final = readFinalStatusMeta(job);
  if (final && TERMINAL_STATUSES.has(final.status)) return final.status;
  if (pidAlive(job.pid)) return 'running';
  return !job.spec_file && fileExistsRetry(job.result_file) ? 'done' : 'crashed';
}

export function refreshJobs(state) {
  for (const job of state.jobs || []) job.status = liveJobStatus(job);
}

function terminalCompletedMs(job) {
  const direct = Date.parse(job.finished_at || '');
  if (Number.isFinite(direct)) return direct;
  const final = readFinalStatusMeta(job);
  const fromStatus = Date.parse(final?.finished_at || '');
  if (Number.isFinite(fromStatus)) return fromStatus;
  const start = Date.parse(job.started_at || '');
  return Number.isFinite(start) ? start : 0;
}

function terminalCompletedSeq(job) {
  if (Number.isInteger(job.completed_seq)) return job.completed_seq;
  if (!TERMINAL_STATUSES.has(job.status) && readFinalStatusMeta(job)) {
    return Number.MAX_SAFE_INTEGER;
  }
  return 0;
}

function resolveMaxRetainedJobs(root) {
  try {
    const n = loadEffectiveConfig({ workspaceRoot: root }).config?.maxRetainedJobs;
    if (Number.isInteger(n) && n >= 1) return n;
  } catch {}
  return MAX_RETAINED_JOBS;
}

function resolveMaxRetainedDays(root) {
  try {
    const n = loadEffectiveConfig({ workspaceRoot: root }).config?.maxRetainedDays;
    // 0 is a legal "off" value here, so it must not be swallowed by a `|| 5` fallback.
    if (Number.isInteger(n) && n >= 0) return n;
  } catch {}
  return DEFAULT_MAX_RETAINED_DAYS;
}

export function collectActiveFlowIds(jobs) {
  const activeFlowIds = new Set();
  for (const job of Array.isArray(jobs) ? jobs : []) {
    const p = job?.workflow?.phase;
    if (job?.id && (p === 'running' || p === 'waiting_approval')) activeFlowIds.add(job.id);
  }
  return activeFlowIds;
}

export function isJobProtectedFromPrune(job, activeFlowIds = new Set()) {
  if (!job) return false;
  if (liveJobStatus(job) === 'running') return true;
  if (job.archived_at) return true;
  const wfPhase = job.workflow?.phase;
  if (wfPhase && wfPhase !== 'done' && wfPhase !== 'failed') return true;
  if (job.workflow_task?.flow_id && activeFlowIds.has(job.workflow_task.flow_id)) return true;
  if (job.parent_job_id && activeFlowIds.has(job.parent_job_id)) return true;
  return false;
}

// A multi-turn thread shares one fate: an archived, running or recent turn pins every sibling
// turn, so the age sweep never splits a conversation apart.
const THREAD_LINK_FIELDS = ['continued_from', 'handed_off_from', 'restarted_from', 'parent_job_id'];

function collectThreadRoots(jobs) {
  const parent = new Map(jobs.map((job) => [job.id, job.id]));
  const rootOf = (id) => {
    let cur = id;
    while (parent.get(cur) !== cur) cur = parent.get(cur);
    return cur;
  };
  const union = (a, b) => {
    const ra = rootOf(a);
    const rb = rootOf(b);
    if (ra !== rb) parent.set(ra, rb);
  };
  const firstOfKey = new Map();
  for (const job of jobs) {
    for (const field of THREAD_LINK_FIELDS) {
      const from = job[field];
      if (from && parent.has(from)) union(job.id, from);
    }
    const keys = [
      job.thread_id ? `tid:${job.thread_id}` : '',
      job.conversation_id ? `conv:${job.target}:${job.conversation_id}` : '',
    ];
    for (const key of keys) {
      if (!key) continue;
      const first = firstOfKey.get(key);
      if (first) union(job.id, first);
      else firstOfKey.set(key, job.id);
    }
  }
  return rootOf;
}

function expiredJobIds(jobs, maxRetainedDays, nowMs, rootOf) {
  const cutoffMs = nowMs - maxRetainedDays * 86_400_000;
  const activeFlowIds = collectActiveFlowIds(jobs);
  const pinned = new Set();
  const newestMs = new Map();
  for (const job of jobs) {
    const root = rootOf(job.id);
    if (isJobProtectedFromPrune(job, activeFlowIds)) pinned.add(root);
    const ms = terminalCompletedMs(job);
    const prev = newestMs.get(root);
    if (prev === undefined || ms > prev) newestMs.set(root, ms);
  }
  const expired = new Set();
  for (const job of jobs) {
    const root = rootOf(job.id);
    const newest = newestMs.get(root);
    // A thread with no readable timestamp has an unknown age: only count-pruning touches it.
    if (newest > 0 && newest < cutoffMs && !pinned.has(root)) expired.add(job.id);
  }
  return expired;
}

function pruneOldJobs(
  jobs,
  maxRetained = MAX_RETAINED_JOBS,
  maxRetainedDays = DEFAULT_MAX_RETAINED_DAYS,
  nowMs = Date.now()
) {
  if (!Array.isArray(jobs)) return [];
  let kept = jobs;
  if (maxRetainedDays > 0 && kept.length > 0) {
    const expired = expiredJobIds(kept, maxRetainedDays, nowMs, collectThreadRoots(kept));
    if (expired.size > 0) {
      kept = kept.filter((job) => !expired.has(job.id));
    }
  }
  const activeFlowIds = collectActiveFlowIds(kept);
  const rootOf = collectThreadRoots(kept);
  const pinned = new Set(
    kept.filter((job) => isJobProtectedFromPrune(job, activeFlowIds)).map((job) => rootOf(job.id))
  );
  const terminal = [];
  for (let i = 0; i < kept.length; i++) {
    if (!pinned.has(rootOf(kept[i].id))) {
      terminal.push({
        job: kept[i],
        idx: i,
        completedMs: terminalCompletedMs(kept[i]),
        seq: terminalCompletedSeq(kept[i]),
      });
    }
  }
  if (terminal.length <= maxRetained) return kept;
  terminal.sort((a, b) => a.completedMs - b.completedMs || a.seq - b.seq || a.idx - b.idx);
  const evictable = terminal.slice(0, terminal.length - maxRetained).map((e) => e.job);
  const evictedIds = new Set(evictable.map((j) => j.id));
  return kept.filter((j) => !evictedIds.has(j.id));
}

function writeStateFile(file, state) {
  const tmp = `${file}.tmp-${process.pid}`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n');
    replaceFile(tmp, file);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

// 计划和记录删除一起落盘。持锁完成清理，崩溃后 doctor 可从已提交状态安全重试。
function commitState(file, state, before) {
  const kept = new Set(state.jobs.map((job) => job.id));
  const removed = before.filter((job) => !kept.has(job.id));
  for (const job of removed) delete state.sessions[job.id];
  const dir = path.dirname(file);
  const plan = removed.length ? planArtifactCleanup(dir, removed) : [];
  if (plan.length) state.pending_artifacts = [...(state.pending_artifacts || []), ...plan];
  writeStateFile(file, state);
  if (plan.length) settleArtifacts(file, state);
}

function settleArtifacts(file, state, dryRun = false) {
  const plan = state.pending_artifacts;
  const report = cleanJobArtifacts(path.dirname(file), state.jobs, plan, dryRun);
  if (!dryRun && report.failed.length !== plan.length) {
    if (report.failed.length) state.pending_artifacts = report.failed;
    else delete state.pending_artifacts;
    // 删除已提交，记账失败时保留磁盘上的原始计划，下次按身份重新核对。
    try {
      writeStateFile(file, state);
    } catch (error) {
      process.stderr.write(`braid warning: pending artifact cleanup: ${error.message}\n`);
    }
  }
  return report;
}

export function retryArtifactCleanup(dir, { dryRun = false } = {}) {
  const file = path.join(dir, 'state.json');
  const inspect = () => {
    const state = loadStateFile(file);
    if (!Array.isArray(state.pending_artifacts) || !state.pending_artifacts.length) return null;
    return settleArtifacts(file, state, dryRun);
  };
  return dryRun ? inspect() : withStateLock(path.join(dir, 'state.lock'), inspect);
}

export function updateState(mutator, root = repoRoot()) {
  const lock = lockDirPath(root);
  const file = stateFilePath(root);
  const maxRetained = resolveMaxRetainedJobs(root);
  const maxRetainedDays = resolveMaxRetainedDays(root);
  return withStateLock(lock, () => {
    const state = loadStateFile(file);
    state.jobs ||= [];
    state.sessions ||= {};
    if (root && typeof root === 'string') {
      state.workspace_root = path.normalize(path.resolve(root));
    }
    const before = state.jobs;
    const result = mutator(state);
    const candidates = state.jobs;
    state.jobs = pruneOldJobs(candidates, maxRetained, maxRetainedDays);
    commitState(file, state, before === candidates ? before : before.concat(candidates));
    try {
      registerRepoTrajectory(root);
    } catch {}
    return result;
  });
}

const PRUNE_THROTTLE_MS = 5 * 60_000;
const pruneThrottle = new Map();

// Read paths call this so a board opened after a long idle stretch still self-cleans. The unlocked
// read returns false without writing unless an unprotected job really is past the age cutoff.
export function maybePruneExpiredJobs(
  root,
  { nowMs = Date.now(), minIntervalMs = PRUNE_THROTTLE_MS } = {}
) {
  const key = path.normalize(path.resolve(root));
  const last = pruneThrottle.get(key);
  if (minIntervalMs > 0 && last !== undefined && nowMs - last < minIntervalMs) return false;
  pruneThrottle.set(key, nowMs);
  const days = resolveMaxRetainedDays(root);
  if (!(days > 0)) return false;
  let jobs;
  try {
    jobs = loadStateFile(stateFilePath(root, { create: false })).jobs;
  } catch {
    return false;
  }
  if (!Array.isArray(jobs) || jobs.length === 0) return false;
  if (expiredJobIds(jobs, days, nowMs, collectThreadRoots(jobs)).size === 0) return false;
  updateState(() => {}, root);
  return true;
}

// Mutate one trajectory directory directly, for trajectories whose workspace_root
// is unknown (legacy dirs whose hash no longer maps back to a live repo path).
export function updateTrajectoryState(trajDir, mutator) {
  const file = path.join(trajDir, 'state.json');
  return withStateLock(path.join(trajDir, 'state.lock'), () => {
    const state = loadStateFile(file);
    state.jobs ||= [];
    state.sessions ||= {};
    const before = state.jobs;
    const result = mutator(state);
    commitState(file, state, before);
    return result;
  });
}

export function makeJobId(target) {
  const stamp = new Date()
    .toISOString()
    .replace(/[-:TZ.]/g, '')
    .slice(2, 14);
  return `${target}-${stamp}-${randomUUID().slice(0, 6)}`;
}

export function loadTrajectoryJobs(trajDir, { strict = false } = {}) {
  const file = path.join(trajDir, 'state.json');
  if (!fs.existsSync(file)) return [];
  try {
    const parsed = JSON.parse(readTextRetry(file));
    if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.jobs)) {
      throw new Error(`Invalid state file structure: ${file}`);
    }
    return parsed.jobs;
  } catch (err) {
    if (err?.code === 'ENOENT') return [];
    if (strict) throw err;
    return [];
  }
}

function readJsonQuiet(file) {
  if (!file) return null;
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

// Continue/restart/handoff rebuild the launch spec from the previous job; without this
// the worktree badge, cleanup button and --verify command disappear from the new job.
// A readonly follow-up never inherits --verify: the worker would run a write-mode command.
export function jobLaunchContinuity(job, { readonly = Boolean(job?.readonly) } = {}) {
  if (!job) return {};
  return {
    ...(job.worktree_path
      ? {
          worktreeMeta: {
            path: job.worktree_path,
            branch: job.worktree_branch || null,
            name: job.worktree_name || null,
            ...(job.worktree_base_commit ? { base_commit: job.worktree_base_commit } : {}),
          },
        }
      : {}),
    ...(job.verify_cmd && !readonly ? { verifyCmd: job.verify_cmd } : {}),
  };
}

// Porcelain prefixes come in three shapes: the 2-column `git status --porcelain` form
// (`"M  path"`, `" M path"`), the 1-column trimmed form written by `computePorcelainDelta`
// (`"M path"`), and the synthetic `"reverted/cleaned path"` marker for reverted files.
const DELTA_STATUS_PREFIX =
  /^(?:reverted\/cleaned\s+|(?:[MADRCU?!][ MADRCU?!]| [MADRCU?!])\s+|[MADRCU?!]\s+)/u;

/** Drop a porcelain status prefix, rename arrow and quotes, keeping the path itself intact. */
export function stripWorkspaceDeltaPrefix(raw) {
  let s = String(raw ?? '')
    .replace(/[\r\n]+$/u, '')
    .replace(DELTA_STATUS_PREFIX, '')
    .trim();
  const arrow = s.indexOf(' -> ');
  if (arrow >= 0) s = s.slice(arrow + 4).trim();
  return s.replace(/^["']|["']$/gu, '');
}

/** Normalize a git porcelain entry (or a plain path) into a repo-relative path. */
export function normalizeWorkspaceDeltaPath(raw) {
  // Never trim the leading space first: `git status --porcelain=v1` marks unstaged changes
  // as `" M path"` / `" D path"`, so trimming would leave a path that still starts with `M `.
  const s = stripWorkspaceDeltaPrefix(raw);
  if (!s) return '';
  const clean = s.replaceAll('\\', '/').replace(/^\.\//u, '');
  if (!clean || clean.startsWith('..') || clean.startsWith('/') || /^[A-Za-z]:\//u.test(clean)) {
    return '';
  }
  return clean;
}

/** Delta paths of a finished job; tolerates porcelain strings, old objects and status.json. */
export function extractWorkspaceDeltaPaths(job) {
  const paths = [];
  const push = (entry) => {
    const clean = normalizeWorkspaceDeltaPath(typeof entry === 'string' ? entry : entry?.path);
    if (clean && !paths.includes(clean)) paths.push(clean);
  };
  for (const entry of Array.isArray(job?.workspace_delta) ? job.workspace_delta : []) push(entry);
  const finalMeta = readJsonQuiet(job?.result_file ? `${job.result_file}.status.json` : '');
  for (const entry of Array.isArray(finalMeta?.workspace_delta) ? finalMeta.workspace_delta : []) {
    push(entry);
  }
  return paths;
}

export function lookupJob(id, root = repoRoot()) {
  const localJobs = loadState(root).jobs || [];
  if (!id) {
    const latest = localJobs.at(-1) || null;
    return latest ? { job: latest, root } : null;
  }
  const localJob = localJobs.find((j) => j.id === id);
  if (localJob) return { job: localJob, root };
  for (const entry of resolveFamilyTrajectories(root)) {
    if (entry.is_primary) continue;
    const siblingJob = loadTrajectoryJobs(entry.trajectory_dir).find((j) => j.id === id);
    if (siblingJob) return { job: siblingJob, root: entry.workspace_root };
  }
  return null;
}

export function resolveJob(id, root = repoRoot()) {
  const found = lookupJob(id, root);
  if (!found) {
    die(
      id
        ? `no job "${id}" recorded in this repository`
        : 'no braid jobs recorded in this repository'
    );
  }
  return found;
}

export function findJob(id, root = repoRoot()) {
  return resolveJob(id, root).job;
}

export function updateJob(jobId, fields, root) {
  return updateState((state) => {
    const job = state.jobs.find((j) => j.id === jobId);
    if (job) Object.assign(job, typeof fields === 'function' ? fields(job) : fields);
    return job;
  }, root);
}

export function writeJobResult(current, body, preview) {
  const tmpResult = `${current.result_file}.tmp-${process.pid}`;
  fs.writeFileSync(tmpResult, body);
  replaceFile(tmpResult, current.result_file);

  atomicJSON(current.result_file + '.status.json', {
    status: preview.status,
    ...(preview.workflow ? { execution_seq: preview.workflow.execution_seq } : {}),
    ...(preview.verification ? { verification: preview.verification } : {}),
    reason: preview.reason || null,
    ...(preview.failure_certainty ? { failure_certainty: preview.failure_certainty } : {}),
    finished_at: preview.finished_at,
    warnings: Boolean(preview.warnings),
    ...(preview.native ? { native: preview.native } : {}),
  });
}

export function finishJob(
  jobId,
  bodyOrBuilder,
  fieldsOrBuilder,
  root,
  { expectedSeq = null } = {}
) {
  function publish(current) {
    const extra =
      typeof fieldsOrBuilder === 'function' ? fieldsOrBuilder(current) : fieldsOrBuilder;
    const fields = { ...extra, finished_at: new Date().toISOString() };
    const preview = { ...current, ...fields };
    const body = typeof bodyOrBuilder === 'function' ? bodyOrBuilder(preview) : bodyOrBuilder;
    writeJobResult(current, body, preview);
    return fields;
  }

  // 分段流必须在同一锁内核对轮次并发布结果，避免旧轮次覆盖取消或重跑的终态。
  const current = expectedSeq === null ? findJob(jobId, root) : null;
  const published = current ? publish(current) : null;
  return updateState((state) => {
    const job = state.jobs.find((j) => j.id === jobId);
    if (!job) return null;
    if (expectedSeq !== null && (job.workflow?.execution_seq ?? 1) !== expectedSeq) return null;
    if (current && job.workflow?.execution_seq !== current.workflow?.execution_seq) {
      return { ...current, ...published };
    }
    const fields = published ?? publish(job);
    const seq = (Number.isInteger(state.completed_seq) ? state.completed_seq : 0) + 1;
    state.completed_seq = seq;
    Object.assign(job, fields, { completed_seq: seq });
    return job;
  }, root);
}
