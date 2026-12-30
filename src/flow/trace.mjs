import fs from 'node:fs';
import path from 'node:path';
import { die } from '../cli-args.mjs';
import { collectTransitiveDescendants } from '../commands/cancel-tree.mjs';
import { workspaceTrajectoryDir } from '../config.mjs';
import { liveJobStatus, loadState, lookupJob, repoRoot } from '../job-store.mjs';
import { readTextRetry } from '../state-lock.mjs';
import { atomicJSON } from '../stream-worker.mjs';
import {
  buildStagedGraphSnapshot,
  normalizeStep,
  parseIsoMs,
  renderTraceFooter,
  renderTraceMarkdown,
  summarizeTrace,
  upsertTraceBlock,
} from './trace-render.mjs';
import { validateStagedWorkflowDefinition } from './staged.mjs';

export {
  buildStagedGraphSnapshot,
  renderTraceFooter,
  renderTraceMarkdown,
  summarizeTrace,
  upsertTraceBlock,
};

let nextStageGroupSeq = 0;

function readTraceJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

export function readFlowTraceSummary(rawJob) {
  if (!rawJob || rawJob.target !== 'flow') return null;
  const baseFile = rawJob.result_file || rawJob.spec_file || rawJob.log_file;
  if (!baseFile) return null;
  const tracePath = path.join(path.dirname(baseFile), `${rawJob.id}.trace.json`);
  const data = readTraceJson(tracePath);
  if (!data || !Array.isArray(data.steps) || data.steps.length === 0) return null;
  const originMs = Date.parse(data.startedAt || rawJob.started_at || '') || 0;
  let maxEndMs = Date.parse(data.finishedAt || rawJob.finished_at || '') || originMs;
  const steps = data.steps.slice(0, 60).map((s) => {
    const startMs = Date.parse(s.startedAt || '') || originMs;
    const endMs = Date.parse(s.finishedAt || '') || startMs;
    if (endMs > maxEndMs) maxEndMs = endMs;
    const durMs = Number.isFinite(s.durationMs) ? s.durationMs : Math.max(0, endMs - startMs);
    return {
      stage: s.stage || s.kind || 'step',
      role: s.role || null,
      target: s.target || null,
      model: s.model || null,
      status: s.status || 'done',
      job_id: s.jobId || null,
      offset_ms: originMs > 0 ? Math.max(0, startMs - originMs) : 0,
      duration_ms: Math.max(0, durMs),
    };
  });
  const totalMs = Math.max(
    1,
    maxEndMs - originMs,
    ...steps.map((s) => s.offset_ms + s.duration_ms)
  );
  return {
    flow_name: data.flowName || rawJob.model || 'flow',
    total_ms: totalMs,
    steps,
  };
}

export function createStageGroupId(stage) {
  nextStageGroupSeq += 1;
  return `${stage}#${nextStageGroupSeq}`;
}

export function mergeSpawnedFlowJobs(flowId, steps, root, probe) {
  if (!flowId || !root) return steps;
  let descendants;
  try {
    descendants = collectTransitiveDescendants(flowId, root);
  } catch {
    return steps;
  }
  const recordedIds = new Set(steps.map((s) => s.jobId).filter(Boolean));
  const groupByJobId = new Map(
    steps.filter((s) => s.jobId && s.groupId).map((s) => [s.jobId, s.groupId])
  );
  const spawned = [];
  for (const { job } of descendants) {
    if (job.flow_id !== flowId || !job.parent_job_id || job.parent_job_id === flowId) continue;
    if (recordedIds.has(job.id)) continue;
    const status = liveJobStatus(job, probe);
    const stageBase = job.flow_stage || 'orchestrate';
    const role = job.flow_role || job.target || 'worker';
    spawned.push(
      normalizeStep({
        stage: `${stageBase}:${role}`,
        groupId: groupByJobId.get(job.parent_job_id) || null,
        role,
        target: job.target,
        model: job.model || null,
        effort: job.effort || null,
        jobId: job.id,
        status,
        startedAt: job.started_at || null,
        finishedAt: job.finished_at || null,
      })
    );
  }
  if (!spawned.length) return steps;
  const combined = [...steps, ...spawned].map((step, idx) => ({ step, idx }));
  combined.sort((a, b) => {
    const am = parseIsoMs(a.step.startedAt);
    const bm = parseIsoMs(b.step.startedAt);
    if (Number.isFinite(am) && Number.isFinite(bm) && am !== bm) return am - bm;
    return a.idx - b.idx;
  });
  return combined.map((e) => e.step);
}

function hydrateTraceSteps(traceFile) {
  if (!traceFile || !fs.existsSync(traceFile)) return [];
  try {
    const parsed = JSON.parse(readTextRetry(traceFile));
    return Array.isArray(parsed?.steps) ? parsed.steps : [];
  } catch {
    return [];
  }
}

export function createFlowTrace({
  flowId,
  flowName,
  startedAt = new Date().toISOString(),
  traceFile = null,
  root = null,
}) {
  const steps = hydrateTraceSteps(traceFile);
  let finishedAt = null;
  const rawPayload = () => ({
    version: 1,
    flowId,
    flowName,
    startedAt,
    finishedAt,
    steps: [...steps],
  });
  const flush = () => {
    if (!traceFile) return;
    try {
      fs.mkdirSync(path.dirname(traceFile), { recursive: true });
      atomicJSON(traceFile, rawPayload());
    } catch {}
  };
  const api = {
    flowId,
    flowName,
    startedAt,
    traceFile,
    get steps() {
      return steps;
    },
    record(step) {
      const normalized = normalizeStep(step);
      const idx = normalized.jobId
        ? steps.findIndex((entry) => entry.jobId === normalized.jobId)
        : -1;
      if (idx >= 0) steps[idx] = { ...steps[idx], ...normalized };
      else steps.push(normalized);
      flush();
      return normalized;
    },
    finish(ts = new Date().toISOString(), { flush: shouldFlush = true } = {}) {
      finishedAt = ts;
      if (shouldFlush) flush();
    },
    toJSON(overrideRoot = root) {
      const base = rawPayload();
      const mergedSteps = overrideRoot
        ? mergeSpawnedFlowJobs(flowId, base.steps, overrideRoot)
        : base.steps;
      const enriched = { ...base, steps: mergedSteps };
      return { ...enriched, summary: summarizeTrace(enriched) };
    },
    toMarkdown() {
      return renderTraceMarkdown(api.toJSON());
    },
    upsertIn(doc) {
      return upsertTraceBlock(doc, api.toMarkdown());
    },
    toFooter() {
      return renderTraceFooter(api.toJSON());
    },
  };
  return api;
}

export function recordTraceStep(ctx, step) {
  if (ctx?.closed) return;
  // staged-runner 直接传 trace 对象，primitives/runtime 传 ctx；两者都要接受。
  const trace = typeof ctx?.trace?.record === 'function' ? ctx.trace : ctx;
  if (trace && typeof trace.record === 'function') trace.record(step);
}

export function traceFilePath(flowId, root = repoRoot()) {
  // Read-only: `doctor --check`, exports and UI reads must not create the trajectory dir.
  return path.join(workspaceTrajectoryDir(root), 'jobs', `${flowId}.trace.json`);
}

export function saveFlowTrace(trace, root = repoRoot()) {
  if (!trace?.flowId) return null;
  trace.finish(undefined, { flush: false });
  const file = traceFilePath(trace.flowId, root);
  const diskPayload = { ...trace.toJSON(root) };
  delete diskPayload.summary;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  atomicJSON(file, diskPayload);
  return file;
}

function readSpecWorkflowDefinition(specFile) {
  if (!specFile) return null;
  try {
    const spec = JSON.parse(fs.readFileSync(specFile, 'utf8'));
    return spec?.workflow_definition || null;
  } catch {
    return null;
  }
}

/**
 * Rebuild the DAG graph snapshot for a staged job from its frozen spec (or the live stage list),
 * so `braid flow trace` always mirrors the latest workflow phase without persisting a copy.
 */
export function buildJobGraphSnapshot(job) {
  if (!job?.workflow) return null;
  const wf = job.workflow;
  const rawDef = readSpecWorkflowDefinition(job.spec_file);
  let def = null;
  if (rawDef) {
    try {
      def = validateStagedWorkflowDefinition(rawDef);
    } catch {
      def = null;
    }
  }
  if (!def) {
    def = {
      stages: (Array.isArray(wf.stages) ? wf.stages : []).map((s) => ({
        key: s.key,
        title: s.title || s.key,
        tasks: [],
      })),
    };
  }
  if (!def.stages.length) return null;
  return buildStagedGraphSnapshot(def, wf);
}

function resolveFlowRecord(flowId, root) {
  if (flowId) {
    const found = lookupJob(flowId, root);
    if (!found) die(`no flow "${flowId}" recorded in this repository`);
    return found;
  }
  const latestFlow = [...(loadState(root).jobs || [])].reverse().find((j) => j.target === 'flow');
  if (!latestFlow) die('no braid flows recorded in this repository');
  return { job: latestFlow, root };
}

export function loadFlowTrace(flowId, root = repoRoot(), probe) {
  const { job, root: jobRoot } = resolveFlowRecord(flowId, root);
  if (job.target !== 'flow') {
    die(`job "${job.id}" is a "${job.target}" job, not a flow (pass a flow-xxxx id)`);
  }
  const graph = buildJobGraphSnapshot(job);
  const withGraph = (payload) => ({ ...payload, ...(graph ? { graph } : {}) });
  const savedPath = traceFilePath(job.id, jobRoot);
  if (fs.existsSync(savedPath)) {
    const parsed = JSON.parse(readTextRetry(savedPath));
    const steps = mergeSpawnedFlowJobs(job.id, parsed.steps || [], jobRoot, probe);
    const enriched = withGraph({ ...parsed, steps });
    return { ...enriched, summary: summarizeTrace(enriched) };
  }
  // Staged flows carry their DAG in `job.workflow`, so a graph is renderable before any step is
  // written and after every rerun/cancel/skip — never depend on a `.trace.json` step existing.
  if (liveJobStatus(job, probe) === 'running' || graph) {
    const base = withGraph({
      version: 1,
      flowId: job.id,
      flowName: job.model || 'flow',
      startedAt: job.started_at || null,
      finishedAt: job.finished_at || null,
      steps: [],
    });
    return { ...base, summary: summarizeTrace(base) };
  }
  die(`trace file not found for flow "${job.id}" (${savedPath})`);
}

export function runFlowTraceCommand(opts, flowId) {
  const data = loadFlowTrace(flowId, repoRoot(process.cwd()));
  if (opts.json) {
    process.stdout.write(JSON.stringify(data, null, 2) + '\n');
    return;
  }
  if (opts.markdown) {
    process.stdout.write(renderTraceMarkdown(data) + '\n');
    return;
  }
  const footer = renderTraceFooter(data);
  const text = footer || `Flow ${data.flowId} (${data.flowName}): no recorded steps.`;
  process.stdout.write(text + '\n');
}
