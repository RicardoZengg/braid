import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { DEFAULT_CANCEL_GRACE_MS } from '../cli-args.mjs';
import {
  braidHomeDir,
  repoRoot,
  workspaceStateDir,
  workspaceTrajectoryDir,
} from '../workspace-paths.mjs';
import { nativeState } from './native.mjs';

const TRANSIENT_FS = ['EPERM', 'EBUSY', 'EACCES'];
const pause = () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);

function scope(root = repoRoot()) {
  return { root: path.resolve(root), home: path.resolve(braidHomeDir()) };
}

export function readTextRetry(file) {
  const value = nativeState('read_job_text', { file: path.resolve(file) });
  if (value.missing) throw Object.assign(new Error(`No such file: ${file}`), { code: 'ENOENT' });
  // Oversize read-only artifacts cannot fit in a single bridge response.
  return value.oversize ? fs.readFileSync(file, 'utf8') : value.text;
}

export function fileExistsRetry(file) {
  if (!file) return false;
  for (let attempt = 0; ; attempt += 1) {
    try {
      fs.statSync(file);
      return true;
    } catch (error) {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return false;
      if (!TRANSIENT_FS.includes(error.code) || attempt >= 50) throw error;
      pause();
    }
  }
}

export function atomicJSON(file, value) {
  nativeState('atomic_write', {
    file: path.resolve(file),
    data: JSON.stringify(value, null, 2) + '\n',
  });
}

function readState(dir) {
  // Preserve insertion order of workflow tasks and schemas across checkpoint mutations.
  const reply = nativeState('state_read', { dir: path.resolve(dir), raw: true });
  if (reply.missing) return reply.state;
  const raw = reply.oversize ? readTextRetry(path.join(dir, 'state.json')) : reply.raw;
  const state = JSON.parse(raw);
  if (!state || typeof state !== 'object' || Array.isArray(state)) {
    throw new Error(`Invalid state: ${dir}`);
  }
  return state;
}

export function loadState(root = repoRoot()) {
  return readState(workspaceTrajectoryDir(root));
}

export function updateTrajectoryState(directory, mutate) {
  const dir = path.resolve(directory);
  const lock = { path: path.join(dir, 'state.lock') };
  if (!nativeState('lock_acquire', lock).acquired) {
    throw new Error(`Timed out acquiring ${lock.path}`);
  }
  try {
    const state = readState(dir);
    const before = (state.jobs ?? []).map((job) => JSON.stringify(job));
    const result = mutate(state);
    if (result?.then) throw new Error('Checkpoint mutations must be synchronous.');
    const changed = state.jobs.filter((job, i) => JSON.stringify(job) !== before[i]);
    if (changed.length > 1 || state.jobs.length !== before.length) {
      throw new Error('Expected a single flow checkpoint mutation.');
    }
    if (changed.length) {
      nativeState('job_patch', {
        dir,
        id: changed[0].id,
        snapshot: JSON.stringify(state, null, 2) + '\n',
      });
    }
    return result;
  } finally {
    nativeState('lock_release', lock);
  }
}

export function updateState(mutate, root) {
  return updateTrajectoryState(workspaceStateDir(root), mutate);
}

export function familyDirs(root) {
  return nativeState('family_dirs', scope(root)).dirs;
}

export function collectFamilyJobs(root) {
  return familyDirs(root).flatMap((dir) => readState(dir).jobs ?? []);
}

export function lookupJob(id, root) {
  const found = nativeState('lookup_job', { ...scope(root), id });
  return found.notFound ? null : found;
}

export function sameWorker(job, expected) {
  return nativeState('same_worker', { job, expected }).same;
}

export function inspectJob(job) {
  return nativeState('inspect_job', { job });
}

export function liveJobStatus(job) {
  return inspectJob(job).status;
}

export function hasCurrentResult(job) {
  return nativeState('has_current_result', { job }).current;
}

export function settledInState(job, view) {
  return (
    job.status !== 'running' ||
    !job.pid ||
    ['exited', 'reused'].includes(view?.worker_check?.state)
  );
}

export function stripDeliverableFooter(text) {
  return nativeState('strip_footer', { text: String(text ?? '') }).text;
}

export function redactSensitiveText(text) {
  return nativeState('redact_text', { text: String(text ?? '') }).text;
}

export function excerpt(value, limit, tail = false) {
  const text = typeof value === 'string' ? value : JSON.stringify(value ?? '');
  const bytes = Buffer.from(text);
  if (bytes.length <= limit) return { text, truncated: false };
  let i = tail ? bytes.length - limit : limit;
  while ((bytes[i] & 0xc0) === 0x80) i += tail ? 1 : -1;
  return { text: (tail ? bytes.subarray(i) : bytes.subarray(0, i)).toString(), truncated: true };
}

export async function awaitJob(id, root, signal, timeoutMs = Infinity) {
  const dir = path.resolve(workspaceTrajectoryDir(root));
  const deadline = Date.now() + timeoutMs;
  while (!signal?.aborted) {
    const result = nativeState('await_job', { dir, id });
    if (result.notFound) throw new Error(`Child job "${id}" disappeared from state.json.`);
    if (result.status !== 'running') return result;
    const left = deadline - Date.now();
    if (left <= 0) break;
    try {
      await delay(Math.min(100, left), undefined, { signal: signal ?? undefined });
    } catch (err) {
      if (!signal?.aborted) throw err;
    }
  }
  return null;
}

export function cancelJobTree(id, root, expected) {
  return nativeState('cancel_tree', { ...scope(root), id, expected });
}

export function cancelFlowDescendants(id, root) {
  try {
    const report = nativeState('cancel_descendants', { ...scope(root), id });
    return { canceled: report.requested ?? [], failed: [], remaining: report.remaining ?? [] };
  } catch (error) {
    return {
      canceled: [],
      failed: [{ id, error: error?.message || 'Failed to cancel descendants.' }],
      remaining: [],
    };
  }
}

export function hasRunningDescendants(id, root) {
  try {
    return nativeState('has_running_descendants', { ...scope(root), id }).running === true;
  } catch {
    return true;
  }
}

export async function cancelAndWait(id, root, { waitMs = DEFAULT_CANCEL_GRACE_MS, expected } = {}) {
  const deadline = Date.now() + waitMs;
  for (;;) {
    const result = cancelJobTree(id, root, expected);
    if (result.notFound) return { ok: false, message: `Job "${id}" not found.` };
    const status = result.job.status;
    if (result.ok) return { ...result, status };
    if (Date.now() >= deadline || !result.remaining.length) {
      const detail = result.remaining.map((r) => `${r.id}: ${r.reason}`).join('; ');
      return { ...result, status, message: `Cancellation did not settle (${detail || status}).` };
    }
    expected = result.job;
    await delay(80);
  }
}
