import fs from 'node:fs';
import path from 'node:path';
import { DEFAULT_SEND_TIMEOUT, parseValidSendTimeout } from '../cli-args.mjs';
import { loadEffectiveConfig } from '../config.mjs';
import { stripDeliverableFooter } from '../envelope.mjs';
import { redactSensitiveText } from '../guardrails.mjs';
import { extractWorkspaceDeltaPaths, lookupJob } from '../job-store.mjs';
import { launchDetachedJob } from '../job-worker.mjs';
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
  claimStagedFlowResume,
  claimStagedTaskIntent,
  collectChildObservations,
  ensureWorkflowCheckpoint,
  markStagedTaskRunning,
  readVerifiedStageResult,
  reconcileStagedWorkflow,
  releaseStagedFlowResumeClaim,
  saveWorkflowCheckpoint,
  writeVerifiedStageResult,
} from './checkpoint.mjs';
import { publishFlowStage, readFinishedTurnText } from './runtime.mjs';
import { appendSchemaInstruction, extractStructuredJson, validateJsonSchema } from './schema.mjs';
import {
  reduceStagedWorkflow,
  renderStageTaskPrompt,
  taskSlotKey,
  validateStagedWorkflowDefinition,
} from './staged.mjs';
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
        sObj[t.key] = '';
      }
    }
    if (hasAny) outputs[stage.key] = sObj;
  }
  return outputs;
}

function verifyAndRecordTaskCompletion(flowId, stageKey, taskDef, o, entry, root, trace) {
  const { cleanText } = readFinishedTurnText(o.job, 'done');
  if (taskDef.schema) {
    const parsed = extractStructuredJson(cleanText);
    const check = parsed.ok
      ? validateJsonSchema(parsed.value, taskDef.schema)
      : { ok: false, errors: ['no valid JSON found in response'] };
    if (!check.ok) {
      entry.status = 'failed';
      entry.error = `Schema validation failed: ${check.errors.join('; ')}`;
    } else {
      entry.result_ref = writeVerifiedStageResult(
        flowId,
        stageKey,
        taskDef.key,
        parsed.value,
        root
      );
    }
  }
  if (trace) {
    recordTraceStep(trace, {
      stage: stageKey,
      role: taskDef.key,
      target: taskDef.target,
      model: o.job.model || taskDef.model,
      status: entry.status === 'done' ? 'done' : 'error',
      jobId: o.job.id,
      startedAt: o.job.started_at,
      finishedAt: o.job.finished_at || new Date().toISOString(),
    });
  }
}

function finalizeCompletedTaskResults(flowId, def, wf, rawObs, root, trace) {
  const enriched = {};
  for (const stage of def.stages) {
    for (const taskDef of stage.tasks) {
      const slot = taskSlotKey(stage.key, taskDef.key);
      const o = rawObs[slot];
      if (!o) continue;
      const entry = { status: o.status, error: o.error, result_ref: o.result_ref };
      if (o.status === 'done' && !o.result_ref && wf.tasks[slot]?.phase !== 'done') {
        verifyAndRecordTaskCompletion(flowId, stage.key, taskDef, o, entry, root, trace);
      }
      enriched[slot] = entry;
    }
  }
  return enriched;
}

function buildStagedSummaryMarkdown(def, wf, outputs) {
  const lines = [`# Staged Workflow Summary (${wf.phase.toUpperCase()})`, ''];
  for (const s of wf.stages) {
    const icon = s.phase === 'done' ? '✓' : s.phase === 'waiting_approval' ? '⏸' : '•';
    lines.push(`- ${icon} **${s.title}** (\`${s.key}\`): ${s.phase}`);
  }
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

function dispatchSingleStagedTask({ flowJobId, def, item, spec, outputs, root, ctx }) {
  const sIdx = def.stages.findIndex((s) => s.key === item.stageKey);
  const prevKey = sIdx > 0 ? def.stages[sIdx - 1].key : null;
  const claimed = claimStagedTaskIntent(
    flowJobId,
    item.stageKey,
    item.task.key,
    item.task.target,
    root
  );
  if (!claimed.claimed) return false;
  let prompt = renderStageTaskPrompt(item.task, spec.prompt, outputs, prevKey);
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
  return true;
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

  while (true) {
    if (signal?.aborted) {
      throw Object.assign(new Error('Flow execution canceled.'), { reason: 'canceled' });
    }
    const rawObs = collectChildObservations(flowJobId, root);
    const observations = finalizeCompletedTaskResults(flowJobId, def, wf, rawObs, root, trace);
    const reduced = reduceStagedWorkflow(def, wf, observations);
    wf = reduced.next;
    // 等待期间工作流不变时不要再整文件写 state.json。
    if (JSON.stringify(wf) !== savedWf) {
      if (saveWorkflowCheckpoint(flowJobId, wf, root, { expectedSeq })?.stale) {
        // A newer generation owns the record now: leave it untouched and exit without a trace.
        return { kind: 'staged_superseded' };
      }
      savedWf = JSON.stringify(wf);
    }

    const settled = handleTerminalWorkflowPhase(flowJobId, def, wf, root, ctx);
    if (settled) return settled;

    if (reduced.toDispatch.length > 0) {
      const outputs = collectStageOutputs(def, { ...wf, _flowId: flowJobId }, root);
      for (const item of reduced.toDispatch) {
        if (dispatchSingleStagedTask({ flowJobId, def, item, spec, outputs, root, ctx })) {
          wf = collectCurrentWorkflow(flowJobId, root) || wf;
          savedWf = JSON.stringify(wf);
        }
      }
    }

    const waitedFrom = stateFileSignature(job);
    await watchWait({
      paths: jobWatchPaths(job),
      signal,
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
