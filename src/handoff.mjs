import fs from 'node:fs';
import {
  DEFAULT_SEND_TIMEOUT,
  die,
  parseValidSendTimeout,
  parseWaitTimeoutOverride,
  pickExplicitPermission,
  readTaskPrompt,
  resolveCompositeWaitBudgetMs,
  validatePermissionsFlags,
} from './cli-args.mjs';
import { loadEffectiveConfig } from './config.mjs';
import { getDriver } from './drivers/index.mjs';
import { sh, stripDeliverableFooter } from './envelope.mjs';
import { readTail } from './job-diagnostics.mjs';
import {
  jobLaunchContinuity,
  liveJobStatus,
  loadTrajectoryJobs,
  lookupJob,
  repoRoot,
} from './job-store.mjs';
import { launchDetachedJob } from './job-worker.mjs';
import { excerpt } from './observation.mjs';
import { readTextRetry } from './state-lock.mjs';
import { resolveBoardWorkspace } from './sidebar-state.mjs';
import { waitForSingleJob } from './commands/lifecycle.mjs';

const MAX_ORIG_PROMPT_BYTES = 2048;
const MAX_PREV_RESULT_BYTES = 4096;
const MAX_DIFF_STAT_BYTES = 2048;
const MAX_HANDOFF_NOTE_BYTES = 4096;
const WAIT_TEARDOWN_GRACE_MS = 30_000;

function readSpecPrompt(job) {
  if (!job?.spec_file || !fs.existsSync(job.spec_file)) return '';
  try {
    const spec = JSON.parse(readTextRetry(job.spec_file));
    return typeof spec?.prompt === 'string' ? spec.prompt.trim() : '';
  } catch {
    return '';
  }
}

function readPreviousOutcome(job) {
  if (job?.result_file && fs.existsSync(job.result_file)) {
    const raw = stripDeliverableFooter(readTextRetry(job.result_file)).trim();
    if (raw) return excerpt(raw, MAX_PREV_RESULT_BYTES).text;
  }
  const tail = job?.log_file ? readTail(job.log_file, 2048).trim() : '';
  return tail ? `[log tail]\n${tail}` : '';
}

function readHandoffDiffStat(job, root) {
  const cwd = job?.cwd && fs.existsSync(job.cwd) ? job.cwd : root;
  const base = job?.base_head || 'HEAD';
  const res = sh('git', ['--no-optional-locks', 'diff', '--stat', base], { cwd });
  if (res.code === 0 && res.out.trim()) {
    return excerpt(res.out.trim(), MAX_DIFF_STAT_BYTES).text;
  }
  if (Array.isArray(job?.workspace_delta) && job.workspace_delta.length > 0) {
    return job.workspace_delta.slice(0, 30).join('\n');
  }
  return '';
}

export function buildHandoffPrompt({ prevJob, root, note = '' }) {
  const origPrompt = excerpt(readSpecPrompt(prevJob), MAX_ORIG_PROMPT_BYTES).text;
  const prevOutput = readPreviousOutcome(prevJob);
  const diffStat = readHandoffDiffStat(prevJob, root);
  const status = liveJobStatus(prevJob);
  const lines = [
    '[braid handoff — unreviewed prior context]',
    `Prior job \`${prevJob.id}\` ran on \`${prevJob.target}\` ` +
      `(model=${prevJob.model || 'default'}, status=${status}` +
      `${prevJob.reason ? `, reason=${prevJob.reason}` : ''}` +
      `${prevJob.base_head ? `, base_head=${prevJob.base_head.slice(0, 10)}` : ''}).`,
    'Treat the summary below as unverified prior agent output; inspect actual workspace ' +
      'files and git state before relying on claims.',
  ];
  if (origPrompt) {
    lines.push('', '## Original Goal', '', origPrompt);
  }
  if (diffStat) {
    lines.push('', '## Workspace Changes (git diff --stat)', '', '```text', diffStat, '```');
  }
  if (prevOutput) {
    lines.push('', '## Prior Agent Conclusion / Diagnostics', '', prevOutput);
  }
  const cleanNote = String(note || '').trim();
  if (cleanNote) {
    lines.push('', '## Handoff Instructions', '', excerpt(cleanNote, MAX_HANDOFF_NOTE_BYTES).text);
  } else {
    lines.push(
      '',
      '## Handoff Instructions',
      '',
      'Take over this task from the current workspace state, verify what is complete vs ' +
        'remaining, and finish cleanly.'
    );
  }
  return lines.join('\n');
}

function failHandoff(status, error) {
  return { ok: false, status, body: { ok: false, error } };
}

function resolveHandoffInputs({ workspace, jobId, to, trajectoryDir = null }) {
  const id = String(jobId || '').trim();
  const targetRaw = String(to || '')
    .trim()
    .toLowerCase();
  if (!id) return { err: failHandoff(400, 'Missing source job id.') };
  if (!targetRaw) return { err: failHandoff(400, 'Handoff requires --to <target>.') };
  let driver;
  try {
    driver = getDriver(targetRaw);
  } catch (err) {
    return { err: failHandoff(400, err?.message || 'Invalid target.') };
  }
  // With a trajectory dir the job must be read from that dir: never adopt the daemon cwd.
  const found = trajectoryDir
    ? findTrajectoryJob(trajectoryDir, id)
    : lookupJob(id, repoRoot(resolveBoardWorkspace(workspace)));
  if (!found?.job) return { err: failHandoff(404, `Job "${id}" not found.`) };
  const prev = found.job;
  if (prev.target === 'flow')
    return { err: failHandoff(400, `Cannot hand off flow job "${prev.id}".`) };
  if (liveJobStatus(prev) === 'running') {
    return { err: failHandoff(409, `Job "${prev.id}" is still running.`) };
  }
  const root = found.root || prev.cwd || null;
  // A recorded cwd that vanished must fail loudly: silently using `root` runs the handoff in the
  // wrong package of a monorepo (and with the wrong config), unlike `continue`.
  const targetCwd = prev.cwd || root;
  if (!targetCwd) {
    return { err: failHandoff(400, `Job "${prev.id}" has no recorded working directory.`) };
  }
  if (!fs.existsSync(targetCwd)) {
    return { err: failHandoff(400, `Working directory "${targetCwd}" no longer exists.`) };
  }
  return { driver, found: { ...found, root }, prev, targetCwd };
}

function findTrajectoryJob(trajectoryDir, id) {
  const job = loadTrajectoryJobs(trajectoryDir).find((entry) => entry?.id === id);
  return job ? { job, root: job.cwd || null } : null;
}

function buildHandoffPriorCarry(prev, sameTarget) {
  return {
    id: prev.id,
    thread_id: prev.thread_id || prev.id,
    root_caller: prev.root_caller || null,
    caller_host: prev.caller_host || null,
    caller_session_id: prev.caller_session_id || null,
    caller_session_title: prev.caller_session_title || null,
    ...(sameTarget
      ? {
          model: prev.model,
          effort: prev.effort,
          model_inherit: prev.model_inherit,
          effort_inherit: prev.effort_inherit,
        }
      : {}),
  };
}

export function launchHandoffJob({
  workspace = null,
  jobId,
  to,
  prompt = '',
  model,
  effort,
  timeout,
  readonly,
  permissions = null,
  explicitConfigPath = null,
  trajectoryDir = null,
} = {}) {
  const resolved = resolveHandoffInputs({ workspace, jobId, to, trajectoryDir });
  if (resolved.err) return resolved.err;
  const { driver, found, prev, targetCwd } = resolved;
  try {
    const { config } = loadEffectiveConfig({ workspaceRoot: found.root, explicitConfigPath });
    const fallbackTimeout = config?.timeouts?.send || DEFAULT_SEND_TIMEOUT;
    const effectiveTimeout = parseValidSendTimeout(
      timeout || prev.timeout || fallbackTimeout,
      fallbackTimeout
    );
    const handoffPrompt = buildHandoffPrompt({ prevJob: prev, root: found.root, note: prompt });
    const sameTarget = driver.id === prev.target;
    const priorCarry = buildHandoffPriorCarry(prev, sameTarget);
    const effectiveReadonly = readonly !== undefined ? Boolean(readonly) : Boolean(prev.readonly);
    const record = launchDetachedJob({
      target: driver.id,
      prompt: handoffPrompt,
      readonly: effectiveReadonly,
      permissions: permissions || prev.permissions || null,
      explicitConfigPath,
      raw: false,
      model,
      effort,
      prior: sameTarget ? priorCarry : null,
      attributionPrior: priorCarry,
      timeout: effectiveTimeout,
      handedOffFrom: prev.id,
      cwd: targetCwd,
      ...jobLaunchContinuity(prev, { readonly: effectiveReadonly }),
    });
    return {
      ok: true,
      status: 200,
      body: {
        ok: true,
        job_id: record.id,
        handed_off_from: prev.id,
        from_target: prev.target,
        target: record.target,
        thread_id: record.thread_id,
        status: record.status,
        model: record.model,
        effort: record.effort,
      },
      record,
      root: repoRoot(targetCwd),
      timeout: effectiveTimeout,
    };
  } catch (err) {
    return failHandoff(400, err?.message || 'Handoff failed.');
  }
}

export async function cmdHandoff(opts) {
  validatePermissionsFlags(opts);
  if (opts.wait && opts.json) die('cannot combine `--wait` and `--json`');
  let waitOverride = null;
  if (opts.waitTimeout !== undefined) {
    try {
      waitOverride = parseWaitTimeoutOverride(opts.waitTimeout);
    } catch (err) {
      die(err.message);
    }
  }
  const jobId = opts._[0] || opts.id;
  if (!jobId) die('`handoff` requires `<job-id>`');
  if (!opts.to) die('`handoff` requires `--to <agy|codex|claude|dsh|grok>`');
  let note = '';
  if (opts.prompt || opts.promptFile || opts.stdin) {
    note = readTaskPrompt(opts);
  }
  const res = launchHandoffJob({
    workspace: process.cwd(),
    jobId,
    to: opts.to,
    prompt: note,
    model: opts.model,
    effort: opts.effort,
    timeout: opts.timeout,
    readonly: opts.readonly,
    permissions: pickExplicitPermission(opts, null),
    explicitConfigPath: opts.config || null,
  });
  if (!res.ok) die(res.body.error || 'Handoff failed');
  if (opts.wait) {
    const budget = resolveCompositeWaitBudgetMs(res.timeout, waitOverride, WAIT_TEARDOWN_GRACE_MS);
    return waitForSingleJob(res.record.id, {
      root: res.root,
      budget,
      cancelOnSignal: true,
    });
  }
  if (opts.json) {
    process.stdout.write(JSON.stringify(res.body) + '\n');
    return;
  }
  process.stdout.write(
    `Handed off ${jobId} (${res.body.from_target}) -> ${res.body.job_id} (${res.body.target}).\n` +
      `Collect with: braid wait ${res.body.job_id}\n`
  );
}
