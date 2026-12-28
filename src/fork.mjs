import fs from 'node:fs';
import {
  die,
  parseWaitTimeoutOverride,
  pickExplicitPermission,
  readTaskPrompt,
  resolveCompositeWaitBudgetMs,
  validatePermissionsFlags,
} from './cli-args.mjs';
import { getDriver } from './drivers/index.mjs';
import { sh } from './envelope.mjs';
import { redactSensitiveText } from './guardrails.mjs';
import { buildCompactHandoffSummary } from './handoff.mjs';
import { dispatchSend } from './dispatch-service.mjs';
import { liveJobStatus, loadTrajectoryJobs, lookupJob, repoRoot } from './job-store.mjs';
import { resolveBoardWorkspace } from './sidebar-state.mjs';
import { waitForSingleJob } from './commands/lifecycle.mjs';

const WAIT_TEARDOWN_GRACE_MS = 30_000;

function failFork(status, error) {
  return { ok: false, status, body: { ok: false, error } };
}

function findTrajectoryJob(trajectoryDir, id) {
  const job = loadTrajectoryJobs(trajectoryDir).find((entry) => entry?.id === id);
  return job ? { job, root: job.cwd || null } : null;
}

function resolveForkInputs({ workspace, jobId, to, trajectoryDir = null }) {
  const id = String(jobId || '').trim();
  if (!id) return { err: failFork(400, 'Missing source job id.') };
  const found = trajectoryDir
    ? findTrajectoryJob(trajectoryDir, id)
    : lookupJob(id, repoRoot(resolveBoardWorkspace(workspace)));
  if (!found?.job) return { err: failFork(404, `Job "${id}" not found.`) };
  const prev = found.job;
  if (prev.target === 'flow') return { err: failFork(400, `Cannot fork flow job "${prev.id}".`) };
  if (liveJobStatus(prev) === 'running') {
    return { err: failFork(409, `Job "${prev.id}" is still running.`) };
  }
  const targetRaw = String(to || prev.target || '')
    .trim()
    .toLowerCase();
  if (!targetRaw) return { err: failFork(400, 'Missing target harness.') };
  let driver;
  try {
    driver = getDriver(targetRaw);
  } catch (err) {
    return { err: failFork(400, err?.message || 'Invalid target.') };
  }
  const root = found.root || prev.cwd || null;
  const targetCwd = prev.cwd || root;
  if (!targetCwd) {
    return { err: failFork(400, `Job "${prev.id}" has no recorded working directory.`) };
  }
  if (!fs.existsSync(targetCwd)) {
    return { err: failFork(400, `Working directory "${targetCwd}" no longer exists.`) };
  }
  return { driver, found: { ...found, root }, prev, targetCwd, root };
}

function resolveCommitRef(root, rawRef) {
  const ref = String(rawRef || '').trim();
  if (!ref || ref.startsWith('-')) return null;
  const res = sh('git', ['--no-optional-locks', 'rev-parse', '--verify', `${ref}^{commit}`], {
    cwd: root,
  });
  return res.code === 0 && res.out.trim() ? res.out.trim().split(/\s+/u)[0] : null;
}

/**
 * Fork prompt built from a finished job's local evidence (goal, result, `--verify` evidence and
 * git anchor). This starts a brand-new independent thread: it never claims to have copied native
 * conversation turns or rewound upstream state.
 */
export function buildForkPrompt({
  sourceJob = null,
  job = null,
  root = null,
  note = '',
  baseCommit = null,
  worktree = null,
} = {}) {
  const src = sourceJob || job;
  if (!src?.id) throw new Error('buildForkPrompt requires a source job.');
  const compact = buildCompactHandoffSummary({ job: src, root });
  const status = liveJobStatus(src);
  const lines = [
    '[braid fork — independent new thread from finished job]',
    `Source job \`${src.id}\` (target=${src.target || 'unknown'}, status=${status}, ` +
      `model=${src.model || 'default'}, effort=${src.effort || 'default'}).`,
    'This fork starts a brand-new independent thread. The source native conversation history is ' +
      'not copied or replayed; only the local evidence below is available.',
  ];
  if (src.base_head || src.end_head) {
    lines.push(`Git anchor: base_head=${src.base_head || '-'} · end_head=${src.end_head || '-'}`);
  }
  if (baseCommit) lines.push(`Worktree base commit: ${baseCommit}`);
  if (worktree) {
    const label = typeof worktree === 'string' ? worktree : 'auto';
    lines.push(`Worktree: ${label}`);
  }
  lines.push('', '## Source Job Evidence', '', compact.summary, '');
  const cleanNote = String(note || '').trim();
  lines.push(
    '## Fork Instructions',
    '',
    cleanNote
      ? redactSensitiveText(cleanNote)
      : 'Continue exploring from this source evidence in the new independent thread. ' +
          'Inspect the actual workspace and git state before relying on any claim above.'
  );
  return redactSensitiveText(lines.join('\n'));
}

export function launchForkJob({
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
  authorize = null,
  trajectoryDir = null,
  worktree = null,
  baseCommit = null,
  mirrorEnv = false,
  callerHost = null,
  callerSessionId = null,
  callerSessionTitle = null,
} = {}) {
  if (prompt !== undefined && prompt !== null && typeof prompt !== 'string') {
    return failFork(400, 'Invalid prompt: expected a string.');
  }
  if (readonly !== undefined && typeof readonly !== 'boolean') {
    return failFork(400, 'Invalid readonly: expected a boolean.');
  }
  if (
    permissions !== null &&
    permissions !== undefined &&
    permissions !== 'restricted' &&
    permissions !== 'unrestricted'
  ) {
    return failFork(400, 'Invalid permissions: expected restricted or unrestricted.');
  }
  let worktreeOpt = false;
  if (worktree === true) {
    worktreeOpt = true;
  } else if (typeof worktree === 'string') {
    const trimmed = worktree.trim();
    if (trimmed && trimmed.toLowerCase() !== 'auto') worktreeOpt = trimmed;
    else if (trimmed) worktreeOpt = true;
  } else if (worktree !== null && worktree !== undefined && worktree !== false) {
    return failFork(400, 'Invalid worktree: expected a name, auto or boolean.');
  }
  if (baseCommit !== null && baseCommit !== undefined && typeof baseCommit !== 'string') {
    return failFork(400, 'Invalid base commit: expected a string.');
  }
  const explicitBase = typeof baseCommit === 'string' ? baseCommit.trim() : '';
  const resolved = resolveForkInputs({ workspace, jobId, to, trajectoryDir });
  if (resolved.err) return resolved.err;
  const { driver, found, prev, targetCwd } = resolved;
  if (authorize && !authorize(prev))
    return failFork(409, 'Source execution changed. Refresh the task.');
  try {
    let selectedBase = null;
    if (worktreeOpt) {
      if (explicitBase) {
        selectedBase = explicitBase;
      } else {
        const anchor = prev.end_head || prev.base_head || null;
        if (!anchor) {
          return failFork(
            400,
            `Job "${prev.id}" has no end_head/base_head git anchor; ` +
              'pass --base-commit <sha|ref> to fork with --worktree.'
          );
        }
        selectedBase = resolveCommitRef(found.root || targetCwd, anchor);
        if (!selectedBase) {
          return failFork(
            400,
            `Git anchor "${anchor}" from job "${prev.id}" is not resolvable in this repository; ` +
              'pass --base-commit <sha|ref> to fork with --worktree.'
          );
        }
      }
    }
    const effectiveReadonly = readonly !== undefined ? Boolean(readonly) : Boolean(prev.readonly);
    const effectivePermissions = permissions || prev.permissions || null;
    const forkPrompt = buildForkPrompt({
      sourceJob: prev,
      root: found.root || null,
      note: prompt,
      baseCommit: selectedBase,
      worktree: worktreeOpt === true ? 'auto' : worktreeOpt || null,
    });
    const sent = dispatchSend({
      to: driver.id,
      prompt: forkPrompt,
      cwd: targetCwd,
      workspaceRoot: found.root || undefined,
      readonly: effectiveReadonly,
      restricted: effectivePermissions === 'restricted',
      unrestricted: effectivePermissions === 'unrestricted',
      explicitConfigPath,
      raw: false,
      model,
      effort,
      timeout: timeout || prev.timeout || undefined,
      worktree: worktreeOpt,
      worktreeBaseCommit: selectedBase,
      mirrorEnv: Boolean(mirrorEnv),
      verifyCmd: effectiveReadonly ? null : prev.verify_cmd || null,
      forkedFrom: prev.id,
      callerHost: callerHost || null,
      callerSessionId: callerSessionId || null,
      callerSessionTitle: callerSessionTitle || null,
    });
    const { record } = sent;
    const jobRoot = repoRoot(record.cwd || targetCwd);
    return {
      ok: true,
      status: 200,
      body: {
        ok: true,
        job_id: record.id,
        forked_from: prev.id,
        from_target: prev.target,
        target: record.target,
        thread_id: record.thread_id,
        status: record.status,
        model: record.model,
        effort: record.effort,
        ...(record.worktree_path
          ? {
              worktree_path: record.worktree_path,
              worktree_branch: record.worktree_branch,
              worktree_base_commit: record.worktree_base_commit || null,
            }
          : {}),
      },
      record,
      root: jobRoot,
      timeout: sent.timeout,
    };
  } catch (err) {
    return failFork(400, err?.message || 'Fork failed.');
  }
}

export async function cmdFork(opts) {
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
  if (!jobId) die('`fork` requires `<job-id>`');
  let note = '';
  if (opts.prompt || opts.promptFile || opts.stdin) {
    note = readTaskPrompt(opts);
  }
  const res = launchForkJob({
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
    worktree: opts.worktree,
    baseCommit: opts.baseCommit,
    mirrorEnv: Boolean(opts.mirrorEnv),
  });
  if (!res.ok) die(res.body.error || 'Fork failed');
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
  const baseSuffix = res.body.worktree_base_commit
    ? ` @ ${String(res.body.worktree_base_commit).slice(0, 10)}`
    : '';
  const wt = res.body.worktree_path
    ? `\nWorktree: ${res.body.worktree_path} ` +
      `(${res.body.worktree_branch || 'braid/worktree'}${baseSuffix})`
    : '';
  process.stdout.write(
    `Forked ${jobId} (${res.body.from_target}) -> ${res.body.job_id} (${res.body.target}) ` +
      `as an independent new thread.${wt}\n` +
      `Collect with: braid wait ${res.body.job_id}\n`
  );
}
