import fs from 'node:fs';
import path from 'node:path';
import { AsyncLocalStorage } from 'node:async_hooks';
import {
  DEFAULT_CANCEL_GRACE_MS,
  DEFAULT_SEND_TIMEOUT,
  parseValidSendTimeout,
} from '../cli-args.mjs';
import { repoRoot } from '../workspace-paths.mjs';
import {
  captureGitBaseline,
  collectGitFiles,
  gitHeadSha,
  matchesAnyGlob,
  readGitDiff,
} from './git-delta.mjs';
import { dispatchTurn, nativeFlow, nativeState } from './native.mjs';
import {
  appendSchemaInstruction,
  buildSchemaRepairPrompt,
  extractStructuredJson,
  validateJsonSchema,
  validateSchemaDefinition,
} from './schema.mjs';
import {
  atomicJSON,
  cancelFlowDescendants,
  cancelJobTree,
  excerpt,
  fileExistsRetry,
  hasRunningDescendants,
  inspectJob,
  loadState,
  readTextRetry,
  settledInState,
  stripDeliverableFooter,
} from './state.mjs';
import { recordTraceStep } from './trace.mjs';

const POLL_INTERVAL_MS = 80;
const WAIT_FALLBACK_MS = 200;
const WATCH_DEBOUNCE_MS = 15;
const STEP_FAILURE_PREVIEW_BYTES = 600;
const ERROR_PREVIEW_CHARS = 120;
const flowContextStorage = new AsyncLocalStorage();

// The native observation module folds these events into the bounded progress snapshot.
function createFlowTracker() {
  const events = [];
  const at = () => new Date().toISOString();
  return {
    events,
    upsertActivity({ key, tool, status, input, output } = {}) {
      events.push({
        op: 'tool',
        at: at(),
        key,
        tool,
        status,
        ...(input !== undefined ? { input } : {}),
        ...(output !== undefined ? { output } : {}),
      });
    },
    updateText({ key, text, status, delta = false } = {}) {
      events.push({ op: 'text', at: at(), key, text, status, ...(delta ? { delta: true } : {}) });
    },
    setPhase(phase) {
      if (typeof phase === 'string' && phase) events.push({ op: 'phase', at: at(), phase });
    },
    recordTouchedFile(file) {
      if (typeof file === 'string' && file) events.push({ op: 'file', at: at(), path: file });
    },
  };
}

function formatStandingInstructions(instructions) {
  const trimmed = String(instructions || '').trim();
  return trimmed ? `[Standing Instructions]\n${trimmed}` : '';
}

export function requireNonEmptyPrompt(value, label = 'Flow prompt') {
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error(`${label} must be a non-empty string.`);
  }
  return value;
}

export function runWithFlowContext(ctx, fn) {
  return flowContextStorage.run(ctx, fn);
}

export function ensureFlowContext() {
  const existing = flowContextStorage.getStore();
  if (existing) return existing;
  const cwd = process.cwd();
  return {
    flowId: process.env.BRAID_FLOW_ID || null,
    flowName: 'adhoc',
    cwd,
    root: repoRoot(cwd),
    configPath: null,
    permissions: null,
    progressFile: null,
    signal: null,
    closed: false,
    ownerPid: process.pid,
    ownerIdentity: null,
    ownerIdentityPromise: null,
    ownerIdentityResolved: false,
    tracker: createFlowTracker(),
    rosterFiles: new Set(),
    trace: null,
  };
}

export function assertFlowAdmissionOpen(ctx, extraSignal = null) {
  if (ctx?.closed || ctx?.signal?.aborted || extraSignal?.aborted) {
    throw Object.assign(new Error('Flow execution is closed or canceled.'), { reason: 'canceled' });
  }
}

// Keep callbacks, lazy git diffs and raw job records on the host.
export function functionalAgent(agent) {
  return {
    kind: agent.kind,
    target: agent.target,
    model: agent.model,
    effort: agent.effort,
    role: agent.role,
    instructions: agent.instructions,
    readonly: agent.readonly,
    timeout: agent.timeout,
    cwd: agent.cwd,
    jobId: agent.jobId,
    sessionId: agent.sessionId,
  };
}

export function startFunctional(ctx, request, extra = {}) {
  assertFlowAdmissionOpen(ctx);
  const { flowId, cwd, root, configPath, permissions, ownerPid, ownerIdentity, closed } = ctx;
  const host = {
    flowId,
    cwd,
    root,
    configPath,
    permissions,
    ownerPid,
    ownerIdentity,
    closed,
    canceled: ctx.signal?.aborted,
    ...extra,
  };
  const start = nativeFlow('functional_step', { host, request });
  if (!start) return null;
  const { handle } = start;
  const run = {
    ...start,
    complete({ callId }, reply) {
      assertFlowAdmissionOpen(ctx);
      const next = nativeFlow('functional_step', { handle, callId, reply });
      // Once a child has run we must never restart the invocation on the JS backend.
      if (!next) throw new Error('Flow execution is no longer active.');
      Object.assign(this, next);
    },
    close() {
      ctx.nativeRuns?.delete(this);
      if (this.result) return;
      try {
        const closed = nativeFlow('functional_step', { handle, close: 'closed' });
        this.result = closed?.result;
      } catch (err) {
        // A rejected callback can also have closed the native handle.
        if (err.category !== 'stale_evidence') throw err;
      }
    },
  };
  ctx.nativeRuns?.add(run);
  return run;
}

export function publishFlowStage(ctx, { phase, stepLabel, status = 'running', text = '' }) {
  if (!ctx?.progressFile || !ctx?.tracker || ctx.closed) return;
  if (stepLabel) {
    ctx.tracker.upsertActivity({
      key: stepLabel,
      tool: stepLabel,
      status,
      ...(text ? { output: text } : {}),
    });
  }
  if (text) ctx.tracker.updateText({ key: stepLabel || phase || 'flow', text, status });
  if (phase) ctx.tracker.setPhase(phase);
  try {
    atomicJSON(
      ctx.progressFile,
      nativeState('progress_snapshot', {
        events: ctx.tracker.events ?? [],
        executionSeq: ctx.executionSeq ?? 1,
      })
    );
  } catch {}
}

function abortRunningChildJob(jobId, root) {
  try {
    const res = cancelJobTree(jobId, root);
    if (res?.notFound) return { ok: false, error: `Job "${jobId}" not found.` };
    return { ok: true, ...res };
  } catch (err) {
    return { ok: false, error: err?.message || 'Failed to cancel child job.' };
  }
}

function stepCancelWatch(jobId, root, isAborted, watch) {
  if (!watch.deadline && isAborted()) {
    const res = abortRunningChildJob(jobId, root);
    if (!res.ok) watch.error = res.error || 'Failed to cancel child job.';
    watch.deadline = Date.now() + DEFAULT_CANCEL_GRACE_MS;
    return;
  }
  if (!watch.deadline) return;
  const desc = cancelFlowDescendants(jobId, root);
  if (desc.failed.length > 0 && !watch.error) {
    watch.error = desc.failed.map((e) => `${e.id}: ${e.error}`).join('; ');
  }
}

function formatCancelWaitError(jobId, status, root, watch, timedOut) {
  if (watch.error) {
    return `Flow execution canceled with incomplete teardown (${watch.error}).`;
  }
  if (timedOut && (status === 'running' || hasRunningDescendants(jobId, root))) {
    return `Flow execution canceled, but child job "${jobId}" or descendants did not settle.`;
  }
  return 'Flow execution canceled.';
}

function linkAbortSignals(signals) {
  const active = signals.filter(Boolean);
  if (!active.length) return { signal: null, dispose() {} };
  if (active.length === 1) return { signal: active[0], dispose() {} };
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  for (const s of active) {
    if (s.aborted) {
      controller.abort();
      return { signal: controller.signal, dispose() {} };
    }
    s.addEventListener('abort', onAbort, { once: true });
  }
  return {
    signal: controller.signal,
    dispose() {
      for (const s of active) s.removeEventListener('abort', onAbort);
    },
  };
}

function jobWatchDirs(job) {
  if (!job?.spec_file) return [];
  return [path.dirname(path.dirname(job.spec_file))];
}

// fs.watch on the trajectory dir wakes the wait early; the heartbeat bounds missed events.
function waitForJobStateChange(job, signal, check) {
  if (check()) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const watchers = [];
    let done = false;
    let debounce = null;
    let heartbeat = null;
    const finish = (error) => {
      if (done) return;
      done = true;
      if (debounce) clearTimeout(debounce);
      if (heartbeat) clearTimeout(heartbeat);
      signal?.removeEventListener('abort', onAbort);
      for (const watcher of watchers) {
        try {
          watcher.close();
        } catch {}
      }
      if (error) reject(error);
      else resolve();
    };
    const recheck = () => {
      if (done) return;
      if (debounce) {
        clearTimeout(debounce);
        debounce = null;
      }
      if (heartbeat) {
        clearTimeout(heartbeat);
        heartbeat = null;
      }
      let ready;
      try {
        ready = check();
      } catch (error) {
        finish(error);
        return;
      }
      if (ready || signal?.aborted) {
        finish();
        return;
      }
      heartbeat = setTimeout(recheck, WAIT_FALLBACK_MS);
    };
    const onAbort = () => finish();
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) {
      finish();
      return;
    }
    for (const dir of jobWatchDirs(job)) {
      try {
        const watcher = fs.watch(dir, (_event, filename) => {
          if (filename && filename !== 'state.json') return;
          if (debounce) return;
          debounce = setTimeout(recheck, WATCH_DEBOUNCE_MS);
        });
        watcher.on('error', () => watcher.close());
        watchers.push(watcher);
      } catch {
        // A missing or unsupported watch falls back to the bounded heartbeat.
      }
    }
    heartbeat = setTimeout(recheck, WAIT_FALLBACK_MS);
  });
}

export async function awaitDetachedJob(jobId, root, isAborted, signals = []) {
  const watch = { deadline: 0, error: null };
  const { signal, dispose } = linkAbortSignals(signals);
  try {
    while (true) {
      stepCancelWatch(jobId, root, isAborted, watch);
      const readCurrent = () => {
        const jobs = loadState(root).jobs || [];
        const found = jobs.find((j) => j.id === jobId);
        if (!found) throw new Error(`Child job "${jobId}" disappeared from state.json.`);
        const view = inspectJob(found);
        return { job: found, status: view.status, view };
      };
      let { job, status, view } = readCurrent();
      const checkDone = () => ({
        settled:
          status !== 'running' &&
          (watch.deadline ? !hasRunningDescendants(jobId, root) : settledInState(job, view)),
        timedOut: Boolean(watch.deadline && Date.now() >= watch.deadline),
      });
      let state = checkDone();
      if (!state.settled && !state.timedOut) {
        if (watch.deadline) {
          await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS));
          continue;
        }
        await waitForJobStateChange(job, signal, () => {
          if (isAborted()) return true;
          ({ job, status, view } = readCurrent());
          return status !== 'running' && settledInState(job, view);
        });
        if (isAborted() && !watch.deadline) continue;
        state = checkDone();
      }
      if (state.settled || state.timedOut) {
        if (watch.deadline) {
          const msg = formatCancelWaitError(jobId, status, root, watch, state.timedOut);
          throw Object.assign(new Error(msg), { reason: 'canceled', jobId });
        }
        return { job, status };
      }
    }
  } finally {
    dispose();
  }
}

export function readFinishedTurnText(job, status) {
  const hasResultFile = fileExistsRetry(job.result_file);
  const rawText = hasResultFile ? readTextRetry(job.result_file) : '';
  if (status !== 'done') {
    const preview = excerpt(
      stripDeliverableFooter(rawText) || `Job ${job.id} ended with ${status}`,
      STEP_FAILURE_PREVIEW_BYTES
    ).text;
    throw Object.assign(
      new Error(`Flow step ${job.id} (${job.target}) failed with status "${status}": ${preview}`),
      { reason: status === 'canceled' ? 'canceled' : job.reason || 'step_failed', jobId: job.id }
    );
  }
  if (!hasResultFile) {
    throw Object.assign(
      new Error(`Flow step ${job.id} (${job.target}) finished as "done" without a result file.`),
      { reason: 'missing_result_file', jobId: job.id }
    );
  }
  return { rawText, cleanText: stripDeliverableFooter(rawText) };
}

function composeTurnPrompt(preset, taskText, schema, isContinuation, inheritInstructions) {
  const standing =
    !isContinuation && inheritInstructions !== false
      ? formatStandingInstructions(preset.instructions)
      : '';
  const base = standing ? `${standing}\n\n${taskText}` : taskText;
  return schema !== null && schema !== undefined ? appendSchemaInstruction(base, schema) : base;
}

function parseAndCheckSchema(cleanText, schema) {
  const extracted = extractStructuredJson(cleanText);
  if (!extracted.ok) return { ok: false, data: null, errors: ['no valid JSON found in response'] };
  const check = validateJsonSchema(extracted.value, schema);
  return { ok: check.ok, data: check.ok ? extracted.value : null, errors: check.errors };
}

function buildTurnJobOptions(ctx, preset, prompt, opts) {
  const { priorTurn, readonly, timeout, env, stage, role, cwd } = opts;
  return {
    target: preset.target,
    prompt,
    readonly,
    permissions: ctx.permissions || null,
    explicitConfigPath: ctx.configPath,
    model: preset.model,
    effort: preset.effort,
    timeout,
    prior: priorTurn?.rawJob || null,
    conversationId: priorTurn?.sessionId || null,
    continuedFrom: priorTurn?.jobId || null,
    env: env || null,
    flowMeta: {
      flowId: ctx.flowId,
      parentJobId: ctx.flowId,
      flowStage: stage || 'agent',
      flowRole: role || preset.role || preset.target,
      ownerPid: ctx.ownerPid || null,
      ownerIdentity: ctx.ownerIdentity || null,
    },
    cwd,
  };
}

async function executeRawTurn(ctx, preset, prompt, opts) {
  const isAborted = () => Boolean(ctx.closed || ctx.signal?.aborted || opts.signal?.aborted);
  assertFlowAdmissionOpen(ctx, opts.signal);
  const record = dispatchTurn(buildTurnJobOptions(ctx, preset, prompt, opts));
  const childRoot = repoRoot(opts.cwd);
  const { job, status } = await awaitDetachedJob(record.id, childRoot, isAborted, [
    ctx.signal,
    opts.signal,
  ]);
  const { rawText, cleanText } = readFinishedTurnText(job, status);
  return { job, rawText, cleanText };
}

async function resolveSchemaData(ctx, preset, initialExec, schema, execOpts, run) {
  const receive = ({ job, cleanText }) => {
    if (run && !run.result)
      run.complete(run.actions[0], {
        status: 'done',
        jobId: job.id,
        sessionId: job.conversation_id,
        text: schema == null ? undefined : cleanText,
      });
  };
  receive(initialExec);
  if (schema === null || schema === undefined) return { finalExec: initialExec, data: null };
  const first = parseAndCheckSchema(initialExec.cleanText, schema);
  if (first.ok) return { finalExec: initialExec, data: first.data };
  if (!initialExec.job.conversation_id) {
    throw new Error(`Structured output validation failed (${first.errors.join('; ')})`);
  }
  const repairPrompt = buildSchemaRepairPrompt(schema, first.errors);
  const repair = run?.actions[0];
  const priorTurn = {
    jobId: repair?.continuedFrom ?? initialExec.job.id,
    sessionId: repair?.conversationId ?? initialExec.job.conversation_id,
    rawJob: initialExec.job,
  };
  const repairedExec = await executeRawTurn(ctx, preset, repairPrompt, { ...execOpts, priorTurn });
  receive(repairedExec);
  const second = parseAndCheckSchema(repairedExec.cleanText, schema);
  if (!second.ok) {
    throw new Error(
      `Structured output validation failed after self-repair (${second.errors.join('; ')})`
    );
  }
  return { finalExec: repairedExec, data: second.data };
}

function resolveTurnCwd(ctx, preset, callOpts) {
  const rawCwd = callOpts.cwd || callOpts.priorTurn?.cwd || preset.cwd || ctx.cwd || process.cwd();
  return path.resolve(ctx.cwd || process.cwd(), rawCwd);
}

function resolveTurnCallOptions(ctx, preset, callOpts) {
  const priorTurn = callOpts.priorTurn || null;
  const schema =
    callOpts.schema !== undefined
      ? callOpts.schema
      : preset.schema !== undefined
        ? preset.schema
        : null;
  validateSchemaDefinition(schema);
  const readonly =
    callOpts.readonly !== undefined ? Boolean(callOpts.readonly) : Boolean(preset.readonly);
  let rawTimeout = callOpts.timeout !== undefined ? callOpts.timeout : preset.timeout;
  if (rawTimeout === undefined) {
    try {
      const cfg = nativeFlow('turn_context', { root: ctx.root, configPath: ctx.configPath });
      rawTimeout = cfg?.timeout;
    } catch {}
  }
  const timeout = parseValidSendTimeout(rawTimeout, DEFAULT_SEND_TIMEOUT);
  const stage = callOpts.stage || 'agent';
  const role = callOpts.role || preset.role || preset.target;
  const cwd = resolveTurnCwd(ctx, preset, callOpts);
  return {
    priorTurn,
    schema,
    readonly,
    timeout,
    stage,
    role,
    cwd,
    groupId: callOpts.groupId || null,
    stepKey: `${stage}:${role}`,
  };
}

function defineLazyDiffProp(obj, propName, reader) {
  let computed = false;
  let cached = '';
  Object.defineProperty(obj, propName, {
    enumerable: true,
    configurable: true,
    get() {
      if (!computed) {
        cached = reader();
        computed = true;
      }
      return cached;
    },
  });
}

function buildTurnResultObject({
  preset,
  callOpts,
  resolved,
  ctx,
  finalExec,
  data,
  originBaseline,
  turnBaseline,
  touchedFiles,
  turnFiles,
}) {
  for (const f of touchedFiles) ctx.tracker?.recordTouchedFile(f);
  const sessionId = finalExec.job.conversation_id || null;
  const stickyEnv = callOpts.stickyEnv || null;
  const result = {
    kind: callOpts.resultKind || 'agent',
    text: finalExec.cleanText,
    rawText: finalExec.rawText,
    data,
    jobId: finalExec.job.id,
    sessionId,
    resumable: Boolean(sessionId),
    rawJob: finalExec.job,
    target: preset.target,
    readonly: resolved.readonly,
    model: finalExec.job.model || null,
    effort: finalExec.job.effort || null,
    cwd: resolved.cwd,
    baseHead: originBaseline?.head ?? null,
    baseBaseline: originBaseline,
    touchedFiles,
    touches: (patterns) => matchesAnyGlob(touchedFiles, patterns),
    continue(nextPrompt, nextOpts = {}) {
      if (!result.sessionId) {
        throw new Error(`Step ${result.jobId} (${result.target}) has no resumable session ID.`);
      }
      return runAgentTurn(preset, nextPrompt, {
        ...nextOpts,
        cwd: nextOpts.cwd || resolved.cwd,
        readonly: nextOpts.readonly !== undefined ? Boolean(nextOpts.readonly) : resolved.readonly,
        priorTurn: result,
        stickyEnv,
        env: nextOpts.env || stickyEnv,
        resultKind: nextOpts.resultKind || result.kind,
      });
    },
  };
  defineLazyDiffProp(result, 'diff', () =>
    resolved.readonly ? '' : readGitDiff(resolved.cwd, originBaseline?.head, touchedFiles)
  );
  defineLazyDiffProp(result, 'turnDiff', () =>
    resolved.readonly ? '' : readGitDiff(resolved.cwd, turnBaseline?.head, turnFiles)
  );
  return result;
}

function recordTurnError(ctx, preset, resolved, err, startedAt, durationMs) {
  recordTraceStep(ctx, {
    stage: resolved.stage,
    groupId: resolved.groupId,
    role: resolved.role,
    target: preset.target,
    model: preset.model ?? null,
    effort: preset.effort ?? null,
    jobId: err.jobId ?? null,
    status: err.reason === 'canceled' ? 'canceled' : 'error',
    startedAt,
    finishedAt: new Date().toISOString(),
    durationMs,
    summary: excerpt(err.message || 'Step failed', ERROR_PREVIEW_CHARS).text,
  });
}

function recordTurnSuccess(
  ctx,
  preset,
  resolved,
  { initialExec, finalExec, data, startedAt, durationMs }
) {
  const job = finalExec.job;
  const hasSpan = Boolean(initialExec.job.started_at && job.finished_at);
  recordTraceStep(ctx, {
    stage: resolved.stage,
    groupId: resolved.groupId,
    role: resolved.role,
    target: preset.target,
    model: job.model || preset.model || null,
    effort: job.effort || preset.effort || null,
    jobId: job.id,
    status: 'done',
    startedAt: initialExec.job.started_at || startedAt,
    finishedAt: job.finished_at || new Date().toISOString(),
    durationMs: hasSpan ? undefined : durationMs,
    verdict: typeof data?.verdict === 'string' ? data.verdict : null,
    summary: typeof data?.summary === 'string' ? data.summary : '',
  });
}

export async function runAgentTurn(preset, taskPrompt, callOpts = {}) {
  const ctx = ensureFlowContext();
  assertFlowAdmissionOpen(ctx, callOpts.signal);
  const textInput = requireNonEmptyPrompt(taskPrompt, 'Agent turn prompt').trim();
  const resolved = resolveTurnCallOptions(ctx, preset, callOpts);
  const turnBaseline = resolved.readonly
    ? { root: repoRoot(resolved.cwd), head: gitHeadSha(resolved.cwd), statusMap: null }
    : captureGitBaseline(resolved.cwd);
  publishFlowStage(ctx, { phase: resolved.stage, stepLabel: resolved.stepKey, status: 'running' });

  const run = startFunctional(ctx, {
    kind: 'runAgentTurn',
    agent: functionalAgent(preset),
    prompt: textInput,
    options: {
      ...resolved,
      priorTurn: resolved.priorTurn && functionalAgent(resolved.priorTurn),
      inheritInstructions: callOpts.inheritInstructions,
    },
  });
  const action = run?.actions[0];
  const execOpts = {
    priorTurn: resolved.priorTurn,
    readonly: action?.readonly ?? resolved.readonly,
    timeout: action?.timeout ?? resolved.timeout,
    env: callOpts.env || callOpts.stickyEnv || null,
    stage: action?.flowMeta.flowStage ?? resolved.stage,
    role: action?.flowMeta.flowRole ?? resolved.role,
    cwd: resolved.cwd,
    signal: callOpts.signal || null,
  };
  const startedAt = new Date().toISOString();
  const t0 = Date.now();
  let initialExec;
  let finalExec;
  let data;
  try {
    // Schema text must retain the author's key order, not serde_json's map order.
    const prompt =
      action && resolved.schema == null
        ? action.prompt
        : composeTurnPrompt(
            preset,
            textInput,
            resolved.schema,
            Boolean(resolved.priorTurn),
            callOpts.inheritInstructions
          );
    initialExec = await executeRawTurn(ctx, preset, prompt, execOpts);
    ({ finalExec, data } = await resolveSchemaData(
      ctx,
      preset,
      initialExec,
      resolved.schema,
      execOpts,
      run
    ));
  } catch (err) {
    recordTurnError(ctx, preset, resolved, err, startedAt, Date.now() - t0);
    throw err;
  } finally {
    run?.close();
  }

  recordTurnSuccess(ctx, preset, resolved, {
    initialExec,
    finalExec,
    data,
    startedAt,
    durationMs: Date.now() - t0,
  });
  const originBaseline = resolved.priorTurn?.baseBaseline || turnBaseline;
  const turnFiles = resolved.readonly ? [] : collectGitFiles(resolved.cwd, turnBaseline);
  const touchedFiles = resolved.readonly
    ? []
    : resolved.priorTurn
      ? collectGitFiles(resolved.cwd, originBaseline)
      : turnFiles;
  const out = buildTurnResultObject({
    preset,
    callOpts,
    resolved,
    ctx,
    finalExec,
    data,
    originBaseline,
    turnBaseline,
    touchedFiles,
    turnFiles,
  });
  publishFlowStage(ctx, {
    phase: resolved.stage,
    stepLabel: resolved.stepKey,
    status: 'done',
    text: finalExec.cleanText,
  });
  return out;
}
