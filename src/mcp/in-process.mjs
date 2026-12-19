import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

// installer.mjs copies src/mcp/*.mjs verbatim into Codex plugin `mcp/` dirs, so the braid package
// must be resolved at runtime from `braidBin` — never through a static `../` import.
const DISCOVERY_ENV_KEYS = ['BRAID_HOME', 'BRAID_CONFIG', 'BRAID_CONFIG_DIR'];
// `braid_models` probes harness binaries, so their overrides must reach the CLI too.
const BINARY_ENV_KEYS = ['AGY_BIN', 'CODEX_BIN', 'CLAUDE_BIN', 'DSH_BIN', 'GROK_BIN'];
const MODEL_ENV_KEYS = [...DISCOVERY_ENV_KEYS, ...BINARY_ENV_KEYS, 'BRAID_ROUTING_DEPTH'];
const COMPACT_HEADER = 'id | target | access | status | started | finished';
const VERBOSE_HEADER =
  'id | target | access | status | started | finished | model | effort | branch | reason';
const SLIM_JOB_FIELDS = [
  'id',
  'target',
  'status',
  'model',
  'effort',
  'readonly',
  'started_at',
  'finished_at',
  'reason',
  'worktree_branch',
  'verification',
];
const coreCache = new Map();

function cliFailure(message, exitCode = 1) {
  return { text: `braid error: ${message}`, exitCode };
}

// Caller env overrides that move state/config discovery cannot be honored without mutating the
// server's global `process.env`, so those calls stay on the CLI.
function envDiverges(env, keys) {
  if (!env) return false;
  return keys.some((key) => env[key] !== undefined && env[key] !== process.env[key]);
}

function resolveSrcDir(braidBin) {
  if (!braidBin) return null;
  const srcDir = path.resolve(path.dirname(String(braidBin)), '..', 'src');
  return fs.existsSync(path.join(srcDir, 'job-store.mjs')) ? srcDir : null;
}

function importModule(srcDir, relPath) {
  return import(pathToFileURL(path.join(srcDir, relPath)).href);
}

async function loadCore(srcDir) {
  const pending = coreCache.get(srcDir);
  if (pending) return pending;
  const promise = Promise.all([
    importModule(srcDir, 'job-store.mjs'),
    importModule(srcDir, 'cli-args.mjs'),
    importModule(srcDir, 'job-diagnostics.mjs'),
    importModule(srcDir, 'config.mjs'),
    importModule(srcDir, 'flow/status.mjs'),
  ]).then(([jobStore, cliArgs, diagnostics, config, flowStatus]) => ({
    srcDir,
    jobStore,
    cliArgs,
    diagnostics,
    config,
    flowStatus,
  }));
  coreCache.set(srcDir, promise);
  try {
    return await promise;
  } catch (error) {
    coreCache.delete(srcDir);
    throw error;
  }
}

function slimJob(job) {
  const slim = {};
  for (const key of SLIM_JOB_FIELDS) {
    if (job[key] !== undefined && job[key] !== null) slim[key] = job[key];
  }
  const threadId = job.thread_id || job.conversation_id;
  if (threadId) slim.thread_id = threadId;
  const flowId = job.flow_id || job.workflow_task?.flow_id;
  if (flowId) slim.flow_id = flowId;
  const phase = job.workflow_phase || job.workflow?.phase;
  if (phase) slim.workflow_phase = phase;
  return slim;
}

function formatStatusRow(job, verbose) {
  const access = job.readonly ? 'readonly' : 'writable';
  const cells = [job.id, job.target, access, job.status, job.started_at, job.finished_at || '-'];
  if (verbose) {
    cells.push(job.model || '-', job.effort || '-', job.worktree_branch || '-', job.reason || '-');
  }
  return cells.join(' | ');
}

// Mirrors `renderJobResponse(job, { observeOnly: true })` without touching stdout/exitCode.
function observeOutcome(core, args, cwd) {
  const { jobStore, diagnostics, cliArgs } = core;
  const root = jobStore.repoRoot(cwd);
  const id = args.id ? String(args.id) : null;
  const found = jobStore.lookupJob(id, root);
  if (!found) {
    return cliFailure(
      id
        ? `no job "${id}" recorded in this repository`
        : 'no braid jobs recorded in this repository'
    );
  }
  let job = found.job;
  let status = jobStore.liveJobStatus(job);
  if (status === 'running') {
    const snapshot = diagnostics.readObservation(job);
    job = jobStore.findJob(job.id, found.root);
    status = jobStore.liveJobStatus(job);
    if (status === 'running') return { text: JSON.stringify(snapshot), exitCode: 2 };
  }
  const observation = diagnostics.readTerminalObservation(job, status);
  return { text: JSON.stringify(observation), exitCode: cliArgs.JOB_EXIT_CODES[status] ?? 1 };
}

function statusOutcome(core, args, cwd) {
  const { jobStore, cliArgs } = core;
  const root = jobStore.repoRoot(cwd);
  const id = args.id ? String(args.id) : null;
  if (id) {
    const found = jobStore.lookupJob(id, root);
    if (!found) return cliFailure(`no job "${id}" in this repository`);
    const job = { ...found.job, status: jobStore.liveJobStatus(found.job) };
    return {
      text: JSON.stringify(args.verbose ? job : slimJob(job), null, 2),
      exitCode: cliArgs.JOB_EXIT_CODES[job.status] ?? 1,
    };
  }
  const state = jobStore.loadState(root);
  jobStore.refreshJobs(state);
  const jobs = (state.jobs || []).slice(-20);
  if (!jobs.length) return { text: 'No braid jobs recorded in this repository.', exitCode: 0 };
  const verbose = Boolean(args.verbose);
  const lines = jobs.map((job) => formatStatusRow(job, verbose));
  return {
    text: [verbose ? VERBOSE_HEADER : COMPACT_HEADER, ...lines].join('\n'),
    exitCode: 0,
  };
}

async function modelsOutcome(core, args, cwd) {
  const catalog = await importModule(core.srcDir, 'model-catalog.mjs');
  const target = args.target ? String(args.target).trim().toLowerCase() : null;
  if (target && !catalog.MODEL_TARGETS.includes(target)) {
    return cliFailure(`unknown target "${target}"; expected ${catalog.MODEL_TARGETS.join(', ')}`);
  }
  const result = await catalog.discoverAllModelsAsync({
    targets: target ? [target] : undefined,
    refresh: Boolean(args.refresh),
    fast: args.refresh ? false : args.fast !== false,
  });
  const { config } = core.config.loadEffectiveConfig({
    workspaceRoot: core.jobStore.repoRoot(cwd),
  });
  const payload = { targets: result.targets, defaults: config.defaults, mappings: config.mappings };
  return { text: JSON.stringify(payload, null, 2), exitCode: 0 };
}

async function resultOutcome(core, args, cwd) {
  const { jobStore } = core;
  const root = jobStore.repoRoot(cwd);
  const id = args.id ? String(args.id) : null;
  let job = null;
  let jobRoot = root;
  if (id) {
    const found = jobStore.lookupJob(id, root);
    if (found) {
      job = found.job;
      jobRoot = found.root;
    }
  } else {
    const state = jobStore.loadState(root);
    jobStore.refreshJobs(state);
    job = [...(state.jobs || [])].reverse().find((item) => item.status !== 'running') || null;
  }
  if (!job) {
    return cliFailure(
      id ? `no job "${id}" in this repository` : 'no finished braid jobs in this repository'
    );
  }
  const status = jobStore.liveJobStatus(job);
  if (status === 'running') {
    return cliFailure(
      `job ${job.id} is still running — collect with \`braid wait ${job.id}\` ` +
        `or peek with \`braid observe ${job.id}\``
    );
  }
  if (args.markdown === true) {
    const { buildRedactedMarkdownExport } = await importModule(core.srcDir, 'export-markdown.mjs');
    const exported = buildRedactedMarkdownExport(jobRoot, job.id);
    if (!exported.ok) {
      return cliFailure(exported.error || `failed to export markdown for ${job.id}`);
    }
    return { text: exported.markdown, exitCode: status === 'attention' ? 5 : 0 };
  }
  const { fileExistsRetry } = await importModule(core.srcDir, 'state-lock.mjs');
  if (!fileExistsRetry(job.result_file)) {
    return cliFailure(`job ${job.id} (${status}) has no stored result. Log: ${job.log_file}`);
  }
  const formatted = core.diagnostics.formatSettledJobResponse(job, status, {
    redact: args.redact === true,
  });
  return {
    text: formatted.stdout,
    stderr: formatted.stderr,
    exitCode: status === 'attention' ? 5 : 0,
  };
}

async function worktreeOutcome(core, args, cwd) {
  if (args.action === 'list') {
    const { listManagedWorktrees } = await importModule(core.srcDir, 'worktree.mjs');
    const res = listManagedWorktrees(core.jobStore.repoRoot(cwd));
    return { text: JSON.stringify(res), exitCode: 0 };
  }
  if (args.action !== 'preflight') return null;
  const name = typeof args.name === 'string' ? args.name.trim() : '';
  if (!name) return cliFailure('`worktree preflight` requires `<name|path>`');
  const { preflightManagedWorktree } = await importModule(core.srcDir, 'worktree.mjs');
  const res = preflightManagedWorktree(core.jobStore.repoRoot(cwd), name, {
    targetRef: args.target_ref ? String(args.target_ref) : null,
  });
  return { text: JSON.stringify(res), exitCode: res.ok ? 0 : 1 };
}

async function routeOutcome(core, args, cwd, env) {
  const routing = await importModule(core.srcDir, 'routing.mjs');
  const { config } = core.config.loadEffectiveConfig({ workspaceRoot: cwd });
  const files = Array.isArray(args.files)
    ? args.files.map((item) => String(item))
    : args.files
      ? [String(args.files)]
      : [];
  const result = routing.evaluateRoute(
    {
      cwd,
      scenario: args.scenario ? String(args.scenario) : 'default',
      prompt: args.prompt !== undefined && args.prompt !== null ? String(args.prompt) : '',
      callerHost:
        args.caller_host || env?.BRAID_CALLER_HOST || process.env.BRAID_CALLER_HOST || null,
      requireReadonly: args.readonly === true,
      requireWorktree:
        args.worktree === true ||
        (typeof args.worktree === 'string' && args.worktree.trim() !== ''),
      effort: args.effort ? String(args.effort) : null,
      files,
      sessionId: args.session
        ? String(args.session)
        : env?.BRAID_CALLER_SESSION_ID || process.env.BRAID_CALLER_SESSION_ID || null,
    },
    { config }
  );
  return { text: JSON.stringify(result, null, 2), exitCode: 0 };
}

function flowOutcome(core, args, cwd) {
  if (String(args.action || '').trim() !== 'status') return null;
  const id = args.id ? String(args.id).trim() : '';
  if (!id) return cliFailure('`braid_flow status` requires `id`');
  const root = core.jobStore.repoRoot(cwd);
  const found = core.jobStore.lookupJob(id, root);
  if (!found?.job) return cliFailure(`no flow "${id}" in this repository`);
  if (found.job.target !== 'flow' || !found.job.workflow) {
    return cliFailure(`job "${id}" is not a staged flow`);
  }
  const snapshot = core.flowStatus.buildFlowStatusSnapshot(found.job, {
    status: core.jobStore.liveJobStatus(found.job),
  });
  return { text: JSON.stringify(snapshot, null, 2), exitCode: snapshot.ok ? 0 : 1 };
}

const FAST_RUNNERS = {
  braid_observe: observeOutcome,
  braid_status: statusOutcome,
  braid_models: modelsOutcome,
  braid_result: resultOutcome,
  braid_worktree: worktreeOutcome,
  braid_route: routeOutcome,
  braid_flow: flowOutcome,
};

/**
 * Read-only tools executed in this process instead of `spawn(node, [braidBin, ...])`.
 * Returns `{ exitCode, stdout, stderr }` (CLI-shaped) or `null` when the caller must fall back.
 */
export async function runInProcess(braidBin, name, args = {}, cwd, env = null) {
  const runner = Object.prototype.hasOwnProperty.call(FAST_RUNNERS, name)
    ? FAST_RUNNERS[name]
    : null;
  if (!runner) return null;
  const envKeys =
    name === 'braid_models' || name === 'braid_route' ? MODEL_ENV_KEYS : DISCOVERY_ENV_KEYS;
  if (envDiverges(env, envKeys)) return null;
  const srcDir = resolveSrcDir(braidBin);
  if (!srcDir) return null;
  let outcome;
  try {
    outcome = await runner(await loadCore(srcDir), args || {}, cwd, env);
  } catch (error) {
    // `die()` already wrote its message to stderr; surface it as a normal CLI-shaped failure.
    if (error && (error.alreadyPrinted || error.exitCode !== undefined)) {
      return { exitCode: error.exitCode ?? 1, stdout: '', stderr: error.message };
    }
    return null;
  }
  if (!outcome) return null;
  return { exitCode: outcome.exitCode, stdout: outcome.text || '', stderr: outcome.stderr || '' };
}
