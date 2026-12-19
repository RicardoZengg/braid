import fs from 'node:fs';
import path from 'node:path';
import { DEFAULT_CANCEL_GRACE_MS, parseValidSendTimeout } from '../cli-args.mjs';
import { cancelJobTree, settleFlowDescendants } from '../commands/lifecycle.mjs';
import { redactSensitiveText } from '../guardrails.mjs';
import { buildFlowRecoveryHint } from '../job-diagnostics.mjs';
import {
  extractWorkspaceDeltaPaths,
  liveJobStatus,
  lookupJob,
  updateState,
} from '../job-store.mjs';
import { launchDetachedJob } from '../job-worker.mjs';
import { signalGroup } from '../process-tree.mjs';
import {
  cleanupManagedWorktree,
  createManagedWorktree,
  resolveWorktreeAnchoredCwd,
} from '../worktree.mjs';
import { jobWatchPaths, watchWait } from '../watch-wait.mjs';
import { spawnDetachedWorkerProcess } from '../worker-shared.mjs';
import {
  attachStagedFlowResumePid,
  cancelStagedWorkflowCheckpoint,
  claimStagedFlowRerun,
  claimStagedFlowResume,
  claimStagedTaskIntent,
  collectChildObservations,
  collectStageOutputs,
  ensureWorkflowCheckpoint,
  markStagedTaskRunning,
  reconcileStagedWorkflow,
  releaseStagedFlowResumeClaim,
  saveWorkflowCheckpoint,
} from './checkpoint.mjs';
import { publishFlowStage } from './runtime.mjs';
import { appendSchemaInstruction } from './schema.mjs';
import {
  effectiveStageDependencies,
  reduceStagedWorkflow,
  renderStageTaskPrompt,
  stageIsolationInfo,
  taskSlotKey,
  validateStagedWorkflowDefinition,
} from './staged.mjs';
import {
  VERIFICATION_GRACE_MS,
  finalizeCompletedTaskResults,
  processRetryableTaskOutcomes,
  resolveConfiguredSendTimeout,
} from './staged-retry.mjs';
import { recordTraceStep } from './trace.mjs';

// fs.watch on the trajectory dir drives the loop; this is only the missed-event ceiling,
// kept at the latency the old idle poll had.
const STAGE_FALLBACK_MS = 250;

// watchWait only wakes on a truthy check(): a bare fs event would spin on FSEvents replay.
// Any child transition rewrites state.json, so its mtime/size is the cheap change signal.
function stateFileSignature(job) {
  const [dir] = jobWatchPaths(job);
  if (!dir) return null;
  try {
    const stat = fs.statSync(path.join(dir, 'state.json'));
    return `${stat.mtimeMs}:${stat.size}`;
  } catch {
    return null;
  }
}

export function buildStagedSummaryMarkdown(def, wf, outputs) {
  const lines = [`# Staged Workflow Summary (${wf.phase.toUpperCase()})`, ''];
  for (const s of wf.stages) {
    let icon = '•';
    if (s.phase === 'done') icon = '✓';
    else if (s.phase === 'waiting_approval') icon = '⏸';
    else if (s.phase === 'skipped') icon = '↷';
    else if (s.phase === 'failed') icon = '✗';
    const reason = s.phase === 'skipped' && s.skipped_reason ? ` (${s.skipped_reason})` : '';
    const defIdx = def.stages.findIndex((stage) => stage.key === s.key);
    const defStage = defIdx >= 0 ? def.stages[defIdx] : null;
    const iso = defStage ? stageIsolationInfo(defStage) : { readonly: false, worktrees: [] };
    const dependsOn = Array.isArray(s.depends_on)
      ? s.depends_on
      : defIdx >= 0
        ? effectiveStageDependencies(def, defIdx)
        : [];
    const tags = [];
    if (dependsOn.length) tags.push(`after [${dependsOn.join(', ')}]`);
    if (iso.readonly) tags.push('readonly');
    if (iso.worktrees.length) tags.push(`worktree:${iso.worktrees.join(',')}`);
    if (s.phase === 'waiting_approval') tags.push('awaiting approval');
    const tagText = tags.length ? ` · ${tags.join(' · ')}` : '';
    lines.push(`- ${icon} **${s.title}** (\`${s.key}\`): ${s.phase}${reason}${tagText}`);
  }
  const recovery = Array.isArray(wf.recovered_via_fallback) ? wf.recovered_via_fallback : [];
  if (recovery.length) {
    lines.push('', '## Fallback Recovery', '');
    for (const entry of recovery) {
      lines.push(`- \`${entry.from}\` -> \`${entry.to}\`${entry.error ? `: ${entry.error}` : ''}`);
    }
  }
  const retried = [];
  for (const [slot, tState] of Object.entries(wf.tasks || {})) {
    const attempts = Array.isArray(tState?.attempts) ? tState.attempts : [];
    if (attempts.length > 1) retried.push(`- \`${slot}\`: ${attempts.length} rounds`);
  }
  if (retried.length) lines.push('', '## Retry Rounds', '', ...retried);
  if (def.parallelStages === true) {
    const branches = def.stages.filter((stage) => outputs[stage.key]);
    if (branches.length > 0) {
      lines.push(
        '',
        '## Parallel Branch Outputs',
        '',
        'Each branch produced its own output; worktrees are not auto-merged.'
      );
      for (const stage of branches) {
        lines.push('', `### ${stage.title || stage.key} (\`${stage.key}\`)`, '');
        for (const [k, v] of Object.entries(outputs[stage.key])) {
          lines.push(`#### ${k}`, '', typeof v === 'string' ? v : JSON.stringify(v, null, 2), '');
        }
      }
    }
  } else {
    const lastDone = [...def.stages].reverse().find((s) => outputs[s.key]);
    if (lastDone) {
      lines.push('', `## Latest Stage Output (\`${lastDone.key}\`)`, '');
      for (const [k, v] of Object.entries(outputs[lastDone.key])) {
        lines.push(`### ${k}`, '', typeof v === 'string' ? v : JSON.stringify(v, null, 2), '');
      }
    }
  }
  return lines.join('\n').trimEnd() + '\n';
}

function dispatchSingleStagedTask({
  flowJobId,
  def,
  item,
  spec,
  outputs,
  root,
  ctx,
  skippedStages = null,
  expectedSeq = null,
}) {
  const sIdx = def.stages.findIndex((s) => s.key === item.stageKey);
  const prevKey = sIdx > 0 ? def.stages[sIdx - 1].key : null;
  const claimed = claimStagedTaskIntent(
    flowJobId,
    item.stageKey,
    item.task.key,
    item.task.target,
    root,
    { expectedSeq }
  );
  if (claimed.stale) return { dispatched: false, stale: true };
  if (!claimed.claimed) return { dispatched: false, stale: false };
  let prompt = renderStageTaskPrompt(item.task, spec.prompt, outputs, prevKey, skippedStages);
  if (item.task.schema) prompt = appendSchemaInstruction(prompt, item.task.schema);
  const fallback = resolveConfiguredSendTimeout(root, spec.explicit_config_path || null);
  const timeout = parseValidSendTimeout(item.task.timeout || fallback);
  publishFlowStage(ctx, {
    phase: `stage:${item.stageKey}`,
    stepLabel: `${item.stageKey}/${item.task.key}`,
    status: 'running',
  });
  let taskCwd = spec.cwd;
  let worktreeMeta = null;
  if (item.task.worktree) {
    const explicitName =
      typeof item.task.worktree === 'string' &&
      item.task.worktree.trim() &&
      item.task.worktree !== 'auto'
        ? item.task.worktree
        : null;
    const wtName =
      explicitName ||
      (def.parallelStages === true
        ? `${flowJobId}-${item.stageKey}-${item.task.key}`
        : `${flowJobId}-${item.task.key}`);
    worktreeMeta = createManagedWorktree(root, {
      name: wtName,
      mirrorEnv: Boolean(item.task.mirrorEnv),
    });
    taskCwd = resolveWorktreeAnchoredCwd(spec.cwd, root, worktreeMeta.path).cwd;
  }
  let rec;
  try {
    rec = launchDetachedJob({
      jobId: claimed.jobId,
      target: item.task.target,
      prompt,
      readonly: item.task.readonly,
      permissions: spec.permissions || null,
      explicitConfigPath: spec.explicit_config_path || null,
      model: item.task.model || undefined,
      effort: item.task.effort || undefined,
      timeout,
      worktreeMeta,
      verifyCmd: item.task.verify || null,
      flowMeta: {
        flowId: flowJobId,
        parentJobId: flowJobId,
        flowStage: item.stageKey,
        flowRole: item.task.key,
        workflowTask: { flow_id: flowJobId, stage_key: item.stageKey, task_key: item.task.key },
        ownerPid: ctx?.ownerPid || process.pid,
        ownerIdentity: ctx?.ownerIdentity || null,
      },
      cwd: taskCwd,
    });
  } catch (err) {
    // Validation/binary failures must not leak the worktree we just created.
    if (worktreeMeta) {
      try {
        cleanupManagedWorktree(root, worktreeMeta.path, { force: true });
      } catch {}
    }
    throw err;
  }
  const marked = markStagedTaskRunning(flowJobId, item.stageKey, item.task.key, rec.id, root, {
    expectedSeq,
  });
  if (marked?.stale) return { dispatched: false, stale: true };
  return { dispatched: true, stale: false };
}

function evidenceExcerpt(value, limit = 240) {
  // Redact before slicing: a secret straddling the cap would otherwise leak its raw prefix.
  const text = redactSensitiveText(typeof value === 'string' ? value : JSON.stringify(value ?? ''))
    .replace(/\s+/gu, ' ')
    .trim();
  return text.length > limit ? text.slice(0, limit - 1) + '…' : text;
}

function approvalEvidence(flowJobId, def, wf, root, waitingStageKey = wf.waiting_stage) {
  const waitingIndex = wf.stages.findIndex((stage) => stage.key === waitingStageKey);
  const previous = wf.stages
    .slice(0, Math.max(0, waitingIndex))
    .reverse()
    .find((stage) => stage.phase === 'done');
  if (!previous) return 'Prior stage evidence: no completed stage.\n';
  const observations = collectChildObservations(flowJobId, root);
  const outputs = collectStageOutputs(def, { ...wf, _flowId: flowJobId }, root);
  const stage = def.stages.find((entry) => entry.key === previous.key);
  const files = new Set();
  const tasks = stage.tasks.map((task) => {
    const slot = taskSlotKey(stage.key, task.key);
    const observation = observations[slot];
    const job = observation?.job;
    for (const file of extractWorkspaceDeltaPaths(job)) files.add(file);
    const verification = job?.verification;
    const verify = verification
      ? `; --verify ${verification.ok ? 'PASS' : 'FAIL'}: ${evidenceExcerpt(verification.command)}`
      : '';
    return (
      `- ${task.key}: ${observation?.status || wf.tasks[slot]?.phase || 'unknown'}; ` +
      `${job?.target || task.target}/${job?.model || task.model || 'default'}${verify}\n` +
      `  Output: ${evidenceExcerpt(outputs[stage.key]?.[task.key])}`
    );
  });
  const taskText = tasks.join('\n');
  const changed = [...files].filter(Boolean);
  // 审批证据会写进 flow 结果和 UI，先脱敏再拼装。
  return redactSensitiveText(
    `Prior stage: ${evidenceExcerpt(previous.title)} (${previous.key})\n` +
      (taskText.length > 4000
        ? taskText.slice(0, 4000) + '\n[Task evidence truncated]'
        : taskText) +
      '\nChanged files: ' +
      (changed
        .slice(0, 15)
        .map((file) => evidenceExcerpt(file, 160))
        .join(', ') || 'none recorded') +
      (changed.length > 15 ? ` (+${changed.length - 15} more)` : '') +
      '\n'
  );
}

function handleTerminalWorkflowPhase(flowJobId, def, wf, root, ctx) {
  if (wf.phase === 'waiting_approval') {
    const waitingKeys =
      Array.isArray(wf.waiting_stages) && wf.waiting_stages.length > 0
        ? wf.waiting_stages
        : wf.waiting_stage
          ? [wf.waiting_stage]
          : [];
    for (const key of waitingKeys) {
      publishFlowStage(ctx, {
        phase: `waiting_approval:${key}`,
        stepLabel: `approve:${key}`,
        status: 'attention',
      });
    }
    const primary = waitingKeys[0] || wf.waiting_stage;
    const text = waitingKeys
      .map(
        (key) =>
          `Workflow ${flowJobId} paused before stage "${key}" awaiting approval.\n` +
          approvalEvidence(flowJobId, def, wf, root, key) +
          `Approve & resume: braid flow approve ${flowJobId} ${key}\n`
      )
      .join('');
    return {
      kind: 'staged_waiting_approval',
      stageKey: primary,
      waitingStages: waitingKeys,
      text,
    };
  }
  if (wf.phase === 'done') {
    const outputs = collectStageOutputs(def, { ...wf, _flowId: flowJobId }, root);
    return { kind: 'staged_done', text: buildStagedSummaryMarkdown(def, wf, outputs), outputs };
  }
  if (wf.phase === 'failed' || wf.phase === 'attention') {
    throw Object.assign(new Error(wf.error || `Staged workflow ended in "${wf.phase}".`), {
      reason: wf.phase === 'attention' ? 'attention' : 'stage_failed',
    });
  }
  return null;
}

export async function runStagedWorkflow({
  flowJobId,
  job,
  spec,
  rawWorkflow,
  root,
  signal,
  trace,
  ctx,
}) {
  const def = validateStagedWorkflowDefinition(spec.workflow_definition || rawWorkflow);
  let wf = ensureWorkflowCheckpoint(flowJobId, def, job.spec_file, root);
  wf = reconcileStagedWorkflow(flowJobId, root) || wf;
  // The generation this worker owns; a resume that bumps it means this run is superseded.
  const expectedSeq = Number(wf.execution_seq) || 1;
  let savedWf = JSON.stringify(wf);
  let verificationDeadline = Infinity;
  const retryGrace = new Map();
  const cancelRequested = new Set();

  while (true) {
    if (signal?.aborted) {
      throw Object.assign(new Error('Flow execution canceled.'), { reason: 'canceled' });
    }
    // Reload persisted approvals (e.g. a parallel stage approved while siblings are running) and
    // abort immediately if a newer generation superseded this worker.
    const diskWf = lookupJob(flowJobId, root)?.job?.workflow;
    if (diskWf) {
      if ((Number(diskWf.execution_seq) || 1) !== expectedSeq) {
        return { kind: 'staged_superseded' };
      }
      for (const diskStage of diskWf.stages || []) {
        if (!diskStage?.approved_at) continue;
        const inMemStage = (wf.stages || []).find((s) => s.key === diskStage.key);
        if (!inMemStage || inMemStage.approved_at) continue;
        inMemStage.approved_at = diskStage.approved_at;
        inMemStage.approved_via = diskStage.approved_via ?? inMemStage.approved_via;
        if (inMemStage.phase === 'waiting_approval') inMemStage.phase = 'pending';
      }
    }
    const rawObs = collectChildObservations(flowJobId, root);
    const observations = await finalizeCompletedTaskResults(
      flowJobId,
      def,
      wf,
      rawObs,
      root,
      trace,
      { spec, signal, ctx }
    );
    const retryOutcome = processRetryableTaskOutcomes(
      flowJobId,
      def,
      wf,
      rawObs,
      observations,
      root,
      trace,
      { spec, ctx, expectedSeq, graceMap: retryGrace }
    );
    if (retryOutcome?.superseded) return { kind: 'staged_superseded' };
    // Only pay the artifact reads when a stage actually gates on `when.match`.
    let matchedStageOutputs;
    if (def.stages.some((s) => s.when?.match)) {
      const observedWf = { ...wf, _flowId: flowJobId, tasks: { ...wf.tasks } };
      for (const [slot, o] of Object.entries(observations)) {
        const tState = observedWf.tasks[slot];
        if (o?.status === 'done' && tState && tState.phase !== 'done') {
          observedWf.tasks[slot] = {
            ...tState,
            phase: 'done',
            result_ref: o.result_ref || tState.result_ref,
          };
        }
      }
      matchedStageOutputs = collectStageOutputs(def, observedWf, root);
    }
    const reduced = reduceStagedWorkflow(def, wf, observations, {
      verificationExpired: Date.now() >= verificationDeadline,
      ...(matchedStageOutputs ? { stageOutputs: matchedStageOutputs } : {}),
    });
    verificationDeadline = reduced.waitingForVerification
      ? Math.min(verificationDeadline, Date.now() + VERIFICATION_GRACE_MS)
      : Infinity;
    wf = reduced.next;
    // 等待期间工作流不变时不要再整文件写 state.json。
    if (JSON.stringify(wf) !== savedWf) {
      if (saveWorkflowCheckpoint(flowJobId, wf, root, { expectedSeq })?.stale) {
        // A newer generation owns the record now: leave it untouched and exit without a trace.
        return { kind: 'staged_superseded' };
      }
      savedWf = JSON.stringify(wf);
    }

    const enteredApprovals = Array.isArray(reduced.enteredApprovals)
      ? reduced.enteredApprovals
      : reduced.enteredApproval
        ? [reduced.enteredApproval]
        : [];
    for (const key of enteredApprovals) {
      publishFlowStage(ctx, {
        phase: `waiting_approval:${key}`,
        stepLabel: `approve:${key}`,
        status: 'attention',
      });
    }
    for (const jobId of Array.isArray(reduced.cancelJobIds) ? reduced.cancelJobIds : []) {
      if (!jobId || cancelRequested.has(jobId)) continue;
      const childRoot = lookupJob(jobId, root)?.root || root;
      let cancelRes = null;
      try {
        cancelRes = cancelJobTree(jobId, childRoot);
      } catch {}
      if (!cancelRes?.notFound) cancelRequested.add(jobId);
    }

    if (reduced.gateBlocked) {
      const g = reduced.gateBlocked;
      const recovery = buildFlowRecoveryHint({ ...job, reason: 'blocked', workflow: wf });
      if (trace) {
        recordTraceStep(trace, {
          stage: g.stage,
          role: g.task,
          target: g.target,
          status: 'error',
          jobId: g.job_id,
          finishedAt: new Date().toISOString(),
          summary: wf.error,
        });
      }
      return {
        kind: 'staged_blocked',
        blocked: true,
        stageKey: g.gate_stage,
        text: `${wf.error}\n${recovery.note}\n${recovery.continue || recovery.rerun}`,
        evidence: g,
      };
    }

    const settled = handleTerminalWorkflowPhase(flowJobId, def, wf, root, ctx);
    if (settled) return settled;

    if (reduced.toDispatch.length > 0) {
      const outputs = collectStageOutputs(def, { ...wf, _flowId: flowJobId }, root);
      const skippedStages = new Set(
        (wf.stages || []).filter((s) => s.phase === 'skipped').map((s) => s.key)
      );
      for (const item of reduced.toDispatch) {
        const dispatchRes = dispatchSingleStagedTask({
          flowJobId,
          def,
          item,
          spec,
          outputs,
          root,
          ctx,
          skippedStages,
          expectedSeq,
        });
        if (dispatchRes.stale) return { kind: 'staged_superseded' };
        if (dispatchRes.dispatched) {
          wf = collectCurrentWorkflow(flowJobId, root) || wf;
          savedWf = JSON.stringify(wf);
        }
      }
    }

    const waitedFrom = stateFileSignature(job);
    await watchWait({
      paths: jobWatchPaths(job),
      signal,
      deadline: verificationDeadline,
      fallbackMs: STAGE_FALLBACK_MS,
      check: () => stateFileSignature(job) !== waitedFrom,
    });
  }
}

function collectCurrentWorkflow(flowId, root) {
  return lookupJob(flowId, root)?.job?.workflow || null;
}

/**
 * Cancel a staged flow checkpoint and cascade-cancel every live child branch. Bumping
 * `execution_seq` first makes any in-flight supervisor write stale so a late worker cannot
 * clobber the canceled record.
 */
export async function cancelStagedFlowRun(
  flowId,
  workspaceRoot,
  { graceMs = DEFAULT_CANCEL_GRACE_MS } = {}
) {
  const found = lookupJob(flowId, workspaceRoot);
  if (!found?.job) {
    return { ok: false, notFound: true, error: `Flow job "${flowId}" not found.` };
  }
  const targetRoot = found.root;
  const canceled = cancelStagedWorkflowCheckpoint(flowId, targetRoot);
  if (!canceled.ok || canceled.notFound) return canceled;
  const activeIds = Array.isArray(canceled.child_job_ids) ? canceled.child_job_ids : [];
  if (!canceled.was_running && activeIds.length === 0) return canceled;
  try {
    cancelJobTree(flowId, targetRoot);
  } catch {}
  const settled = await settleFlowDescendants(flowId, targetRoot, graceMs);
  if (canceled.was_running) {
    const deadline = Date.now() + graceMs;
    while (Date.now() < deadline) {
      const current = lookupJob(flowId, targetRoot)?.job;
      if (!current || liveJobStatus(current) !== 'running') break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    // If the worker exited superseded after the seq bump, settle the row as canceled.
    updateState((state) => {
      const current = (state.jobs || []).find((j) => j.id === flowId);
      if (!current) return;
      if (liveJobStatus(current) !== 'running' && current.status === 'running') {
        current.status = 'canceled';
        current.reason = 'canceled';
        current.finished_at = new Date().toISOString();
      }
    }, targetRoot);
  }
  return { ...canceled, settled };
}

function spawnClaimedFlowWorker(flowId, targetRoot, claim, spawnWorker, extra = {}) {
  const job = claim.job;
  if (job.result_file) {
    try {
      fs.unlinkSync(`${job.result_file}.status.json`);
    } catch {}
  }
  // A stale cancel marker would make the new worker abort on its first poll.
  if (job.spec_file) {
    try {
      fs.unlinkSync(`${job.spec_file}.cancel`);
    } catch {}
  }
  let child;
  try {
    child = spawnWorker(flowId, job.cwd || targetRoot, job.log_file, '_flow_worker');
  } catch (err) {
    const error = err?.message || 'failed to spawn flow worker';
    releaseStagedFlowResumeClaim(flowId, targetRoot, {
      claimToken: claim.claim_token,
      executionSeq: claim.execution_seq,
      error,
    });
    return { ok: false, error };
  }
  const attached = attachStagedFlowResumePid(flowId, targetRoot, {
    claimToken: claim.claim_token,
    executionSeq: claim.execution_seq,
    pid: child.pid,
  });
  // A newer generation took over during the spawn: drop the extra child, never adopt its PID.
  if (attached.stale) {
    try {
      signalGroup(child.pid, 'SIGTERM');
    } catch {}
    return { ok: true, flow_id: flowId, status: 'running', already_running: true };
  }
  return { ok: true, flow_id: flowId, status: 'running', pid: child.pid, ...extra };
}

export function resumeStagedFlowWorker(
  flowId,
  workspaceRoot,
  { approveStageKey = null, approvedVia = 'ui', spawnWorker = spawnDetachedWorkerProcess } = {}
) {
  const found = lookupJob(flowId, workspaceRoot);
  if (!found?.job) return { ok: false, error: `Flow job "${flowId}" not found.` };
  const targetRoot = found.root;
  // Claim before spawning: a second resume sees the claim and never starts a parent worker.
  const claim = claimStagedFlowResume(flowId, targetRoot, { approveStageKey, approvedVia });
  if (!claim.ok) return claim;
  if (claim.claimed !== true) {
    return {
      ok: true,
      flow_id: flowId,
      status: 'running',
      already_running: true,
      approved_stage: claim.approved_stage,
      ...(claim.already_approved ? { already_approved: true } : {}),
    };
  }
  return spawnClaimedFlowWorker(flowId, targetRoot, claim, spawnWorker, {
    approved_stage: claim.approved_stage,
  });
}

/** Rerun a staged flow from `fromStageKey`, resetting only that stage and its downstream slice. */
export function rerunStagedFlowWorker(
  flowId,
  workspaceRoot,
  { fromStageKey, spawnWorker = spawnDetachedWorkerProcess } = {}
) {
  const found = lookupJob(flowId, workspaceRoot);
  if (!found?.job) return { ok: false, error: `Flow job "${flowId}" not found.` };
  const targetRoot = found.root;
  let spec;
  try {
    spec = JSON.parse(fs.readFileSync(found.job.spec_file, 'utf8'));
  } catch (err) {
    return { ok: false, error: `Cannot read flow spec for "${flowId}": ${err?.message || err}` };
  }
  if (!spec.workflow_definition) {
    return { ok: false, error: `Flow job "${flowId}" has no frozen workflow definition to rerun.` };
  }
  let def;
  try {
    def = validateStagedWorkflowDefinition(spec.workflow_definition);
  } catch (err) {
    return { ok: false, error: err?.why || err?.message || 'Invalid workflow definition.' };
  }
  const claim = claimStagedFlowRerun(flowId, targetRoot, { fromStageKey, def });
  if (!claim.ok) return claim;
  return spawnClaimedFlowWorker(flowId, targetRoot, claim, spawnWorker, {
    execution_seq: claim.execution_seq,
    from_stage: claim.from_stage,
    reset_stages: claim.reset_stages,
    preserved_stages: claim.preserved_stages,
  });
}
