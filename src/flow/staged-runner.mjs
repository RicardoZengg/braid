import fs from 'node:fs';
import path from 'node:path';
import { DEFAULT_SEND_TIMEOUT, parseValidSendTimeout } from '../cli-args.mjs';
import { loadEffectiveConfig } from '../config.mjs';
import { stripDeliverableFooter } from '../envelope.mjs';
import { redactSensitiveText } from '../guardrails.mjs';
import { buildFlowRecoveryHint } from '../job-diagnostics.mjs';
import { extractWorkspaceDeltaPaths, liveJobStatus, lookupJob } from '../job-store.mjs';
import { launchDetachedJob } from '../job-worker.mjs';
import { buildCompactHandoffSummary } from '../handoff.mjs';
import { signalGroup } from '../process-tree.mjs';
import {
  cleanupManagedWorktree,
  createManagedWorktree,
  resolveWorktreeAnchoredCwd,
} from '../worktree.mjs';
import { readTextRetry } from '../state-lock.mjs';
import { formatVerificationFooter } from '../verify-runner.mjs';
import { jobWatchPaths, watchWait } from '../watch-wait.mjs';
import { spawnDetachedWorkerProcess } from '../worker-shared.mjs';
import {
  attachStagedFlowResumePid,
  claimStagedFlowRerun,
  claimStagedTaskRetry,
  claimStagedFlowResume,
  claimStagedTaskIntent,
  collectChildObservations,
  ensureWorkflowCheckpoint,
  markStagedTaskRunning,
  readStagedOutput,
  readVerifiedStageResult,
  recordStagedTaskStop,
  reconcileStagedWorkflow,
  releaseStagedFlowResumeClaim,
  resolvePlaceholders,
  saveWorkflowCheckpoint,
  writeVerifiedStageResult,
} from './checkpoint.mjs';
import { publishFlowStage, readFinishedTurnText } from './runtime.mjs';
import {
  appendSchemaInstruction,
  buildSchemaRepairPrompt,
  extractStructuredJson,
  validateJsonSchema,
} from './schema.mjs';
import {
  evaluateTaskRetryDecision,
  readTrustedContextPercent,
  reduceStagedWorkflow,
  renderStageTaskPrompt,
  taskSlotKey,
  validateStagedWorkflowDefinition,
} from './staged.mjs';
import { recordTraceStep } from './trace.mjs';

// fs.watch on the trajectory dir drives the loop; this is only the missed-event ceiling,
// kept at the latency the old idle poll had.
const STAGE_FALLBACK_MS = 250;
// 子任务先发布 .status.json，再把验证结果写入 state.json。
const VERIFICATION_GRACE_MS = 2000;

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

function collectStageOutputs(def, wf, root) {
  const outputs = {};
  const obs = collectChildObservations(wf._flowId || '', root);
  for (const stage of def.stages) {
    const sObj = {};
    let hasAny = false;
    for (const t of stage.tasks) {
      const slot = taskSlotKey(stage.key, t.key);
      const tState = wf.tasks[slot];
      if (!tState || tState.phase !== 'done') continue;
      hasAny = true;
      if (tState.result_ref) {
        sObj[t.key] = readVerifiedStageResult(tState.result_ref);
      } else if (obs[slot]?.job?.result_file && fs.existsSync(obs[slot].job.result_file)) {
        sObj[t.key] = stripDeliverableFooter(readTextRetry(obs[slot].job.result_file));
        const verification = formatVerificationFooter(obs[slot].job.verification);
        // workspace delta 截断会连带移除验证页脚；后续评审仍需真实验证证据。
        if (verification && !sObj[t.key].includes(verification)) sObj[t.key] += verification;
      } else {
        // No artifact survived the pause: consume whatever was re-injected via setStagedOutput.
        const stagedOutput = `${wf._flowId || 'flow'}.${slot.replace('/', '.')}`;
        const staged = readStagedOutput({ workspace: root, stagedOutput });
        sObj[t.key] = staged === null ? '' : resolvePlaceholders(staged, { stages: outputs });
      }
    }
    if (hasAny) outputs[stage.key] = sObj;
  }
  return outputs;
}

const REPAIR_POLL_MS = 80;
const REPAIR_OVERHEAD_MS = 60_000;
const SCHEMA_REPAIR_ROLE = ':schema-repair';

function waitForJob(jobId, root, signal, timeoutMs) {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + timeoutMs;
    const tick = () => {
      if (signal?.aborted) {
        reject(Object.assign(new Error('Flow execution canceled.'), { reason: 'canceled' }));
        return;
      }
      const found = lookupJob(jobId, root);
      const job = found?.job || null;
      const status = job ? liveJobStatus(job) : 'crashed';
      if (job && ['done', 'error', 'crashed', 'canceled', 'attention'].includes(status)) {
        resolve({ status, job });
      } else if (Date.now() > deadline) {
        resolve({ status: 'attention', job });
      } else {
        setTimeout(tick, REPAIR_POLL_MS);
      }
    };
    tick();
  });
}

// Spec §3.2 item 2: at most ONE bounded .continue() repair, only with a resumable conversation.
function launchRepairJob(flowId, stageKey, taskDef, o, failedCheck, context) {
  const spec = context.spec || {};
  return launchDetachedJob({
    target: taskDef.target,
    prompt: buildSchemaRepairPrompt(taskDef.schema, failedCheck.errors),
    readonly: taskDef.readonly,
    permissions: spec.permissions || null,
    explicitConfigPath: spec.explicit_config_path || null,
    model: o.job.model || taskDef.model || undefined,
    effort: o.job.effort || taskDef.effort || undefined,
    timeout: o.job.timeout || undefined,
    prior: o.job,
    conversationId: o.job.conversation_id,
    continuedFrom: o.job.id,
    flowMeta: {
      flowId,
      parentJobId: flowId,
      flowStage: stageKey,
      flowRole: `${taskDef.key}${SCHEMA_REPAIR_ROLE}`,
      workflowTask: { flow_id: flowId, stage_key: stageKey, task_key: taskDef.key },
      ownerPid: context.ctx?.ownerPid || process.pid,
      ownerIdentity: context.ctx?.ownerIdentity || null,
    },
    cwd: o.job.cwd || spec.cwd || undefined,
  });
}

async function repairSchemaOnce(flowId, stageKey, taskDef, o, failedCheck, root, context) {
  const tState = context.wf?.tasks?.[context.slot];
  if (!o.job.conversation_id || !tState || tState.schema_repair_attempted) return null;
  tState.schema_repair_attempted = true;
  const repairJob = launchRepairJob(flowId, stageKey, taskDef, o, failedCheck, context);
  const spec = context.spec || {};
  const timeoutMs =
    parseValidSendTimeout(o.job.timeout || spec.timeout || resolveConfiguredSendTimeout(root)) +
    REPAIR_OVERHEAD_MS;
  const { status, job } = await waitForJob(repairJob.id, root, context.signal, timeoutMs);
  if (status !== 'done' || !job) {
    return { check: { ok: false, errors: [`self-repair job ${status}`] }, jobId: repairJob.id };
  }
  const parsed = extractStructuredJson(readFinishedTurnText(job, 'done').cleanText);
  return {
    check: parsed.ok
      ? validateJsonSchema(parsed.value, taskDef.schema)
      : { ok: false, errors: ['no valid JSON found in repair response'] },
    value: parsed.value,
    jobId: repairJob.id,
  };
}

async function verifyAndRecordTaskCompletion(
  flowId,
  stageKey,
  taskDef,
  o,
  entry,
  root,
  trace,
  context
) {
  let evidenceJobId = o.job.id;
  if (taskDef.schema) {
    const parsed = extractStructuredJson(readFinishedTurnText(o.job, 'done').cleanText);
    let check = parsed.ok
      ? validateJsonSchema(parsed.value, taskDef.schema)
      : { ok: false, errors: ['no valid JSON found in response'] };
    let value = parsed.value;
    if (!check.ok) {
      const repaired = await repairSchemaOnce(flowId, stageKey, taskDef, o, check, root, context);
      if (repaired) {
        check = repaired.check;
        value = repaired.value;
        evidenceJobId = repaired.jobId;
      }
    }
    if (!check.ok) {
      const suffix = evidenceJobId === o.job.id ? '' : ' after self-repair';
      entry.status = 'failed';
      entry.error =
        `Schema validation failed${suffix} (stage ${stageKey} task ${taskDef.key} ` +
        `job ${evidenceJobId}): ${check.errors.join('; ')}`;
    } else {
      entry.result_ref = writeVerifiedStageResult(flowId, stageKey, taskDef.key, value, root);
    }
  }
  if (trace) {
    const tState = context.wf?.tasks?.[context.slot];
    const priorRounds = Array.isArray(tState?.attempts) ? tState.attempts.length : 0;
    const round = taskDef.retry ? Math.max(1, Number(tState?.round) || priorRounds + 1) : undefined;
    recordTraceStep(trace, {
      stage: stageKey,
      role: taskDef.key,
      target: tState?.active_target || taskDef.target,
      model: o.job.model || taskDef.model,
      status: entry.status === 'done' ? 'done' : 'error',
      jobId: evidenceJobId,
      startedAt: o.job.started_at,
      finishedAt: o.job.finished_at || new Date().toISOString(),
      ...(round !== undefined ? { round } : {}),
      ...(tState?.retry_mode ? { retryMode: tState.retry_mode } : {}),
      summary: entry.status === 'done' ? '' : entry.error,
    });
  }
}

async function finalizeCompletedTaskResults(flowId, def, wf, rawObs, root, trace, context = {}) {
  const enriched = {};
  for (const stage of def.stages) {
    for (const taskDef of stage.tasks) {
      const slot = taskSlotKey(stage.key, taskDef.key);
      const o = rawObs[slot];
      if (!o) continue;
      const entry = {
        job_id: o.job.id,
        status: o.status,
        error: o.error,
        result_ref: o.result_ref,
        verification: o.job?.verification || null,
      };
      const awaitingRetryVerdict =
        Boolean(taskDef.retry && taskDef.retry.maxRounds > 1 && taskDef.verify) &&
        o.status === 'done' &&
        (!o.job?.verification || o.job.verification.ok === false);
      if (
        !awaitingRetryVerdict &&
        o.status === 'done' &&
        !o.result_ref &&
        wf.tasks[slot]?.phase !== 'done'
      ) {
        await verifyAndRecordTaskCompletion(flowId, stage.key, taskDef, o, entry, root, trace, {
          ...context,
          wf,
          slot,
        });
      }
      enriched[slot] = entry;
    }
  }
  return enriched;
}

function redactedExcerpt(value, limit = 600) {
  const text = redactSensitiveText(typeof value === 'string' ? value : JSON.stringify(value ?? ''))
    .replace(/\s+/gu, ' ')
    .trim();
  return text.length > limit ? text.slice(0, limit - 1) + '…' : text;
}

function buildContinueRetryPrompt(taskDef, decision, prevJob) {
  const failure =
    redactedExcerpt(prevJob.verification?.stdout_tail || prevJob.verification?.error || '') ||
    redactedExcerpt(prevJob.reason || prevJob.error || '');
  const verifyLine = taskDef.verify ? ` \`${taskDef.verify}\`` : '';
  return [
    `[braid retry round ${decision.next_round}/${taskDef.retry.maxRounds}]`,
    `The previous attempt (${prevJob.id}) failed` +
      `${taskDef.verify ? ` verification${verifyLine}` : ''}.`,
    failure ? `Failure excerpt: ${failure}` : '',
    'Fix the underlying problem, then make sure the verification command passes.',
  ]
    .filter(Boolean)
    .join('\n');
}

function buildHandoffRetryPrompt(
  taskDef,
  decision,
  prevJob,
  root,
  def,
  wf,
  flowJobId,
  spec,
  stage
) {
  const compact = buildCompactHandoffSummary({ job: prevJob, root, maxBytes: 2048 });
  const outputs = collectStageOutputs(def, { ...wf, _flowId: flowJobId }, root);
  const sIdx = def.stages.findIndex((s) => s.key === stage.key);
  const prevStageKey = sIdx > 0 ? def.stages[sIdx - 1].key : null;
  const skippedStages = new Set(
    (wf.stages || []).filter((s) => s.phase === 'skipped').map((s) => s.key)
  );
  let goal = renderStageTaskPrompt(
    taskDef,
    spec.prompt || '',
    outputs,
    prevStageKey,
    skippedStages
  );
  if (taskDef.schema) goal = appendSchemaInstruction(goal, taskDef.schema);
  const failure =
    decision.attempt.error ||
    redactedExcerpt(prevJob.verification?.stdout_tail || prevJob.reason || '');
  return [
    `[braid retry round ${decision.next_round}/${taskDef.retry.maxRounds}] (handoff)`,
    compact.summary,
    failure ? `## Failure Details\n${failure}` : '',
    '## Original Goal',
    goal,
  ]
    .filter(Boolean)
    .join('\n\n');
}

function launchRetryJob({
  flowJobId,
  stage,
  taskDef,
  decision,
  claim,
  prevJob,
  root,
  spec,
  ctx,
  def,
  wf,
}) {
  const flowMeta = {
    flowId: flowJobId,
    parentJobId: flowJobId,
    flowStage: stage.key,
    flowRole: `${taskDef.key}:r${decision.next_round}`,
    workflowTask: { flow_id: flowJobId, stage_key: stage.key, task_key: taskDef.key },
    ownerPid: ctx?.ownerPid || process.pid,
    ownerIdentity: ctx?.ownerIdentity || null,
  };
  const worktreeMeta = prevJob.worktree_path
    ? {
        path: prevJob.worktree_path,
        branch: prevJob.worktree_branch || null,
        name: prevJob.worktree_name || null,
      }
    : null;
  const common = {
    jobId: claim.jobId,
    readonly: taskDef.readonly,
    permissions: spec.permissions || null,
    explicitConfigPath: spec.explicit_config_path || null,
    model: decision.target === taskDef.target ? taskDef.model || undefined : undefined,
    effort: taskDef.effort || undefined,
    timeout: parseValidSendTimeout(taskDef.timeout),
    worktreeMeta,
    verifyCmd: taskDef.verify || null,
    flowMeta,
    cwd: prevJob.cwd || spec.cwd || undefined,
  };
  if (decision.mode === 'continue') {
    launchDetachedJob({
      ...common,
      target: taskDef.target,
      prompt: buildContinueRetryPrompt(taskDef, decision, prevJob),
      prior: prevJob,
      conversationId: prevJob.conversation_id,
      continuedFrom: prevJob.id,
    });
  } else {
    launchDetachedJob({
      ...common,
      target: decision.target,
      handedOffFrom: prevJob.id,
      prompt: buildHandoffRetryPrompt(
        taskDef,
        decision,
        prevJob,
        root,
        def,
        wf,
        flowJobId,
        spec,
        stage
      ),
    });
  }
}

function appendAttempt(attempts, attempt) {
  if (attempt && !(attempt.job_id && attempts.some((a) => a?.job_id === attempt.job_id))) {
    attempts.push(attempt);
  }
}

/**
 * Advance declarative bounded loops for this reducer tick: retry failed rounds, stop when the
 * policy says so, and preserve every round's evidence. Mutates the in-memory snapshot (which the
 * caller persists) and returns `{ superseded }` when a newer resume took over.
 */
function processRetryableTaskOutcomes(
  flowJobId,
  def,
  wf,
  rawObs,
  enrichedObs,
  root,
  trace,
  { spec = {}, ctx = null, expectedSeq = null, graceMap = new Map() } = {}
) {
  for (const stage of def.stages) {
    for (const taskDef of stage.tasks) {
      if (!taskDef.retry) continue;
      const slot = taskSlotKey(stage.key, taskDef.key);
      const obs = rawObs[slot];
      const tState = wf.tasks?.[slot];
      if (!obs?.job || !tState) continue;

      const graceKey = `${flowJobId}:${slot}:${obs.job_id || ''}`;
      // A done task whose verification evidence has not landed yet is not settled: wait out the
      // grace window instead of treating the missing evidence as a pass.
      if (obs.status === 'done' && taskDef.verify && !obs.job.verification) {
        const since = graceMap.get(graceKey);
        if (since === undefined) graceMap.set(graceKey, Date.now());
        if (Date.now() - (since ?? Date.now()) < VERIFICATION_GRACE_MS) {
          delete enrichedObs[slot];
          continue;
        }
        graceMap.delete(graceKey);
      } else {
        graceMap.delete(graceKey);
      }

      const attempts = Array.isArray(tState.attempts) ? tState.attempts : [];
      if (obs.job_id && attempts.some((a) => a?.job_id === obs.job_id)) continue;
      if (tState.phase === 'done' || tState.phase === 'failed') continue;

      const verifyFailed =
        obs.status === 'done' && Boolean(taskDef.verify) && obs.job.verification?.ok === false;
      const taskFailed = ['error', 'crashed', 'attention', 'canceled'].includes(obs.status);
      const succeeded =
        obs.status === 'done' && (!taskDef.verify || obs.job.verification?.ok === true);

      if (succeeded) {
        // Keep the winning round on record so every round's evidence survives.
        const round = Math.max(1, Number(tState.round) || attempts.length + 1);
        tState.attempts = attempts;
        attempts.push({
          round,
          job_id: obs.job_id || tState.job_id || null,
          target: obs.target || tState.active_target || taskDef.target,
          mode: tState.retry_mode || 'initial',
          status: obs.status,
          verify_ok: obs.job.verification ? Boolean(obs.job.verification.ok) : null,
          error_sig: null,
          error: null,
          finished_at: obs.finished_at || new Date().toISOString(),
        });
        continue;
      }
      if (!verifyFailed && !taskFailed) continue;

      const contextPercent = readTrustedContextPercent(obs.job, obs.progress);
      const enrichedForRetry = {
        ...obs,
        status: obs.status,
        error: obs.error,
        verification: obs.job.verification || null,
      };
      const decision = evaluateTaskRetryDecision(taskDef, tState, enrichedForRetry, {
        contextPercent,
      });
      if (!decision) continue;

      if (decision.action === 'stop') {
        recordTraceStep(trace, {
          stage: stage.key,
          role: taskDef.key,
          target: decision.attempt.target,
          model: obs.job.model || taskDef.model || null,
          status: 'error',
          jobId: decision.attempt.job_id,
          startedAt: obs.job.started_at,
          finishedAt: decision.attempt.finished_at,
          round: decision.attempt.round,
          summary: `${decision.stop_reason}: ${decision.attempt.error || ''}`.trim(),
        });
        const recorded = recordStagedTaskStop(
          flowJobId,
          stage.key,
          taskDef.key,
          {
            expectedSeq,
            attempt: decision.attempt,
            stopReason: decision.stop_reason,
            error: decision.attempt.error || decision.stop_reason,
          },
          root
        );
        if (recorded?.stale) return { superseded: true };
        enrichedObs[slot] = {
          ...(enrichedObs[slot] || {}),
          status: 'failed',
          error: decision.attempt.error || decision.stop_reason,
          verification: obs.job.verification || null,
        };
        // Mirror the stop into the snapshot the reducer clones so the stage fails cleanly.
        tState.attempts = attempts;
        appendAttempt(attempts, decision.attempt);
        tState.stop_reason = decision.stop_reason;
        tState.phase = 'failed';
        tState.error = decision.attempt.error || decision.stop_reason;
        continue;
      }

      recordTraceStep(trace, {
        stage: stage.key,
        role: taskDef.key,
        target: decision.attempt.target,
        model: obs.job.model || taskDef.model || null,
        status: 'error',
        jobId: decision.attempt.job_id,
        startedAt: obs.job.started_at,
        finishedAt: decision.attempt.finished_at,
        round: decision.attempt.round,
        retryMode: decision.mode,
        summary: `${decision.reason}: ${decision.attempt.error || ''}`.trim(),
      });
      const claim = claimStagedTaskRetry(
        flowJobId,
        stage.key,
        taskDef.key,
        decision.target,
        {
          expectedSeq,
          round: decision.next_round,
          mode: decision.mode,
          previousAttempt: decision.attempt,
        },
        root
      );
      if (claim?.stale) return { superseded: true };
      if (!claim?.claimed) continue;
      launchRetryJob({
        flowJobId,
        stage,
        taskDef,
        decision,
        claim,
        prevJob: obs.job,
        root,
        spec,
        ctx,
        def,
        wf,
      });
      markStagedTaskRunning(flowJobId, stage.key, taskDef.key, claim.jobId, root);
      delete enrichedObs[slot];
      // Mirror the claim into the snapshot so the reducer sees the freshly started round.
      tState.attempts = attempts;
      appendAttempt(attempts, decision.attempt);
      tState.phase = 'running';
      tState.job_id = claim.jobId;
      tState.round = decision.next_round;
      tState.retry_mode = decision.mode;
      tState.active_target = decision.target;
      tState.error = null;
      tState.result_ref = null;
      tState.verification = null;
    }
  }
  return null;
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
    lines.push(`- ${icon} **${s.title}** (\`${s.key}\`): ${s.phase}${reason}`);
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
  const lastDone = [...def.stages].reverse().find((s) => outputs[s.key]);
  if (lastDone) {
    lines.push('', `## Latest Stage Output (\`${lastDone.key}\`)`, '');
    for (const [k, v] of Object.entries(outputs[lastDone.key])) {
      lines.push(`### ${k}`, '', typeof v === 'string' ? v : JSON.stringify(v, null, 2), '');
    }
  }
  return lines.join('\n').trimEnd() + '\n';
}

function resolveConfiguredSendTimeout(root, explicitConfigPath) {
  try {
    const cfg = loadEffectiveConfig({ workspaceRoot: root, explicitConfigPath }).config;
    if (cfg?.timeouts?.send) return cfg.timeouts.send;
  } catch {}
  return DEFAULT_SEND_TIMEOUT;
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
    const wtName =
      typeof item.task.worktree === 'string' ? item.task.worktree : `${flowJobId}-${item.task.key}`;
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
  markStagedTaskRunning(flowJobId, item.stageKey, item.task.key, rec.id, root);
  return { dispatched: true, stale: false };
}

function evidenceExcerpt(value, limit = 240) {
  // Redact before slicing: a secret straddling the cap would otherwise leak its raw prefix.
  const text = redactSensitiveText(typeof value === 'string' ? value : JSON.stringify(value ?? ''))
    .replace(/\s+/gu, ' ')
    .trim();
  return text.length > limit ? text.slice(0, limit - 1) + '…' : text;
}

function approvalEvidence(flowJobId, def, wf, root) {
  const waitingIndex = wf.stages.findIndex((stage) => stage.key === wf.waiting_stage);
  const previous = wf.stages
    .slice(0, waitingIndex)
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
    publishFlowStage(ctx, {
      phase: `waiting_approval:${wf.waiting_stage}`,
      stepLabel: `approve:${wf.waiting_stage}`,
      status: 'attention',
    });
    return {
      kind: 'staged_waiting_approval',
      stageKey: wf.waiting_stage,
      text:
        `Workflow ${flowJobId} paused before stage "${wf.waiting_stage}" awaiting approval.\n` +
        approvalEvidence(flowJobId, def, wf, root) +
        `Approve & resume: braid flow approve ${flowJobId} ${wf.waiting_stage}\n`,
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

  while (true) {
    if (signal?.aborted) {
      throw Object.assign(new Error('Flow execution canceled.'), { reason: 'canceled' });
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
  if (!attached.stale) {
    return {
      ok: true,
      flow_id: flowId,
      status: 'running',
      pid: child.pid,
      approved_stage: claim.approved_stage,
    };
  }
  try {
    signalGroup(child.pid, 'SIGTERM');
  } catch {}
  return { ok: true, flow_id: flowId, status: 'running', already_running: true };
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
  const job = claim.job;
  if (job.result_file) {
    try {
      fs.unlinkSync(`${job.result_file}.status.json`);
    } catch {}
  }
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
  if (attached.stale) {
    try {
      signalGroup(child.pid, 'SIGTERM');
    } catch {}
    return { ok: true, flow_id: flowId, status: 'running', already_running: true };
  }
  return {
    ok: true,
    flow_id: flowId,
    status: 'running',
    pid: child.pid,
    execution_seq: claim.execution_seq,
    from_stage: claim.from_stage,
    reset_stages: claim.reset_stages,
    preserved_stages: claim.preserved_stages,
  };
}
