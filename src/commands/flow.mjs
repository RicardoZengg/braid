import fs from 'node:fs';
import path from 'node:path';
import {
  DEFAULT_FLOW_TIMEOUT,
  die,
  durationToMs,
  parseFiniteTimeout,
  pickExplicitPermission,
  readTaskPrompt,
  resolveWaitBudgetMs,
  setWorkerMode,
  validatePermissionsFlags,
} from '../cli-args.mjs';
import { startFlow } from '../flow/errors.mjs';
import { loadFlowModule, resolveFlowFile } from '../flow/loader.mjs';
import { publishFlowStage, runWithFlowContext } from '../flow/runtime.mjs';
import { runStagedWorkflow } from '../flow/staged-runner.mjs';
import { runFlowInitCommand } from '../flow/templates.mjs';
import {
  createFlowTrace,
  runFlowTraceCommand,
  saveFlowTrace,
  traceFilePath,
} from '../flow/trace.mjs';
import { renderJobResponse } from '../job-diagnostics.mjs';
import { finishJob, makeJobId, repoRoot, updateState, workspaceStateDir } from '../job-store.mjs';
import { createActivityTracker } from '../observation.mjs';
import {
  buildJobArtifactPaths,
  DEFAULT_CANCEL_GRACE_MS,
  resolveJobAttribution,
  runPostFinishHooks,
  runWorkerLifecycle,
  spawnDetachedWorkerProcess,
} from '../worker-shared.mjs';
import { cancelFlowDescendants, settleFlowDescendants, waitForSingleJob } from './lifecycle.mjs';
import {
  cmdFlowApproveOrResume,
  cmdFlowCancel,
  cmdFlowList,
  cmdFlowRepair,
  cmdFlowRerun,
  cmdFlowSpawn,
  cmdFlowStatus,
  cmdFlowValidate,
  formatFlowOutput,
  reportFlowStarted,
  WAIT_TEARDOWN_GRACE_MS,
} from './flow-inspect.mjs';

function cleanupFlowRosterFiles(rosterFiles, jobsDir, flowId) {
  for (const file of rosterFiles) {
    try {
      fs.unlinkSync(file);
    } catch {}
  }
  rosterFiles.clear();
  if (!jobsDir || !flowId) return;
  const prefix = `${flowId}-`;
  try {
    for (const name of fs.readdirSync(jobsDir)) {
      if (name.startsWith(prefix) && name.endsWith('.roster.json')) {
        try {
          fs.unlinkSync(path.join(jobsDir, name));
        } catch {}
      }
    }
  } catch {}
}

function formatIncompleteTeardown(settled) {
  const parts = [];
  if (settled.remaining.length) parts.push(`still running: ${settled.remaining.join(', ')}`);
  if (settled.failed.length) {
    parts.push(settled.failed.map((e) => `${e.id}: ${e.error}`).join('; '));
  }
  return parts.join('; ');
}

function createFlowJobRecord({
  resolved,
  task,
  timeout,
  permissions,
  explicitConfigPath,
  cwd,
  root,
  pid,
}) {
  const id = makeJobId('flow');
  const paths = buildJobArtifactPaths(path.join(workspaceStateDir(root), 'jobs'), id);
  const attr = resolveJobAttribution(null, null, { flowId: id, flowStage: 'flow' });
  const flowSpecifier = resolved.scope === 'explicit' ? resolved.filePath : resolved.name;
  const spec = {
    id,
    target: 'flow',
    flow_name: resolved.name,
    flow_file: resolved.filePath,
    flow_scope: resolved.scope,
    flow_specifier: flowSpecifier,
    prompt: task,
    readonly: false,
    permissions: permissions || null,
    model: resolved.name,
    effort: null,
    timeout,
    explicit_config_path: explicitConfigPath || null,
    cwd,
    root,
    ...attr,
    created_at: new Date().toISOString(),
  };
  fs.writeFileSync(paths.spec_file, JSON.stringify(spec, null, 2) + '\n');
  const record = {
    id,
    target: 'flow',
    flow_specifier: flowSpecifier,
    readonly: false,
    permissions: permissions || 'unrestricted',
    model: resolved.name,
    effort: null,
    timeout,
    cwd,
    ...attr,
    status: 'running',
    pid,
    worker_identity: null,
    started_at: new Date().toISOString(),
    conversation_id: null,
    ...paths,
  };
  return { id, paths, spec, record };
}

// Deliberate simplicity: user .mjs flows run in-process inside _flow_worker (3-process model)
// using AbortController + hard timeout race; revisit only if untrusted scripts need OS isolation.
async function executeFlowInProcess({ flowJobId, job, spec, root, signal, trace, rosterFiles }) {
  const flowAbort = new AbortController();
  const ctx = {
    flowId: flowJobId,
    flowName: spec.flow_name,
    cwd: spec.cwd,
    root,
    configPath: spec.explicit_config_path || null,
    permissions: spec.permissions || null,
    progressFile: job.progress_file,
    executionSeq: job.workflow?.execution_seq ?? 1,
    signal: flowAbort.signal,
    closed: false,
    ownerPid: process.pid,
    ownerIdentity: job.worker_identity,
    ownerIdentityPromise: null,
    ownerIdentityResolved: Boolean(job.worker_identity?.born),
    tracker: createActivityTracker(),
    rosterFiles,
    nativeRuns: new Set(),
    trace,
  };

  let rejectAbort;
  const abortPromise = new Promise((_, reject) => {
    rejectAbort = reject;
  });
  const triggerAbort = (err) => {
    if (ctx.closed) return;
    ctx.closed = true;
    flowAbort.abort();
    cancelFlowDescendants(flowJobId, root);
    rejectAbort(err);
  };
  const onSignalAbort = () =>
    triggerAbort(Object.assign(new Error('Execution canceled.'), { reason: 'canceled' }));
  if (signal.aborted) onSignalAbort();
  else signal.addEventListener('abort', onSignalAbort, { once: true });

  const budgetMs = durationToMs(spec.timeout);
  const timer = setTimeout(() => {
    triggerAbort(
      Object.assign(new Error(`Flow timed out after ${spec.timeout}.`), { reason: 'hard_timeout' })
    );
  }, budgetMs);
  timer.unref();

  try {
    if (ctx.closed) {
      throw Object.assign(new Error('Execution canceled.'), { reason: 'canceled' });
    }
    publishFlowStage(ctx, { phase: `flow:${spec.flow_name}`, status: 'running' });
    const execPromise = runWithFlowContext(ctx, async () => {
      const loaded = await loadFlowModule(spec.flow_file);
      if (loaded.kind === 'staged') {
        return await runStagedWorkflow({
          flowJobId,
          job,
          spec,
          rawWorkflow: loaded.workflow,
          root,
          signal: flowAbort.signal,
          trace,
          ctx,
        });
      }
      return await loaded.runner({
        prompt: spec.prompt,
        cwd: spec.cwd,
        root,
        flowId: flowJobId,
        trace,
      });
    });
    execPromise.catch(() => {});
    return await Promise.race([execPromise, abortPromise]);
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', onSignalAbort);
    ctx.closed = true;
    flowAbort.abort();
    // A user callback may outlive Promise.race (or never settle). Revoke its native handle now.
    for (const run of ctx.nativeRuns) run.close();
  }
}

export async function cmdFlowWorker(flowJobId) {
  let trace = null;
  let jobsDir = null;
  const rosterFiles = new Set();
  await runWorkerLifecycle(flowJobId, {
    onAbort: ({ root }) => cancelFlowDescendants(flowJobId, root),
    async run({ job, spec, root, signal }) {
      jobsDir = path.dirname(job.spec_file);
      const savedTraceFile = traceFilePath(flowJobId, root);
      trace = createFlowTrace({
        flowId: flowJobId,
        flowName: spec.flow_name,
        startedAt: job.started_at || new Date().toISOString(),
        traceFile: savedTraceFile,
        root,
      });
      const output = await executeFlowInProcess({
        flowJobId,
        job,
        spec,
        root,
        signal,
        trace,
        rosterFiles,
      });
      // A superseded parent must not settle descendants, write a trace or finish the job:
      // the newest generation owns the record now, so this run exits without any side effect.
      if (output?.kind === 'staged_superseded') {
        cleanupFlowRosterFiles(rosterFiles, jobsDir, flowJobId);
        return;
      }
      cleanupFlowRosterFiles(rosterFiles, jobsDir, flowJobId);
      const settled = await settleFlowDescendants(flowJobId, root, DEFAULT_CANCEL_GRACE_MS);
      if (!settled.ok) {
        const detail = formatIncompleteTeardown(settled);
        throw Object.assign(
          new Error(`Flow finished with incomplete descendant teardown (${detail}).`),
          {
            reason: 'incomplete_teardown',
          }
        );
      }
      if (signal.aborted) {
        throw Object.assign(new Error('Execution canceled.'), { reason: 'canceled' });
      }
      saveFlowTrace(trace, root);
      const footer = trace.toFooter();
      const isWaitingApproval = Boolean(
        output && typeof output === 'object' && output.kind === 'staged_waiting_approval'
      );
      const isBlocked = Boolean(output && typeof output === 'object' && output.blocked === true);
      const body = formatFlowOutput(output) + (footer ? `\n${footer}\n` : '');
      const finishMeta = isWaitingApproval
        ? { status: 'attention', reason: 'waiting_approval', warnings: false }
        : isBlocked
          ? { status: 'attention', reason: 'blocked', warnings: true }
          : { status: 'done', warnings: false };
      const finishedFlow = finishJob(flowJobId, body, finishMeta, root, {
        expectedSeq: job.workflow?.execution_seq ?? 1,
        expectedWorker: job,
      });
      if (!finishedFlow) return;
      await runPostFinishHooks(finishedFlow, {
        root,
        explicitConfigPath: spec.explicit_config_path || null,
        resultText: body,
      });
      if (!isBlocked && !isWaitingApproval && job.progress_file) {
        try {
          fs.unlinkSync(job.progress_file);
        } catch {}
      }
    },
    async onError({ error, root }) {
      cleanupFlowRosterFiles(rosterFiles, jobsDir, flowJobId);
      if (error?.reason !== 'incomplete_teardown') {
        const settled = await settleFlowDescendants(flowJobId, root, DEFAULT_CANCEL_GRACE_MS);
        if (!settled.ok && error && typeof error === 'object') {
          const extra = formatIncompleteTeardown(settled);
          error.reason = 'incomplete_teardown';
          error.message = `${error.message || 'Flow execution failed.'} (${extra})`;
        }
      }
      try {
        if (trace) saveFlowTrace(trace, root);
      } catch {}
    },
    onFinally: () => cleanupFlowRosterFiles(rosterFiles, jobsDir, flowJobId),
  });
}
function validateFlowTimeout(raw) {
  try {
    return parseFiniteTimeout(raw, DEFAULT_FLOW_TIMEOUT, { label: '--timeout' });
  } catch (err) {
    die(err.message);
  }
}

function validateFlowLaunchOptions(opts, first) {
  if (opts.readonly) {
    die('`flow` access is configured per-agent via `agent(..., { readonly: true })`');
  }
  if (opts.wait && opts.json) die('cannot combine `--wait` and `--json`');
  if (opts.wait && opts.foreground) die('cannot combine `--wait` and `--foreground`');
  validatePermissionsFlags(opts);
  const specifier = first === 'run' || first === 'start' ? opts._[1] : first;
  if (!specifier) {
    die(
      '`flow` requires `<flow-name-or-path.mjs>`, or a subcommand ' +
        '(`list`, `status`, `validate`, `trace`, `spawn`, `approve`, `resume`, `cancel`, ' +
        '`rerun`, ' +
        '`repair`, `init`)'
    );
  }
  return specifier;
}

async function dispatchFlow(opts) {
  const first = opts._[0] || '';
  if (first === 'init') return runFlowInitCommand(opts);
  if (first === 'list') return cmdFlowList(opts);
  if (first === 'validate') return cmdFlowValidate(opts);
  if (first === 'trace') return runFlowTraceCommand(opts, opts._[1]);
  if (first === 'status') return cmdFlowStatus(opts);
  if (first === 'spawn') return cmdFlowSpawn(opts, opts._[1]);
  if (first === 'repair') return cmdFlowRepair(opts);
  if (first === 'approve' || first === 'resume') return cmdFlowApproveOrResume(opts, first);
  if (first === 'cancel') return cmdFlowCancel(opts);
  if (first === 'rerun') return cmdFlowRerun(opts);

  const specifier = validateFlowLaunchOptions(opts, first);
  const cwd = process.cwd();
  const root = repoRoot(cwd);
  let resolved;
  try {
    resolved = resolveFlowFile(specifier, root);
  } catch (err) {
    die(err.message);
  }
  const task = readTaskPrompt(opts);
  // The outer flow budget stays finite: sharing the send validator must not open `none` here.
  const timeout = validateFlowTimeout(
    opts.timeout !== undefined ? opts.timeout : DEFAULT_FLOW_TIMEOUT
  );
  const permissions = pickExplicitPermission(opts, null);
  const explicitConfigPath = opts.config ? path.resolve(cwd, opts.config) : null;
  const created = createFlowJobRecord({
    resolved,
    task,
    timeout,
    permissions,
    explicitConfigPath,
    cwd,
    root,
    pid: opts.foreground ? process.pid : null,
  });

  if (opts.foreground) {
    updateState((state) => state.jobs.push(created.record), root);
    // The worker lifecycle releases the cwd on win32; foreground runs must keep the CLI's
    // own cwd so later relative lookups (repoRoot) still resolve this repo.
    const cwdBefore = process.cwd();
    try {
      await cmdFlowWorker(created.id);
    } finally {
      setWorkerMode(false);
      if (process.cwd() !== cwdBefore) {
        try {
          process.chdir(cwdBefore);
        } catch {}
      }
    }
    return renderJobResponse(created.record, { root });
  }

  const child = spawnDetachedWorkerProcess(created.id, cwd, created.paths.log_file, '_flow_worker');
  created.record.pid = child.pid;
  created.record.worker_identity = child.workerIdentity;
  updateState((state) => state.jobs.push(created.record), root);
  if (opts.wait) {
    process.stderr.write(
      `[braid] flow ${created.id} started (flow=${resolved.name}, timeout=${timeout})\n`
    );
    const budget = resolveWaitBudgetMs(timeout, WAIT_TEARDOWN_GRACE_MS);
    return waitForSingleJob(created.id, { root, budget, cancelOnSignal: true });
  }
  reportFlowStarted(created, resolved, timeout, opts);
}

// Stable flow-error surface: JSON evidence plus the contract exit code, or a re-throw with `want`.
export async function cmdFlow(opts) {
  const result = await startFlow(() => dispatchFlow(opts), { want: opts.want === true });
  if (result.ok) return result.value;
  const { error, exit_code: exitCode } = result;
  if (opts.json) {
    process.stdout.write(JSON.stringify({ ok: false, error }, null, 2) + '\n');
  } else {
    process.stderr.write(`braid error: ${error.why} [${error.code}]\n`);
  }
  process.exitCode = exitCode;
}
