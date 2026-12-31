import fs from 'node:fs';
import os from 'node:os';
import { durationToMs, setWorkerMode } from '../cli-args.mjs';
import { loadFlowModule } from './loader.mjs';
import { frozenFlowSource, nativeState } from './native.mjs';
import { ensureFlowContext, publishFlowStage, runWithFlowContext } from './runtime.mjs';
import { runStagedWorkflow } from './staged-runner.mjs';
import { createFlowTrace, saveFlowTrace, traceFilePath } from './trace.mjs';

function formatFlowOutput(output) {
  if (output == null) return 'Status: DONE\n';
  if (typeof output === 'string') return output.trimEnd() + '\n';
  if (typeof output !== 'object') return String(output) + '\n';
  if (typeof output.text !== 'string') return JSON.stringify(output, null, 2) + '\n';
  const text = output.text.trimEnd() + '\n';
  if (output.kind !== 'refine') return text;
  const tag = String(output.verdict || 'done').toUpperCase();
  const feedback =
    !output.passed && output.feedback && output.feedback !== output.summary
      ? `\nFeedback: ${output.feedback}\n`
      : '';
  const head = `[Refine: ${tag} in ${output.rounds} fix round(s) — ${output.summary || ''}]`;
  return `${head}${feedback}\n\n${text}`;
}

async function execute(ctx, job, spec) {
  const { flowId, cwd, root, signal, trace } = ctx;
  publishFlowStage(ctx, { phase: `flow:${spec.flow_name}` });
  const loaded = await loadFlowModule(spec.flow_file);
  signal.throwIfAborted();
  if (loaded.kind === 'staged') {
    // Preserve schema/pool declaration order: the bridge returns sorted JSON keys.
    if (spec.workflow_definition) {
      const source = frozenFlowSource(job);
      if (!source) throw new Error('Invalid frozen workflow definition.');
      spec.workflow_definition = JSON.parse(source);
    }
    return runStagedWorkflow({
      flowJobId: flowId,
      job,
      spec,
      rawWorkflow: loaded.workflow,
      root,
      signal,
      trace,
      ctx,
    });
  }
  return loaded.runner({ prompt: spec.prompt, cwd, root, flowId, trace });
}

async function runWorker(ctx, job, spec) {
  const controller = new AbortController();
  ctx.signal = controller.signal;
  const abort = (message, reason) =>
    controller.abort(Object.assign(new Error(message), { reason }));
  const cancel = () => abort('Execution canceled.', 'canceled');
  const check = () => {
    try {
      if (nativeState('worker_cancelled', {}).cancelled) cancel();
    } catch (error) {
      controller.abort(error);
    }
  };
  process.on('SIGTERM', cancel);
  process.on('SIGINT', cancel);
  const poll = setInterval(check, 100);
  const timer = setTimeout(
    () => abort(`Flow timed out after ${spec.timeout}.`, 'hard_timeout'),
    durationToMs(spec.timeout)
  );
  try {
    check();
    ctx.signal.throwIfAborted();
    // The module itself can hang at top-level await, before a runner exists.
    const interrupted = new Promise((_, reject) => {
      ctx.signal.addEventListener('abort', () => reject(ctx.signal.reason), { once: true });
    });
    return await Promise.race([
      runWithFlowContext(ctx, () => execute(ctx, job, spec)),
      interrupted,
    ]);
  } finally {
    clearTimeout(timer);
    clearInterval(poll);
    process.off('SIGTERM', cancel);
    process.off('SIGINT', cancel);
    ctx.closed = true;
    controller.abort();
    for (const run of ctx.nativeRuns) run.close();
    for (const file of ctx.rosterFiles) {
      try {
        fs.unlinkSync(file);
      } catch {}
    }
  }
}

export async function cmdFlowWorker(flowId) {
  setWorkerMode(true);
  const { stale, job, spec, root } = nativeState('worker_register', {
    id: flowId,
    pid: process.pid,
  });
  if (stale) return;
  process.stderr.write(`[braid] worker started ${flowId} pid=${process.pid}\n`);
  let trace;
  let body;
  let reason;
  try {
    trace = createFlowTrace({
      flowId,
      flowName: spec.flow_name,
      startedAt: job.started_at,
      traceFile: traceFilePath(flowId, root),
      root,
    });
    const ctx = {
      ...ensureFlowContext(),
      flowId,
      flowName: spec.flow_name,
      cwd: spec.cwd,
      root,
      configPath: spec.explicit_config_path,
      permissions: spec.permissions,
      progressFile: job.progress_file,
      executionSeq: job.workflow?.execution_seq ?? 1,
      ownerIdentity: job.worker_identity,
      nativeRuns: new Set(),
      trace,
    };
    const output = await runWorker(ctx, job, spec);
    if (output?.kind === 'staged_superseded') return;
    body = formatFlowOutput(output);
    if (output?.kind === 'staged_waiting_approval') reason = 'waiting_approval';
    else if (output?.blocked === true) reason = 'blocked';
  } catch (error) {
    reason = error?.reason || 'target_error';
    body = error?.message || String(error);
  }
  try {
    const { ok, remaining } = nativeState('settle_descendants', {});
    if (!ok) {
      reason = 'incomplete_teardown';
      const detail = remaining.map(({ id, reason }) => `${id}: ${reason}`).join('; ');
      body = `Flow finished with incomplete descendant teardown (${detail}).`;
    }
  } catch (error) {
    reason = 'incomplete_teardown';
    body = `Could not settle flow descendants: ${error.message}`;
  }
  if (trace) {
    try {
      saveFlowTrace(trace, root);
      const footer = trace.toFooter();
      if (footer) body += `\n${footer}\n`;
    } catch (error) {
      if (!reason) {
        reason = 'target_error';
        body = error.message;
      }
    }
  }
  if (process.platform === 'win32') {
    try {
      process.chdir(os.tmpdir());
    } catch {}
  }
  // Publication consumes the session's worker and runs delivery exactly once. Never replay it.
  process.exitCode = nativeState('worker_finish', { reason, body }).code;
}
