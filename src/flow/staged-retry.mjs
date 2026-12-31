import { DEFAULT_SEND_TIMEOUT, parseValidSendTimeout, resolveWaitBudgetMs } from '../cli-args.mjs';
import { loadEffectiveConfig } from '../config.mjs';
import { redactSensitiveText } from '../guardrails.mjs';
import { inspectJob, lookupJob, settledInState } from '../job-store.mjs';
import { launchDetachedJob } from '../job-worker.mjs';
import { buildCompactHandoffSummary } from '../handoff.mjs';
import {
  createWaitProbe,
  DEFAULT_WAIT_IDENTITY_RECHECK_MS,
  jobWatchPaths,
  watchWait,
} from '../watch-wait.mjs';
import {
  claimStagedTaskRetry,
  collectStageOutputs,
  markStagedTaskRunning,
  recordStagedTaskStop,
  writeVerifiedStageResult,
} from './checkpoint.mjs';
import { readFinishedTurnText } from './runtime.mjs';
import {
  appendSchemaInstruction,
  buildSchemaRepairPrompt,
  extractStructuredJson,
  validateJsonSchema,
} from './schema.mjs';
import {
  evaluateTaskRetryDecision,
  readTrustedContextPercent,
  renderStageTaskPrompt,
  taskSlotKey,
} from './staged.mjs';
import { recordTraceStep } from './trace.mjs';

const REPAIR_FALLBACK_MS = 200;
const REPAIR_OVERHEAD_MS = 60_000;
const SCHEMA_REPAIR_ROLE = ':schema-repair';
export const VERIFICATION_GRACE_MS = 2000;

export function resolveConfiguredSendTimeout(root, explicitConfigPath) {
  try {
    const cfg = loadEffectiveConfig({ workspaceRoot: root, explicitConfigPath }).config;
    if (cfg?.timeouts?.send) return cfg.timeouts.send;
  } catch {}
  return DEFAULT_SEND_TIMEOUT;
}

const TERMINAL_REPAIR_STATUSES = new Set(['done', 'error', 'crashed', 'canceled', 'attention']);

async function waitForJob(jobId, root, signal, timeoutMs) {
  if (signal?.aborted) {
    throw Object.assign(new Error('Flow execution canceled.'), { reason: 'canceled' });
  }
  const deadline = Date.now() + timeoutMs;
  const probe = createWaitProbe({ identityRecheckMs: DEFAULT_WAIT_IDENTITY_RECHECK_MS });
  const readCurrent = () => {
    const found = lookupJob(jobId, root);
    const job = found?.job || null;
    const view = job && inspectJob(job, probe);
    const status = !job ? 'crashed' : settledInState(job, view) ? view.status : 'running';
    return { job, status };
  };
  let current = readCurrent();
  if (!current.job || !TERMINAL_REPAIR_STATUSES.has(current.status)) {
    await watchWait({
      paths: current.job ? jobWatchPaths(current.job) : [],
      watchFile: 'state.json',
      signal,
      deadline,
      fallbackMs: REPAIR_FALLBACK_MS,
      repeat: true,
      check: () => {
        if (signal?.aborted) return true;
        current = readCurrent();
        return Boolean(current.job && TERMINAL_REPAIR_STATUSES.has(current.status));
      },
    });
  }
  if (signal?.aborted) {
    throw Object.assign(new Error('Flow execution canceled.'), { reason: 'canceled' });
  }
  if (current.job && TERMINAL_REPAIR_STATUSES.has(current.status)) return current;
  return { status: 'attention', job: current.job };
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
  const timeoutMs = resolveWaitBudgetMs(
    parseValidSendTimeout(
      o.job.timeout || spec.timeout || resolveConfiguredSendTimeout(root, spec.explicit_config_path)
    ),
    REPAIR_OVERHEAD_MS
  );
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

export async function finalizeCompletedTaskResults(
  flowId,
  def,
  wf,
  rawObs,
  root,
  trace,
  context = {}
) {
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
    workflowTask: {
      flow_id: flowJobId,
      stage_key: stage.key,
      task_key: taskDef.key,
      execution_seq: wf.execution_seq,
    },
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
export function processRetryableTaskOutcomes(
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
      // Pass only retry facts to the decision engine, never the job or its progress log.
      const enrichedForRetry = {
        job_id: obs.job_id,
        target: obs.target,
        status: obs.status,
        error: obs.error,
        reason: obs.reason,
        finished_at: obs.finished_at,
        conversation_id: obs.conversation_id,
        stuck_notice: obs.stuck_notice,
        context_window: obs.progress?.context_window || obs.job.context_window || null,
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
      const marked = markStagedTaskRunning(flowJobId, stage.key, taskDef.key, claim.jobId, root, {
        expectedSeq,
      });
      if (marked?.stale) return { superseded: true };
      delete enrichedObs[slot];
      // Mirror the claim into the snapshot so the reducer sees the freshly started round.
      tState.attempts = attempts;
      appendAttempt(attempts, decision.attempt);
      tState.phase = 'running';
      tState.job_id = claim.jobId;
      tState.execution_seq = expectedSeq;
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
