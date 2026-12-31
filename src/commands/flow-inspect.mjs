/* Auxiliary `braid flow` subcommands (list / spawn / approve / resume) plus the display
   formatters the run path shares, split out so commands/flow.mjs keeps the worker under the cap. */
import fs from 'node:fs';
import path from 'node:path';
import {
  DEFAULT_CANCEL_GRACE_MS,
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
import { nativeFlow } from '../flow/native.mjs';
import { buildFlowStatusSnapshot } from '../flow/status.mjs';
import {
  cancelStagedFlowRun,
  rerunStagedFlowWorker,
  resumeStagedFlowWorker,
} from '../flow/staged-runner.mjs';
import { renderDagText } from '../flow/trace-render.mjs';
import { validateFlowFile } from '../flow/validate.mjs';
import { launchDetachedJob } from '../job-worker.mjs';
import { lookupJob, liveJobStatus, repoRoot, workspaceStateDir } from '../job-store.mjs';
import { createWorkerProbe } from '../process-tree.mjs';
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

function verifyActiveJob(job, label, probe) {
  if (!job || liveJobStatus(job, probe) !== 'running') {
    return `cannot spawn worker: ${label} is no longer running`;
  }
  if (job.cancel_requested_at || (job.spec_file && fs.existsSync(`${job.spec_file}.cancel`))) {
    return `cannot spawn worker: ${label} cancellation is in progress`;
  }
  return null;
}

function checkRosterOwnerActive(roster, flow, lead) {
  const probe = createWorkerProbe();
  if (roster.flow_id) {
    const err = verifyActiveJob(flow, `owning flow "${roster.flow_id}"`, probe);
    if (err) return err;
  }
  const leadId = process.env.BRAID_PARENT_JOB_ID || null;
  if (leadId && leadId !== roster.flow_id) {
    const err = verifyActiveJob(lead, `owning lead job "${leadId}"`, probe);
    if (err) return err;
  }
  if (
    Number.isInteger(roster.owner_pid) &&
    roster.owner_pid > 1 &&
    ['exited', 'reused'].includes(
      probe({ pid: roster.owner_pid, worker_identity: roster.owner_identity }).state
    )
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
  const leadId = process.env.BRAID_PARENT_JOB_ID;
  const flow = roster.flow_id && lookupJob(roster.flow_id, lookupRoot)?.job;
  const lead = leadId && leadId !== roster.flow_id && lookupJob(leadId, lookupRoot)?.job;
  const ownerErr = checkRosterOwnerActive(roster, flow, lead);
  if (ownerErr) die(ownerErr);
  return { roster, worker, flow, lead, rosterPath };
}

export function cmdFlowSpawn(opts, workerName) {
  if (!workerName) die('`braid flow spawn` requires `<worker-name>`');
  const cwd = process.cwd();
  const currentRoot = repoRoot(cwd);
  const task = readTaskPrompt(opts);
  const { roster, worker, flow, lead, rosterPath } = loadValidatedRosterWorker(
    workerName,
    cwd,
    currentRoot
  );
  const timeout = validateSendTimeout(
    opts.timeout !== undefined ? opts.timeout : worker.timeout || undefined
  );

  // Older ad-hoc rosters predate managed flow/lead identity. Never bypass a native denial.
  let action;
  if (flow && roster.owner_identity && roster.repo_root) {
    const root = roster.repo_root;
    const payload = () => ({
      path: rosterPath,
      name: workerName,
      prompt: task,
      host: {
        root,
        currentRoot,
        cwd,
        familyRoots: [currentRoot],
        jobsDir: path.join(workspaceStateDir(root), 'jobs'),
        flowId: process.env.BRAID_FLOW_ID || flow.id,
        ownerPid: flow.pid,
        ownerIdentity: roster.owner_identity,
        flow: {
          id: flow.id,
          status: flow.status,
          cancel_requested_at: flow.cancel_requested_at,
          readonly: flow.readonly,
          permissions:
            flow.permissions === 'unrestricted' && !roster.permissions ? null : flow.permissions,
        },
        lead: lead && {
          id: lead.id,
          status: lead.status,
          cancel_requested_at: lead.cancel_requested_at,
          readonly: lead.readonly,
          flow_id: lead.flow_id,
          flow_role: lead.flow_role,
          flow_stage: lead.flow_stage,
        },
      },
    });
    action = nativeFlow('orchestrate_spawn', payload, { strict: true });
  }

  const parts = [];
  const standing = formatStandingInstructions(worker.instructions);
  if (standing) parts.push(standing);
  const roleDesc = worker.description ? ` — ${worker.description}` : '';
  parts.push(`[Assigned Worker: ${worker.name}${roleDesc}]`, task);

  const fallbackConfig = opts.config ? path.resolve(cwd, opts.config) : null;
  const record = launchDetachedJob({
    target: action?.target ?? worker.target,
    prompt: parts.join('\n\n'),
    readonly: action?.readonly ?? Boolean(worker.readonly),
    permissions: action?.permissions || roster.permissions || null,
    explicitConfigPath: action?.explicitConfigPath || roster.explicit_config_path || fallbackConfig,
    model: action?.model || worker.model || undefined,
    effort: action?.effort || worker.effort || undefined,
    timeout,
    flowMeta: action?.flowMeta ?? {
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
  const cwdRoot = repoRoot(process.cwd());
  const res = resumeStagedFlowWorker(flowId, cwdRoot, {
    // 空串表示批准唯一待审阶段，null 表示显式 resume。
    approveStageKey: first === 'approve' ? opts._[2] || '' : null,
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

/** `braid flow cancel <flow-id> [--json]`: cancel the checkpoint, then the live worker tree. */
export async function cmdFlowCancel(opts) {
  const flowId = opts._[1] || opts.id;
  if (!flowId) die('`flow cancel` requires `<flow-id>`');
  const cwdRoot = repoRoot(process.cwd());
  const found = lookupJob(flowId, cwdRoot);
  if (!found?.job) {
    throw new FlowError('unknown_flow', {
      why: `Flow job "${flowId}" not found.`,
      expected: 'an existing flow id',
      nextSteps: ['braid flow list'],
    });
  }
  const targetRoot = found.root;
  // Bump the checkpoint first so a late worker write can never land on the canceled record.
  const canceled = await cancelStagedFlowRun(flowId, targetRoot, {
    graceMs: DEFAULT_CANCEL_GRACE_MS,
  });
  if (!canceled.ok) die(canceled.error);
  const finalStatus = canceled.already_terminal ? canceled.status : 'canceled';
  if (opts.json) {
    process.stdout.write(
      JSON.stringify({
        ok: true,
        flow_id: flowId,
        status: finalStatus,
        was_running: canceled.was_running,
        ...(canceled.already_terminal ? { already_terminal: true } : {}),
        execution_seq: canceled.execution_seq,
      }) + '\n'
    );
    return;
  }
  process.stdout.write(
    canceled.already_terminal
      ? `Workflow ${flowId} is already ${finalStatus}.\n`
      : `Workflow ${flowId} canceled.\n`
  );
}

/** `braid flow status <flow-id> [--json]`: read-only workflow/stage/approval snapshot. */
export function cmdFlowStatus(opts) {
  const flowId = opts._[1] || opts.id;
  if (!flowId) die('`flow status` requires `<flow-id>`');
  const root = repoRoot(process.cwd());
  const found = lookupJob(flowId, root);
  if (!found?.job) {
    throw new FlowError('unknown_flow', {
      why: `Flow job "${flowId}" not found.`,
      expected: 'an existing flow id',
      nextSteps: ['braid flow list'],
    });
  }
  if (found.job.target !== 'flow' || !found.job.workflow) {
    die(`job "${flowId}" is not a staged checkpointed workflow`);
  }
  const snapshot = buildFlowStatusSnapshot(found.job, {
    root: found.root,
    status: liveJobStatus(found.job),
  });
  if (opts.json) {
    process.stdout.write(JSON.stringify(snapshot, null, 2) + '\n');
    return;
  }
  const lines = [
    `Flow ${snapshot.flow_id}: ${snapshot.status} (phase=${snapshot.phase || 'unknown'})`,
    ...snapshot.stages.map(
      (s) =>
        `  - ${s.key}: ${s.phase}` +
        (s.depends_on?.length ? ` after [${s.depends_on.join(', ')}]` : '') +
        (s.readonly ? ' readonly' : '') +
        (s.worktrees?.length ? ` worktree:${s.worktrees.join(',')}` : '')
    ),
  ];
  if (snapshot.waiting_stages.length) {
    lines.push(`Waiting approval: ${snapshot.waiting_stages.join(', ')}`);
  }
  if (snapshot.terminal_summary) lines.push('', snapshot.terminal_summary);
  process.stdout.write(lines.join('\n') + '\n');
}

/** `braid flow rerun <flow-id> --from <stage> [--wait] [--json]`: rerun downstream stages only. */
export async function cmdFlowRerun(opts) {
  const flowId = opts._[1] || opts.id;
  if (!flowId) die('`flow rerun` requires `<flow-id>`');
  if (!opts.from) die('`flow rerun` requires `--from <stage>`');
  const cwdRoot = repoRoot(process.cwd());
  const res = rerunStagedFlowWorker(flowId, cwdRoot, { fromStageKey: opts.from });
  if (!res.ok) {
    const why = res.error || `Failed to rerun workflow ${flowId}`;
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
  process.stdout.write(
    `Workflow ${flowId} rerun from stage "${res.from_stage}" (execution ${res.execution_seq}).\n`
  );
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

/** `braid flow validate <name|path> [--config <path>] [--json]`: zero-token static check. */
export async function cmdFlowValidate(opts) {
  const specifier = opts._[1];
  if (!specifier) die('`flow validate` requires `<flow-name-or-path.mjs>`');
  const workspaceRoot = repoRoot(process.cwd());
  const explicitConfigPath = opts.config ? path.resolve(process.cwd(), opts.config) : null;
  const result = await validateFlowFile(specifier, { workspaceRoot, explicitConfigPath });

  if (opts.json) {
    process.stdout.write(JSON.stringify(result, null, 2) + '\n');
  } else {
    const lines = [];
    const name = result.name || specifier;
    const kind = result.kind || 'unknown';
    lines.push(`Flow ${name} (${kind}): ${result.ok ? 'VALID' : 'INVALID'}`);
    if (result.kind === 'staged') {
      if (result.stage_count !== undefined) {
        lines.push(`Stages: ${result.stage_count} · Tasks: ${result.task_count}`);
      }
      if (result.definition_hash) lines.push(`Definition hash: ${result.definition_hash}`);
      if (result.targets?.length) {
        lines.push('Targets:');
        for (const t of result.targets) {
          const notes = [t.enabled ? null : 'disabled', t.binary_found ? null : 'binary missing'];
          const suffix = notes.filter(Boolean).length
            ? ` (${notes.filter(Boolean).join(', ')})`
            : '';
          lines.push(`  - ${t.id}${suffix}`);
        }
      }
      if (result.stages?.length) lines.push('', renderDagText({ stages: result.stages }));
    } else if (result.kind === 'functional') {
      lines.push(`Note: ${result.note}`);
    }
    for (const w of result.warnings || []) {
      lines.push(`warning [${w.code}]${w.target ? ` ${w.target}` : ''}: ${w.message}`);
    }
    for (const e of result.errors || []) {
      lines.push(`error [${e.code}]${e.target ? ` ${e.target}` : ''}: ${e.message}`);
    }
    process.stdout.write(lines.join('\n') + '\n');
  }
  if (!result.ok) process.exitCode = 1;
}
