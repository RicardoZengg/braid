import fs from 'node:fs';
import path from 'node:path';
import { stripDeliverableFooter } from './envelope.mjs';
import { detectSensitiveMatches, redactSensitiveText } from './guardrails.mjs';
import { formatDuration, renderTraceMarkdown, shortModelLabel } from './flow/trace-render.mjs';
import { loadFlowTrace, traceFilePath } from './flow/trace.mjs';
import {
  loadTrajectoryJobs,
  hasCurrentResult,
  liveJobStatus,
  extractWorkspaceDeltaPaths,
  readFinalStatusMeta,
  repoRoot,
} from './job-store.mjs';
import { invokeNativeReadonlyQuery, resolveCoreBackend } from './native-core.mjs';
import { resolveFamilyTrajectories } from './repo-family.mjs';
import { collectFlowChildIds, collectThreadJobIds } from './session-tree.mjs';
import { readTextRetry } from './state-lock.mjs';

function readArtifact(file) {
  if (!file) return '';
  try {
    return readTextRetry(file);
  } catch {
    return '';
  }
}

function jobPrompt(job) {
  const specText = readArtifact(job.spec_file);
  if (specText) {
    try {
      const parsed = JSON.parse(specText);
      if (parsed && typeof parsed.prompt === 'string') return parsed.prompt;
    } catch {}
  }
  return job.prompt || '';
}

function jobDuration(job) {
  const start = Date.parse(job.started_at);
  const end = job.finished_at ? Date.parse(job.finished_at) : Date.now();
  return Number.isFinite(start) && Number.isFinite(end) ? formatDuration(end - start) : 'unknown';
}

function metadata(job, probe, status = liveJobStatus(job, probe)) {
  const lines = [
    `- Job: ${job.id}`,
    `- Status: ${status}`,
    `- Target/model: ${job.target}/${shortModelLabel(job.model, job.target, job.effort)}`,
    `- Duration: ${jobDuration(job)}`,
  ];
  if (job.branch || job.worktree_branch)
    lines.push(`- Branch: ${job.branch || job.worktree_branch}`);
  if (job.worktree_path) {
    const label =
      job.worktree_name || job.worktree_branch || String(job.worktree_path).split(/[\\/]/u).pop();
    lines.push(`- Worktree: ${label}`);
  }
  return lines.join('\n');
}

function verificationLine(job) {
  const v = job.verification;
  if (!v) return `- ${job.id}: --verify not recorded`;
  const status = v.ok ? 'PASS' : v.timed_out ? 'FAIL (timeout)' : 'FAIL';
  return `- ${job.id}: --verify **${status}** — ${v.command}`;
}

function changedFiles(jobs) {
  const files = new Set();
  for (const job of jobs) {
    for (const file of extractWorkspaceDeltaPaths(job)) files.add(file);
  }
  return [...files].map((file) => `- ${file}`).join('\n') || 'None recorded.';
}

function mermaidLabel(value) {
  return String(value).replace(/[&<>"\r\n]/gu, (char) => {
    if (char === '\r' || char === '\n') return ' ';
    return `#${char.charCodeAt(0)};`;
  });
}

function threadDiagram(jobs) {
  const nodes = new Map(jobs.map((job, index) => [job.id, `t${index}`]));
  const lines = ['```mermaid', 'flowchart LR'];
  for (const job of jobs) {
    lines.push(`  ${nodes.get(job.id)}["${mermaidLabel(`${job.id} · ${job.target}`)}"]`);
    for (const [field, label] of [
      ['continued_from', 'continue'],
      ['restarted_from', 'restart'],
      ['handed_off_from', 'handoff'],
    ]) {
      if (nodes.has(job[field])) {
        lines.push(`  ${nodes.get(job[field])} -->|${label}| ${nodes.get(job.id)}`);
      }
    }
  }
  return [...lines, '```'].join('\n');
}

function renderedFiles(files) {
  return files.map((file) => `- ${file}`).join('\n') || 'None recorded.';
}

function renderTurn(job, index, redact, probe, evidence) {
  return [
    `## Turn ${index + 1}: ${redact(job.id)}`,
    redact(metadata(job, probe, evidence?.status)),
    '',
    '### Verification',
    redact(verificationLine(evidence ?? job)),
    '',
    '### Changed files',
    redact(evidence ? renderedFiles(evidence.files) : changedFiles([job])),
    '',
    '### Prompt',
    redact(evidence?.prompt ?? jobPrompt(job)) || '(Prompt unavailable.)',
    '',
    '### Reply',
    redact(evidence?.reply ?? jobReply(job)) || '(Reply unavailable.)',
  ].join('\n');
}

// Traces are written next to the job artifacts (`<trajectory>/jobs/`), which is also where
// traceFilePath() points for a live repo — prefer the artifact dir so legacy dirs still resolve.
function flowTraceFile(job, root) {
  const base = job.result_file || job.spec_file || job.log_file;
  if (base) return path.join(path.dirname(base), `${job.id}.trace.json`);
  return root ? traceFilePath(job.id, root) : '';
}

function jobReply(job) {
  return hasCurrentResult(job) ? stripDeliverableFooter(readArtifact(job.result_file)) : '';
}

function renderFlow(job, root, allJobs, redact, { trajectoryDir = null, probe, evidence } = {}) {
  const turn = evidence?.turns[0];
  const prompt = redact(turn?.prompt ?? jobPrompt(job));
  const lines = [
    `# Flow debrief: ${redact(job.flow_name || job.model || job.id)}`,
    '',
    redact(metadata(job, probe, turn?.status)),
    '',
    '## Prompt',
    prompt.length > 2000 ? prompt.slice(0, 2000) + '\n[Prompt excerpt truncated]' : prompt,
  ];
  // loadFlowTrace() 报告缺失文件时会写 stderr，导出前先检查以支持旧任务。
  const traceFile = flowTraceFile(job, root);
  if (traceFile && fs.existsSync(traceFile)) {
    // A legacy dir has no repo root to look the flow up in: read the saved trace directly.
    // `loadFlowTrace` would re-hash `job.cwd` and `die()` when the trajectory moved.
    const trace =
      trajectoryDir || !root
        ? JSON.parse(readTextRetry(traceFile))
        : loadFlowTrace(job.id, root, probe);
    // 在 trace renderer 截短单元格前脱敏，避免留下密钥片段。
    const redactedTrace = JSON.parse(
      JSON.stringify(trace, (_key, value) => (typeof value === 'string' ? redact(value) : value))
    );
    lines.push('', renderTraceMarkdown(redactedTrace));
  }
  if (job.workflow) {
    const flow = evidence?.flow;
    const childIds = flow ? null : new Set(collectFlowChildIds(allJobs, job));
    const children = flow?.checks ?? allJobs.filter((child) => childIds.has(child.id));
    lines.push('', '## Stages');
    for (const stage of flow?.stages ?? job.workflow.stages ?? []) {
      lines.push(
        redact(
          `- [${stage.phase === 'done' ? 'x' : ' '}] ${stage.title} (${stage.key}): ${stage.phase}`
        )
      );
    }
    const files = flow ? renderedFiles(flow.files) : changedFiles(children);
    lines.push('', '## Changed files', redact(files), '', '## Verification');
    lines.push(...children.map((child) => redact(verificationLine(child))));
    if (!children.length) lines.push('No child verification recorded.');
  }
  lines.push('', '## Result', redact(turn?.reply ?? jobReply(job)) || '(Result unavailable.)');
  return lines.join('\n');
}

export function buildRedactedMarkdownExport(
  workspaceInput,
  jobId,
  { includeThread = true, trajectoryDir = null, probe } = {}
) {
  const records = new Map();
  // Legacy trajectories can have `workspace_root: null` and jobs without a cwd: never resolve
  // a repo root from a null workspace (it would throw) when a trajectory dir is provided.
  const fallbackRoot = workspaceInput
    ? repoRoot(workspaceInput)
    : trajectoryDir
      ? null
      : repoRoot();
  const families = trajectoryDir
    ? [{ trajectory_dir: trajectoryDir, workspace_root: fallbackRoot }]
    : resolveFamilyTrajectories(fallbackRoot);
  for (const family of families) {
    for (const job of loadTrajectoryJobs(family.trajectory_dir, { strict: true })) {
      if (!records.has(job.id)) {
        records.set(job.id, { job, root: job.cwd || family.workspace_root });
      }
    }
  }
  const found = records.get(jobId);
  if (!found) return { ok: false, error: `Job "${jobId}" not found.` };
  const { job, root } = found;
  const allJobs = [...records.values()].map((record) => record.job);
  let redactedMatches = 0;
  const redact = (text) => {
    redactedMatches += detectSensitiveMatches(text).count;
    return redactSensitiveText(text);
  };
  // Only open artifacts belonging to the selected thread. Flow children contribute checks/files.
  const flow = job.target === 'flow';
  const ids = new Set(
    flow
      ? [job.id, ...collectFlowChildIds(allJobs, job)]
      : includeThread
        ? collectThreadJobIds(allJobs, job)
        : [job.id]
  );
  const selected = allJobs.filter((entry) => ids.has(entry.id));
  let evidence = null;
  if (resolveCoreBackend() !== 'js' && selected.every((j) => j.target && j.status)) {
    const entries = selected.map((entry) => {
      const row = { job: entry };
      const final = readFinalStatusMeta(entry);
      if (final) row.final = final;
      if (!flow || entry === job) {
        row.inspection = { status: liveJobStatus(entry, probe) };
        row.spec = { prompt: jobPrompt(entry) };
        row.result = jobReply(entry);
      }
      return row;
    });
    evidence = invokeNativeReadonlyQuery('query.export', {
      entries,
      id: job.id,
      thread: Boolean(includeThread),
    });
    if (evidence) redactedMatches = evidence.redacted_matches;
  }
  let markdown;
  let turnCount = 1;
  if (flow) {
    markdown = renderFlow(job, root, allJobs, redact, { trajectoryDir, probe, evidence });
  } else {
    const turns = selected.sort((a, b) =>
      String(a.started_at || '').localeCompare(String(b.started_at || ''))
    );
    turnCount = turns.length;
    const sections = [`# Delegation debrief: ${redact(job.id)}`, ''];
    if (turns.length > 1) sections.push(redact(threadDiagram(turns)), '');
    sections.push(
      ...turns.map((turn, index) => renderTurn(turn, index, redact, probe, evidence?.turns[index]))
    );
    markdown = sections.join('\n\n');
  }
  markdown = redact(markdown).trimEnd() + '\n';
  return {
    ok: true,
    job_id: job.id,
    kind: job.target === 'flow' ? 'flow' : 'thread',
    turn_count: turnCount,
    redacted_matches: redactedMatches,
    redacted_count: redactedMatches,
    filename: `braid-debrief-${job.id}.md`,
    markdown,
  };
}
