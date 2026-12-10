/* Auxiliary `braid flow` subcommands (list / spawn / approve / resume) plus the display
   formatters the run path shares, split out so commands/flow.mjs keeps the worker under the cap. */
import fs from 'node:fs';
import path from 'node:path';
import {
  DEFAULT_FLOW_TIMEOUT,
  die,
  readTaskPrompt,
  resolveWaitBudgetMs,
  validateSendTimeout,
} from '../cli-args.mjs';
import { formatStandingInstructions } from '../envelope.mjs';
import { repairArtifact } from '../flow/checkpoint.mjs';
import { FlowError } from '../flow/errors.mjs';
import { listFlows } from '../flow/loader.mjs';
import { resumeStagedFlowWorker } from '../flow/staged-runner.mjs';
import { launchDetachedJob } from '../job-worker.mjs';
import { lookupJob, liveJobStatus, repoRoot } from '../job-store.mjs';
import { isProcessIdentityAlive } from '../process-tree.mjs';
import { isInSameRepoFamily } from '../repo-family.mjs';
import { waitForSingleJob } from './lifecycle.mjs';

export const WAIT_TEARDOWN_GRACE_MS = 30_000;

export function formatFlowOutput(output) {
  if (output == null) return 'Status: DONE\n';
  if (typeof output === 'string') return output.trimEnd() + '\n';
  if (typeof output === 'object') {
    if (output.kind === 'refine' && typeof output.text === 'string') {
      const tag = String(output.verdict || 'done').toUpperCase();
      const fb =
        !output.passed && output.feedback && output.feedback !== output.summary
          ? `\nFeedback: ${output.feedback}\n`
          : '';
      return (
        `[Refine: ${tag} in ${output.rounds} fix round(s) — ${output.summary || ''}]${fb}\n\n` +
        `${output.text.trimEnd()}\n`
      );
    }
    if (typeof output.text === 'string') return output.text.trimEnd() + '\n';
    return JSON.stringify(output, null, 2) + '\n';
  }
  return String(output) + '\n';
}

// --- `braid flow list` & `braid flow spawn` ---

export function cmdFlowList(opts) {
  const root = repoRoot(process.cwd());
  const flows = listFlows(root);
  if (opts.json) {
    process.stdout.write(JSON.stringify({ workspace: root, flows }, null, 2) + '\n');
    return;
  }
  if (!flows.length) {
    process.stdout.write(
      `No flows found in ${path.join(root, '.braid', 'flows')} or ~/.braid/flows.\n`
    );
    return;
  }
  for (const f of flows) {
    const note = f.shadowed ? ' (shadowed by workspace)' : '';
    process.stdout.write(`${f.name} [${f.scope}] -> ${f.path}${note}\n`);
  }
}

function verifyActiveJob(job, label) {
  if (!job || liveJobStatus(job) !== 'running') {
    return `cannot spawn worker: ${label} is no longer running`;
  }
  if (job.cancel_requested_at || (job.spec_file && fs.existsSync(`${job.spec_file}.cancel`))) {
    return `cannot spawn worker: ${label} cancellation is in progress`;
  }
  if (
    Number.isInteger(job.pid) &&
    job.pid > 1 &&
    !isProcessIdentityAlive(job.pid, job.worker_identity || null)
  ) {
    return `cannot spawn worker: ${label} process (pid ${job.pid}) is no longer active`;
  }
  return null;
}

function checkRosterOwnerActive(roster, lookupRoot) {
  if (roster.flow_id) {
    const err = verifyActiveJob(
      lookupJob(roster.flow_id, lookupRoot)?.job,
      `owning flow "${roster.flow_id}"`
    );
    if (err) return err;
  }
  const leadId = process.env.BRAID_PARENT_JOB_ID || null;
  if (leadId && leadId !== roster.flow_id) {
    const err = verifyActiveJob(lookupJob(leadId, lookupRoot)?.job, `owning lead job "${leadId}"`);
    if (err) return err;
  }
  if (
    Number.isInteger(roster.owner_pid) &&
    roster.owner_pid > 1 &&
    !isProcessIdentityAlive(roster.owner_pid, roster.owner_identity || null)
  ) {
    return `cannot spawn worker: owning flow process (pid ${roster.owner_pid}) is no longer active`;
  }
  return null;
}

function loadValidatedRosterWorker(workerName, cwd, currentRoot) {
  const rosterPath = process.env.BRAID_FLOW_ROSTER;
  if (!rosterPath || !fs.existsSync(rosterPath)) {
    die('`braid flow spawn` must be called inside a running `orchestrate()` lead session');
  }
  const roster = JSON.parse(fs.readFileSync(rosterPath, 'utf8'));
  const lookupRoot = roster.repo_root || currentRoot;
  if (
    roster.repo_root &&
    !isInSameRepoFamily(cwd, currentRoot, roster.repo_root, { fresh: true })
  ) {
    die(
      `cannot spawn worker from "${currentRoot}": ` +
        `outside repository family of "${roster.repo_root}"`
    );
  }
  const worker = roster?.workers?.[workerName];
  if (!worker) {
    const valid = Object.keys(roster?.workers || {}).join(', ') || 'none';
    die(`unknown worker "${workerName}" (available in roster: ${valid})`);
  }
  const ownerErr = checkRosterOwnerActive(roster, lookupRoot);
  if (ownerErr) die(ownerErr);
  return { roster, worker };
}

export function cmdFlowSpawn(opts, workerName) {
  if (!workerName) die('`braid flow spawn` requires `<worker-name>`');
  const cwd = process.cwd();
  const currentRoot = repoRoot(cwd);
  const task = readTaskPrompt(opts);
  const { roster, worker } = loadValidatedRosterWorker(workerName, cwd, currentRoot);
  const timeout = validateSendTimeout(
    opts.timeout !== undefined ? opts.timeout : worker.timeout || undefined
  );

  const parts = [];
  const standing = formatStandingInstructions(worker.instructions);
  if (standing) parts.push(standing);
  const roleDesc = worker.description ? ` — ${worker.description}` : '';
  parts.push(`[Assigned Worker: ${worker.name}${roleDesc}]`, task);

  const fallbackConfig = opts.config ? path.resolve(cwd, opts.config) : null;
  const record = launchDetachedJob({
    target: worker.target,
    prompt: parts.join('\n\n'),
    readonly: Boolean(worker.readonly),
    permissions: roster.permissions || null,
    explicitConfigPath: roster.explicit_config_path || fallbackConfig,
    model: worker.model || undefined,
    effort: worker.effort || undefined,
    timeout,
    flowMeta: {
      flowId: roster.flow_id || process.env.BRAID_FLOW_ID || null,
      parentJobId: process.env.BRAID_PARENT_JOB_ID || null,
      flowStage: roster.stage || 'orchestrate',
      flowRole: worker.name,
      ownerPid: roster.owner_pid || null,
      ownerIdentity: roster.owner_identity || null,
    },
    cwd,
  });

  if (opts.json) {
    process.stdout.write(
      JSON.stringify({
        job_id: record.id,
        worker: worker.name,
        target: record.target,
        status: record.status,
        readonly: record.readonly,
        permissions: record.permissions,
        model: record.model,
        effort: record.effort,
      }) + '\n'
    );
    return;
  }
  process.stdout.write(
    `Job ${record.id} started (worker=${worker.name}, target=${record.target}, ` +
      `model=${record.model || 'default'}).\nCollect with: braid wait ${record.id}\n`
  );
}

// --- `braid flow` CLI entrypoint ---

export async function cmdFlowApproveOrResume(opts, first) {
  const flowId = opts._[1] || opts.id;
  if (!flowId) die(`\`flow ${first}\` requires \`<flow-id>\``);
  const stageKey = first === 'approve' ? opts._[2] || null : null;
  const cwdRoot = repoRoot(process.cwd());
  const res = resumeStagedFlowWorker(flowId, cwdRoot, {
    approveStageKey: first === 'approve' ? stageKey : null,
    approvedVia: 'cli',
  });
  if (!res.ok) {
    const why = res.error || `Failed to ${first} workflow ${flowId}`;
    if (/not found/iu.test(why)) {
      throw new FlowError('unknown_flow', {
        why,
        expected: 'an existing flow id',
        nextSteps: ['braid flow list'],
      });
    }
    die(why);
  }
  if (opts.json) {
    process.stdout.write(JSON.stringify(res) + '\n');
    return;
  }
  if (opts.wait) {
    const foundJob = lookupJob(flowId, cwdRoot)?.job;
    const waitTimeout = opts.timeout || foundJob?.timeout || DEFAULT_FLOW_TIMEOUT;
    const budget = resolveWaitBudgetMs(waitTimeout, WAIT_TEARDOWN_GRACE_MS);
    return waitForSingleJob(flowId, { root: cwdRoot, budget, cancelOnSignal: true });
  }
  process.stdout.write(`Workflow ${flowId} resumed (${res.approved_stage || 'running'}).\n`);
}

/** `braid flow repair <artifact> <base-checksum>`: re-read, re-hash, re-verify one artifact. */
export function cmdFlowRepair(opts) {
  const artifact = opts._[1];
  const baseChecksum = opts._[2] || null;
  if (!artifact) die('`flow repair` requires `<artifact-path> <base-checksum>`');
  const workspace = repoRoot(process.cwd());
  const result = repairArtifact({ workspace, artifact, baseChecksum });
  if (opts.json) {
    process.stdout.write(JSON.stringify(result, null, 2) + '\n');
  } else {
    process.stdout.write(
      `Artifact ${result.artifact} verified (sha256 ${result.reverify.checksum}).\n`
    );
  }
  if (!result.reverify.ok) process.exitCode = 1;
}

export function reportFlowStarted(created, resolved, timeout, opts) {
  if (opts.json) {
    process.stdout.write(
      JSON.stringify({
        job_id: created.id,
        flow_id: created.id,
        flow: resolved.name,
        flow_file: resolved.filePath,
        target: 'flow',
        status: 'running',
        permissions: created.record.permissions,
        timeout,
        started_at: created.record.started_at,
      }) + '\n'
    );
    return;
  }
  process.stdout.write(
    `Flow ${created.id} started (flow=${resolved.name}, timeout=${timeout}).\n` +
      `Collect with: braid wait ${created.id}\n`
  );
}
