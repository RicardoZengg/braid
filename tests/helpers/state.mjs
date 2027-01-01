import fs from 'node:fs';
import path from 'node:path';
import {
  braidHomeDir,
  repoRoot,
  workspaceStateDir,
  workspaceTrajectoryDir,
} from '../../src/workspace-paths.mjs';

export { braidHomeDir, repoRoot, workspaceStateDir, workspaceTrajectoryDir };

function emptyState() {
  return { jobs: [], sessions: {} };
}

export function stateFilePath(root = repoRoot()) {
  return path.join(workspaceTrajectoryDir(root), 'state.json');
}

export function loadState(root = repoRoot()) {
  try {
    const parsed = JSON.parse(fs.readFileSync(stateFilePath(root), 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error(`Invalid state file: ${stateFilePath(root)}`);
    }
    return { sessions: {}, ...parsed, jobs: Array.isArray(parsed.jobs) ? parsed.jobs : [] };
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return emptyState();
    throw error;
  }
}

export function saveState(root, state) {
  const file = stateFilePath(root);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${Math.random().toString(16).slice(2)}`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n');
  fs.renameSync(tmp, file);
}

function mutateState(state, root, mutator) {
  state.jobs ||= [];
  state.sessions ||= {};
  if (root && typeof root === 'string') {
    state.workspace_root = path.normalize(path.resolve(root));
  }
  return mutator(state);
}

export function updateState(mutator, root = repoRoot()) {
  const state = loadState(root);
  const result = mutateState(state, root, mutator);
  saveState(root, state);
  return result;
}

export function updateTrajectoryState(dir, mutator) {
  const file = path.join(dir, 'state.json');
  let state;
  try {
    state = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
    state = emptyState();
  }
  const result = mutateState(state, null, mutator);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(file, JSON.stringify(state, null, 2) + '\n');
  return result;
}

export function updateJob(jobId, fields, root = repoRoot()) {
  return updateState((state) => {
    const job = state.jobs.find((item) => item.id === jobId);
    if (job) Object.assign(job, typeof fields === 'function' ? fields(job) : fields);
    return job;
  }, root);
}

export function loadTrajectoryJobs(trajDir) {
  try {
    const state = JSON.parse(fs.readFileSync(path.join(trajDir, 'state.json'), 'utf8'));
    return Array.isArray(state?.jobs) ? state.jobs : [];
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return [];
    throw error;
  }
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

export function finishJob(jobId, bodyOrBuilder, fieldsOrBuilder, root = repoRoot()) {
  const published = updateState((state) => {
    const job = state.jobs.find((item) => item.id === jobId);
    if (!job || job.status !== 'running') return null;
    const extra =
      typeof fieldsOrBuilder === 'function' ? fieldsOrBuilder(job) : fieldsOrBuilder || {};
    const fields = { ...extra, finished_at: new Date().toISOString() };
    const preview = { ...job, ...fields };
    const body = typeof bodyOrBuilder === 'function' ? bodyOrBuilder(preview) : bodyOrBuilder;
    if (job.result_file && typeof body === 'string') {
      fs.mkdirSync(path.dirname(job.result_file), { recursive: true });
      fs.writeFileSync(job.result_file, body);
      const metadata = {
        status: preview.status,
        ...(preview.workflow ? { execution_seq: preview.workflow.execution_seq } : {}),
        ...(preview.verification ? { verification: preview.verification } : {}),
        reason: preview.reason || null,
        finished_at: fields.finished_at,
      };
      fs.writeFileSync(job.result_file + '.status.json', JSON.stringify(metadata, null, 2) + '\n');
    }
    const seq = (Number.isInteger(state.completed_seq) ? state.completed_seq : 0) + 1;
    state.completed_seq = seq;
    Object.assign(job, fields, { completed_seq: seq });
    return { ...job };
  }, root);
  return published;
}
