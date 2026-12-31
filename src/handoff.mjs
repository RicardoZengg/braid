import fs from 'node:fs';
import path from 'node:path';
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
  extractWorkspaceDeltaPaths,
  jobLaunchContinuity,
  liveJobStatus,
  loadTrajectoryJobs,
  lookupJob,
  readFinalStatusMeta,
  repoRoot,
  stripWorkspaceDeltaPrefix,
} from './job-store.mjs';
import { launchDetachedJob } from './job-worker.mjs';
import { invokeNativeReadonlyQuery, resolveCoreBackend } from './native-core.mjs';
import { excerpt } from './observation.mjs';
import { readTextRetry } from './state-lock.mjs';
import { resolveBoardWorkspace } from './sidebar-state.mjs';
import { waitForSingleJob } from './commands/lifecycle.mjs';
import { splitPromptEnvelope, stripMarkdownPreview } from './board-cache.mjs';
import { redactSensitiveText } from './guardrails.mjs';

const MAX_ORIG_PROMPT_BYTES = 2048;
const MAX_PREV_RESULT_BYTES = 4096;
const MAX_DIFF_STAT_BYTES = 2048;
const MAX_HANDOFF_NOTE_BYTES = 4096;
const WAIT_TEARDOWN_GRACE_MS = 30_000;
const COMPACT_HANDOFF_MAX_BYTES = 2048;
const COMPACT_HANDOFF_TEXT_CAP = 2000;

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

function clipUtf8(raw, maxBytes) {
  const text = String(raw ?? '');
  const limit = Math.max(0, Math.floor(maxBytes));
  if (limit === 0) return '';
  if (Buffer.byteLength(text, 'utf8') <= limit) return text;
  const ellipsis = '…';
  const ellipsisBytes = Buffer.byteLength(ellipsis, 'utf8');
  if (limit <= ellipsisBytes) {
    let clipped = '';
    let used = 0;
    for (const char of text) {
      const size = Buffer.byteLength(char, 'utf8');
      if (used + size > limit) break;
      clipped += char;
      used += size;
    }
    return clipped;
  }
  const budget = limit - ellipsisBytes;
  let clipped = '';
  let used = 0;
  for (const char of text) {
    const size = Buffer.byteLength(char, 'utf8');
    if (used + size > budget) break;
    clipped += char;
    used += size;
  }
  return clipped ? `${clipped}${ellipsis}` : '';
}

function compactRedact(raw) {
  return redactSensitiveText(String(raw ?? ''));
}

function compactVerification(job) {
  const verification = job?.verification;
  if (!verification) {
    const configured = String(job?.verify_cmd || '').trim();
    return configured
      ? `NOT RUN — ${clipUtf8(compactRedact(configured), 120)}`
      : 'NOT RUN (not configured)';
  }
  const status = verification.ok ? 'PASS' : verification.timed_out ? 'FAIL (timeout)' : 'FAIL';
  const command = String(verification.command || job?.verify_cmd || '').trim();
  const exit =
    !verification.timed_out && verification.exit_code != null
      ? ` (exit ${verification.exit_code})`
      : '';
  return command
    ? `${status} — ${clipUtf8(compactRedact(command), 120)}${exit}`
    : `${status}${exit}`;
}

function compactGoal(job) {
  const prompt = readSpecPrompt(job);
  const raw = prompt || String(job?.prompt_preview || job?.prompt || '');
  if (!raw.trim()) return '';
  const { clean } = splitPromptEnvelope(raw);
  return compactRedact(stripMarkdownPreview(clean || raw))
    .replace(/\s+/gu, ' ')
    .trim();
}

function compactConclusion(job, root) {
  const file = job?.result_file
    ? path.isAbsolute(job.result_file) || !root
      ? job.result_file
      : path.join(root, job.result_file)
    : '';
  if (!file || !fs.existsSync(file)) return '';
  try {
    const raw = stripDeliverableFooter(readTextRetry(file).slice(0, 65536)).trim();
    return compactRedact(stripMarkdownPreview(raw)).replace(/\s+/gu, ' ').trim();
  } catch {
    return '';
  }
}

function compactChangedFiles(job) {
  const files = [];
  const add = (entry) => {
    const clean = compactRedact(entry)
      .replace(/[\r\n\t]+/gu, ' ')
      .trim();
    if (clean && !files.includes(clean)) files.push(clean);
  };
  const normalized = extractWorkspaceDeltaPaths(job);
  if (normalized.length) {
    for (const file of normalized) add(file);
    return files;
  }
  if (Array.isArray(job?.workspace_delta)) {
    for (const entry of job.workspace_delta) {
      add(typeof entry === 'string' ? stripWorkspaceDeltaPrefix(entry) : entry?.path || '');
    }
  }
  return files;
}

function compactRisks(job, status) {
  const parts = [];
  const reason = String(job?.reason || '').trim();
  if (reason) parts.push(`reason=${clipUtf8(compactRedact(reason), 100)}`);
  const certainty = String(job?.failure_certainty || '').trim();
  if (certainty) parts.push(`certainty=${clipUtf8(compactRedact(certainty), 60)}`);
  if (job?.warnings) parts.push('warnings=yes');
  if (job?.verification && !job.verification.ok) parts.push('verification failed');
  if (!job?.verification) parts.push('verification not run');
  if (
    !reason &&
    (status === 'error' || status === 'crashed' || status === 'attention' || status === 'canceled')
  ) {
    parts.push(`status=${status}`);
  }
  return parts.join('; ');
}

/**
 * A redacted handoff summary bounded to `maxBytes` (default 2 KiB). The mandatory block (job
 * metadata + verification + risks + next command) is never trimmed; goal / conclusion / changed
 * files are trimmed first until the strict UTF-8 byte cap holds.
 */
export function buildCompactHandoffSummary({ job, root = null, maxBytes = 2048 } = {}) {
  const limit =
    Number.isFinite(Number(maxBytes)) && Number(maxBytes) > 0
      ? Math.floor(Number(maxBytes))
      : COMPACT_HANDOFF_MAX_BYTES;
  const status = liveJobStatus(job);
  if (resolveCoreBackend() !== 'js' && job?.id && job.target && job.status && limit > 0) {
    const row = {
      job: Object.fromEntries(Object.entries(job).filter(([, value]) => value !== undefined)),
      inspection: { status },
      spec: { prompt: compactGoal(job) },
      result: compactConclusion(job, root),
    };
    row.job.workspace_delta = compactChangedFiles(job);
    if (job.workflow) row.final = readFinalStatusMeta(job);
    const result = invokeNativeReadonlyQuery('query.handoff', { row, limit });
    if (result) {
      const summary = clipUtf8(compactRedact(result.summary), limit);
      return { ...result, summary, bytes: Buffer.byteLength(summary) };
    }
  }
  const id = compactRedact(job?.id || 'unknown');
  const target = clipUtf8(compactRedact(job?.target || 'unknown'), 40);
  const model = clipUtf8(compactRedact(job?.model || 'default'), 80);
  const effort = clipUtf8(compactRedact(job?.effort || 'default'), 40);
  const header = [
    `# Handoff Summary: ${clipUtf8(id, 120)}`,
    `Target: ${target} · Model: ${model} · Effort: ${effort} · Status: ${status}`,
  ];
  const branch = String(job?.branch || job?.worktree_branch || '').trim();
  const worktree = String(job?.worktree_name || job?.worktree_path || '').trim();
  const placement = [];
  if (branch) placement.push(`Branch: ${clipUtf8(compactRedact(branch), 100)}`);
  if (worktree) placement.push(`Worktree: ${clipUtf8(compactRedact(worktree), 100)}`);
  if (placement.length) header.push(placement.join(' · '));
  const verificationLine = `Verification: ${compactVerification(job)}`;
  const risks = compactRisks(job, status);
  const riskLine = risks ? `Risks: ${risks}` : '';
  const idHint = clipUtf8(id, 120);
  const nextLine = `Next: braid continue --id ${idHint} | braid handoff ${idHint} --to <target>`;
  const goal = compactGoal(job);
  const conclusion = compactConclusion(job, root);
  const files = compactChangedFiles(job);
  const goalBytes = Buffer.byteLength(goal, 'utf8');
  const conclusionBytes = Buffer.byteLength(conclusion, 'utf8');
  const fileLines = files.map((file) => `- ${clipUtf8(file, 120)}`);
  const fileBytes = Buffer.byteLength(fileLines.join('\n'), 'utf8');

  const renderFiles = (budget) => {
    if (!files.length || budget <= 0) return '';
    const shown = [];
    let used = 0;
    for (let i = 0; i < files.length; i += 1) {
      const remaining = files.length - i - 1;
      const line = `${shown.length ? '\n' : ''}${fileLines[i]}`;
      const suffix = remaining > 0 ? `\n(+${remaining} more)` : '';
      if (used + Buffer.byteLength(line, 'utf8') + Buffer.byteLength(suffix, 'utf8') > budget) {
        break;
      }
      shown.push(fileLines[i]);
      used += Buffer.byteLength(line, 'utf8');
    }
    if (!shown.length) {
      const marker = `(+${files.length} more)`;
      return Buffer.byteLength(marker, 'utf8') <= budget ? marker : '';
    }
    const remaining = files.length - shown.length;
    return remaining > 0 ? `${shown.join('\n')}\n(+${remaining} more)` : shown.join('\n');
  };

  const render = (goalCap, conclusionCap, fileBudget) => {
    const lines = [...header, verificationLine];
    if (riskLine) lines.push(riskLine);
    const goalText = goalCap > 0 ? clipUtf8(goal, goalCap) : '';
    if (goalText) lines.push(`Goal: ${goalText}`);
    if (fileBudget > 0 && files.length) {
      const rendered = renderFiles(fileBudget);
      if (rendered) lines.push(`Changed files (${files.length}):\n${rendered}`);
    }
    const conclusionText = conclusionCap > 0 ? clipUtf8(conclusion, conclusionCap) : '';
    if (conclusionText) lines.push(`Conclusion: ${conclusionText}`);
    lines.push(nextLine);
    return redactSensitiveText(lines.join('\n'));
  };

  let goalCap = Math.min(goalBytes, COMPACT_HANDOFF_TEXT_CAP);
  let conclusionCap = Math.min(conclusionBytes, COMPACT_HANDOFF_TEXT_CAP);
  let fileBudget = Math.min(fileBytes, COMPACT_HANDOFF_TEXT_CAP);
  let truncated = goalBytes > goalCap || conclusionBytes > conclusionCap || fileBytes > fileBudget;
  let summary = render(goalCap, conclusionCap, fileBudget);
  let guard = 0;
  while (Buffer.byteLength(summary, 'utf8') > limit && guard < 80) {
    guard += 1;
    truncated = true;
    if (goalCap >= conclusionCap && goalCap >= fileBudget && goalCap > 0) {
      goalCap = Math.floor(goalCap / 2);
    } else if (conclusionCap >= fileBudget && conclusionCap > 0) {
      conclusionCap = Math.floor(conclusionCap / 2);
    } else if (fileBudget > 0) {
      fileBudget = Math.floor(fileBudget / 2);
    } else {
      break;
    }
    summary = render(goalCap, conclusionCap, fileBudget);
  }
  if (Buffer.byteLength(summary, 'utf8') > limit) {
    // Even the mandatory block is over an extremely small caller-supplied cap: keep the header,
    // verification status and resume hint as far left as possible and clip the rest.
    const minimal = [`# Handoff Summary: ${clipUtf8(id, 80)}`, verificationLine, riskLine, nextLine]
      .filter(Boolean)
      .join('\n');
    summary = clipUtf8(minimal, limit);
    truncated = true;
  }
  return {
    ok: true,
    summary,
    bytes: Buffer.byteLength(summary, 'utf8'),
    truncated,
  };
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
  authorize = null,
  trajectoryDir = null,
} = {}) {
  const resolved = resolveHandoffInputs({ workspace, jobId, to, trajectoryDir });
  if (resolved.err) return resolved.err;
  const { driver, found, prev, targetCwd } = resolved;
  if (authorize && !authorize(prev))
    return failHandoff(409, 'Source execution changed. Refresh the task.');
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
