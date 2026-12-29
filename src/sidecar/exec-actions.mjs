import fs from 'node:fs';
import { DEFAULT_SEND_TIMEOUT, parseValidSendTimeout } from '../cli-args.mjs';
import { loadEffectiveConfig } from '../config.mjs';
import { resolveDshSessionIsolation } from '../drivers/dsh-protocol.mjs';
import {
  jobLaunchContinuity,
  liveJobStatus,
  loadTrajectoryJobs,
  lookupJob,
  repoRoot,
} from '../job-store.mjs';
import { matchingLaunchSpec, recoveryRevision } from '../recovery.mjs';
import { launchDetachedJob } from '../job-worker.mjs';
import { resolveBoardWorkspace } from '../sidebar-state.mjs';

export const MAX_CONTROL_PROMPT_BYTES = 32 * 1024;

function resolveTimeoutWithDefault(rawTimeout, fallbackTimeout, workspaceRoot) {
  let defaultSend = DEFAULT_SEND_TIMEOUT;
  try {
    const cfg = loadEffectiveConfig({ workspaceRoot }).config;
    if (cfg?.timeouts?.send) defaultSend = cfg.timeouts.send;
  } catch {}
  return parseValidSendTimeout(rawTimeout || fallbackTimeout || defaultSend, defaultSend);
}

function resolveRunnableCwd(prev, jobRoot, specCwd = null) {
  const candidate = prev.cwd || specCwd || jobRoot;
  if (!candidate || !fs.existsSync(candidate)) {
    return { ok: false, error: `Recorded working directory "${candidate}" no longer exists.` };
  }
  return { ok: true, cwd: candidate };
}

function failAction(status, error) {
  return { ok: false, status, body: { ok: false, error } };
}

function findTrajectoryJob(trajectoryDir, id) {
  const job = loadTrajectoryJobs(trajectoryDir).find((entry) => entry?.id === id);
  return job ? { job, root: job.cwd || null } : null;
}

function resolveStoppedTargetJob(workspace, payload, verb, trajectoryDir = null) {
  const jobId = String(payload.id || payload.jobId || '').trim();
  const capVerb = verb[0].toUpperCase() + verb.slice(1);
  if (!jobId) return { err: failAction(400, `${capVerb} requires a job id.`) };
  let found;
  if (trajectoryDir) {
    // The job must be read from the pinned trajectory dir; never adopt the daemon cwd.
    found = findTrajectoryJob(trajectoryDir, jobId);
  } else {
    const ws = resolveBoardWorkspace(workspace || process.cwd());
    found = lookupJob(jobId, repoRoot(ws));
  }
  if (!found?.job) return { err: failAction(404, `Job "${jobId}" not found.`) };
  const prev = found.job;
  if (
    payload.recoveryRevision &&
    (recoveryRevision(prev) !== payload.recoveryRevision ||
      (prev.readonly && payload.readonly === false))
  )
    return { err: failAction(409, 'Source execution or permissions changed.') };
  if (trajectoryDir && !prev.cwd && !workspace) {
    return { err: failAction(400, `Job "${prev.id}" has no recorded workspace.`) };
  }
  if (prev.target === 'flow')
    return { err: failAction(400, `Cannot ${verb} flow job "${prev.id}".`) };
  if (liveJobStatus(prev) === 'running') {
    return { err: failAction(409, `Job "${prev.id}" is still running.`) };
  }
  return { found, prev };
}

function buildRestartControlPrior(prev, spec) {
  return {
    ...spec,
    id: prev.id,
    thread_id: prev.thread_id || spec.thread_id || prev.id,
    root_caller: prev.root_caller || spec.root_caller || null,
    caller_host: prev.caller_host || spec.caller_host || null,
    caller_session_id: prev.caller_session_id || spec.caller_session_id || null,
    caller_session_title: prev.caller_session_title || spec.caller_session_title || null,
  };
}

export function continueJobFromControl({ workspace, trajectoryDir = null, payload = {} } = {}) {
  const prompt = String(payload.prompt || '').trim();
  if (!prompt) return failAction(400, 'Continue requires a non-empty prompt.');
  if (Buffer.byteLength(prompt, 'utf8') > MAX_CONTROL_PROMPT_BYTES) {
    return failAction(400, 'Continue prompt exceeds 32 KiB limit.');
  }
  const resolved = resolveStoppedTargetJob(workspace, payload, 'continue', trajectoryDir);
  if (resolved.err) return resolved.err;
  const { found, prev } = resolved;
  if (!prev.conversation_id) {
    return failAction(400, `Job "${prev.id}" has no conversation_id to continue.`);
  }
  const cwdRes = resolveRunnableCwd(prev, found.root);
  if (!cwdRes.ok) return failAction(400, cwdRes.error);
  try {
    const timeout = resolveTimeoutWithDefault(payload.timeout, prev.timeout, found.root);
    const readonly =
      payload.readonly !== undefined ? Boolean(payload.readonly) : Boolean(prev.readonly);
    const record = launchDetachedJob({
      target: prev.target,
      prompt,
      readonly,
      permissions: prev.permissions || null,
      raw: Boolean(prev.raw),
      model: payload.model || undefined,
      effort: payload.effort || undefined,
      prior: prev,
      ...(prev.target === 'dsh' && {
        dshSessionIsolated: resolveDshSessionIsolation({
          workspace: found.root,
          conversationId: prev.conversation_id,
          isolateSessions: prev.dsh_session_isolated,
        }),
      }),
      timeout,
      conversationId: prev.conversation_id,
      continuedFrom: prev.id,
      followupSource: prev,
      cwd: cwdRes.cwd,
      ...jobLaunchContinuity(prev, { readonly }),
    });
    return {
      ok: true,
      status: 200,
      body: {
        ok: true,
        job_id: record.id,
        continued_from: prev.id,
        conversation_id: record.conversation_id,
        target: record.target,
        status: record.status,
      },
    };
  } catch (err) {
    return failAction(400, err?.message || 'Continue failed.');
  }
}

export function restartJobFromControl({ workspace, trajectoryDir = null, payload = {} } = {}) {
  const resolved = resolveStoppedTargetJob(workspace, payload, 'restart', trajectoryDir);
  if (resolved.err) return resolved.err;
  const { found, prev } = resolved;
  if (!prev.spec_file || !fs.existsSync(prev.spec_file)) {
    return failAction(400, `Job "${prev.id}" has no stored spec_file.`);
  }
  try {
    const spec = JSON.parse(fs.readFileSync(prev.spec_file, 'utf8'));
    if (payload.recoveryRevision && !matchingLaunchSpec(prev, spec))
      return failAction(409, 'Stored launch specification changed.');
    const cwdRes = resolveRunnableCwd(prev, found.root, spec.cwd);
    if (!cwdRes.ok) return failAction(400, cwdRes.error);
    const timeout = resolveTimeoutWithDefault(payload.timeout, spec.timeout, found.root);
    const readonly = Boolean(spec.readonly);
    const record = launchDetachedJob({
      target: spec.target,
      prompt: spec.prompt,
      readonly,
      permissions: spec.permissions || null,
      raw: Boolean(spec.raw),
      model: payload.model || undefined,
      effort: payload.effort || undefined,
      prior: buildRestartControlPrior(prev, spec),
      timeout,
      restartedFrom: prev.id,
      followupSource: prev,
      cwd: cwdRes.cwd,
      ...jobLaunchContinuity(spec, { readonly }),
    });
    return {
      ok: true,
      status: 200,
      body: {
        ok: true,
        job_id: record.id,
        restarted_from: prev.id,
        target: record.target,
        status: record.status,
      },
    };
  } catch (err) {
    return failAction(400, err?.message || 'Restart failed.');
  }
}
