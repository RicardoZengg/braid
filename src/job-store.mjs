import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { loadEffectiveConfig, workspaceTrajectoryDir } from './config.mjs';
import { sh } from './envelope.mjs';
import { registerRepoTrajectory, resolveFamilyTrajectories } from './repo-family.mjs';
import { fileExistsRetry, readTextRetry, replaceFile, withStateLock } from './state-lock.mjs';
import { atomicJSON } from './stream-worker.mjs';
import { die, MAX_RETAINED_JOBS } from './cli-args.mjs';

const TERMINAL_STATUSES = new Set(['done', 'canceled', 'error', 'attention']);
const repoRootCache = new Map();

export function repoRoot(cwd = process.cwd()) {
  if (repoRootCache.has(cwd)) return repoRootCache.get(cwd);
  const r = sh('git', ['rev-parse', '--show-toplevel'], { cwd });
  const root = r.code === 0 && r.out ? path.normalize(r.out) : path.resolve(cwd);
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
    return JSON.parse(readTextRetry(job.result_file + '.status.json'));
  } catch {
    return null;
  }
}

export function liveJobStatus(job) {
  if (TERMINAL_STATUSES.has(job.status)) return job.status;
  const final = readFinalStatusMeta(job);
  if (final && TERMINAL_STATUSES.has(final.status)) return final.status;
  if (pidAlive(job.pid)) return 'running';
  return !job.spec_file && fileExistsRetry(job.result_file) ? 'done' : 'crashed';
}

export function refreshJobs(state) {
  for (const job of state.jobs || []) job.status = liveJobStatus(job);
}

function unlinkFlowRosterArtifacts(old) {
  if (old.target !== 'flow' || !old.spec_file || !old.id) return;
  const jobsDir = path.dirname(old.spec_file);
  const rosterPrefix = `${old.id}-`;
  const stagePrefix = `${old.id}.`;
  try {
    for (const name of fs.readdirSync(jobsDir)) {
      const isRoster = name.startsWith(rosterPrefix) && name.endsWith('.roster.json');
      const isStageResult = name.startsWith(stagePrefix) && name.endsWith('.result.json');
      if (isRoster || isStageResult) {
        try {
          fs.unlinkSync(path.join(jobsDir, name));
        } catch {}
      }
    }
  } catch {}
}

export function unlinkJobArtifacts(old) {
  const artifacts = [
    old.spec_file,
    old.spec_file ? `${old.spec_file}.cancel` : null,
    old.events_file,
    old.progress_file,
    old.result_file,
    old.result_file ? `${old.result_file}.status.json` : null,
    old.spec_file ? old.spec_file.replace(/\.spec\.json$/u, '.trace.json') : null,
    old.log_file,
  ];
  for (const f of artifacts) {
    if (!f) continue;
    try {
      fs.unlinkSync(f);
    } catch {}
  }
  unlinkFlowRosterArtifacts(old);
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

function pruneOldJobs(jobs, maxRetained = MAX_RETAINED_JOBS) {
  if (!Array.isArray(jobs)) return [];
  const activeFlowIds = collectActiveFlowIds(jobs);
  const terminal = [];
  for (let i = 0; i < jobs.length; i++) {
    if (!isJobProtectedFromPrune(jobs[i], activeFlowIds)) {
      terminal.push({
        job: jobs[i],
        idx: i,
        completedMs: terminalCompletedMs(jobs[i]),
        seq: terminalCompletedSeq(jobs[i]),
      });
    }
  }
  if (terminal.length <= maxRetained) return jobs;
  terminal.sort((a, b) => a.completedMs - b.completedMs || a.seq - b.seq || a.idx - b.idx);
  const evictable = terminal.slice(0, terminal.length - maxRetained).map((e) => e.job);
  const evictedIds = new Set(evictable.map((j) => j.id));
  for (const old of evictable) unlinkJobArtifacts(old);
  return jobs.filter((j) => !evictedIds.has(j.id));
}

function writeStateFile(file, state) {
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n');
  replaceFile(tmp, file);
}

export function updateState(mutator, root = repoRoot()) {
  const lock = lockDirPath(root);
  const file = stateFilePath(root);
  const maxRetained = resolveMaxRetainedJobs(root);
  return withStateLock(lock, () => {
    const state = loadStateFile(file);
    state.jobs ||= [];
    state.sessions ||= {};
    if (root && typeof root === 'string') {
      state.workspace_root = path.normalize(path.resolve(root));
    }
    const result = mutator(state);
    state.jobs = pruneOldJobs(state.jobs, maxRetained);
    writeStateFile(file, state);
    try {
      registerRepoTrajectory(root);
    } catch {}
    return result;
  });
}

// Mutate one trajectory directory directly, for trajectories whose workspace_root
// is unknown (legacy dirs whose hash no longer maps back to a live repo path).
export function updateTrajectoryState(trajDir, mutator) {
  const file = path.join(trajDir, 'state.json');
  return withStateLock(path.join(trajDir, 'state.lock'), () => {
    const state = loadStateFile(file);
    state.jobs ||= [];
    state.sessions ||= {};
    const result = mutator(state);
    writeStateFile(file, state);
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

export function finishJob(jobId, bodyOrBuilder, fieldsOrBuilder, root) {
  const current = findJob(jobId, root);
  const finishedAt = new Date().toISOString();
  const extra = typeof fieldsOrBuilder === 'function' ? fieldsOrBuilder(current) : fieldsOrBuilder;
  const preview = { ...current, ...extra, finished_at: finishedAt };
  const body = typeof bodyOrBuilder === 'function' ? bodyOrBuilder(preview) : bodyOrBuilder;

  const tmpResult = `${current.result_file}.tmp-${process.pid}`;
  fs.writeFileSync(tmpResult, body);
  replaceFile(tmpResult, current.result_file);

  atomicJSON(current.result_file + '.status.json', {
    status: preview.status,
    reason: preview.reason || null,
    finished_at: finishedAt,
    warnings: Boolean(preview.warnings),
    ...(preview.native ? { native: preview.native } : {}),
  });

  return updateState((state) => {
    const job = state.jobs.find((j) => j.id === jobId);
    if (!job) return null;
    const seq = (Number.isInteger(state.completed_seq) ? state.completed_seq : 0) + 1;
    state.completed_seq = seq;
    Object.assign(job, extra, { finished_at: finishedAt, completed_seq: seq });
    return job;
  }, root);
}
