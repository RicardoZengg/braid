import fs from 'node:fs';
import { detectSensitiveMatches, redactSensitiveText } from './guardrails.mjs';
import { formatDuration, renderTraceMarkdown, shortModelLabel } from './flow/trace-render.mjs';
import { loadFlowTrace, traceFilePath } from './flow/trace.mjs';
import { loadTrajectoryJobs, liveJobStatus, repoRoot } from './job-store.mjs';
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

function metadata(job) {
  const lines = [
    `- Job: ${job.id}`,
    `- Status: ${liveJobStatus(job)}`,
    `- Target/model: ${job.target}/${shortModelLabel(job.model, job.target, job.effort)}`,
    `- Duration: ${jobDuration(job)}`,
  ];
  if (job.branch || job.worktree_branch)
    lines.push(`- Branch: ${job.branch || job.worktree_branch}`);
  if (job.worktree_path) lines.push(`- Worktree: ${job.worktree_path}`);
  return lines.join('\n');
}

function verificationLine(job) {
  const v = job.verification;
  if (!v) return `- ${job.id}: --verify not recorded`;
  const status = v.ok ? 'PASS' : v.timed_out ? 'FAIL (timeout)' : 'FAIL';
  return `- ${job.id}: --verify **${status}** — ${v.command}`;
}

function changedFiles(jobs) {
  const files = [...new Set(jobs.flatMap((job) => (job.workspace_delta || []).map((e) => e.path)))];
  return (
    files
      .filter(Boolean)
      .map((file) => `- ${file}`)
      .join('\n') || 'None recorded.'
  );
}

function collectExportThreadIds(jobs, seed) {
  const ids = new Set(collectThreadJobIds(jobs, seed));
  // 现有线程收集器不遍历 restart，补足该边后继续复用其线程关联规则。
  let previousSize;
  do {
    previousSize = ids.size;
    for (const job of jobs) {
      if (!job.restarted_from) continue;
      if (!ids.has(job.id) && !ids.has(job.restarted_from)) continue;
      const parent = jobs.find((entry) => entry.id === job.restarted_from);
      for (const id of collectThreadJobIds(jobs, job)) ids.add(id);
      for (const id of collectThreadJobIds(jobs, parent)) ids.add(id);
    }
  } while (ids.size !== previousSize);
  return ids;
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

function renderTurn(job, index, redact) {
  return [
    `## Turn ${index + 1}: ${redact(job.id)}`,
    redact(metadata(job)),
    '',
    '### Verification',
    redact(verificationLine(job)),
    '',
    '### Changed files',
    redact(changedFiles([job])),
    '',
    '### Prompt',
    redact(jobPrompt(job)) || '(Prompt unavailable.)',
    '',
    '### Reply',
    redact(readArtifact(job.result_file)) || '(Reply unavailable.)',
  ].join('\n');
}

function renderFlow(job, root, allJobs, redact) {
  const prompt = redact(jobPrompt(job));
  const lines = [
    `# Flow debrief: ${redact(job.flow_name || job.model || job.id)}`,
    '',
    redact(metadata(job)),
    '',
    '## Prompt',
    prompt.length > 2000 ? prompt.slice(0, 2000) + '\n[Prompt excerpt truncated]' : prompt,
  ];
  // loadFlowTrace() 报告缺失文件时会写 stderr，导出前先检查以支持旧任务。
  if (fs.existsSync(traceFilePath(job.id, root))) {
    const trace = loadFlowTrace(job.id, root);
    // 在 trace renderer 截短单元格前脱敏，避免留下密钥片段。
    const redactedTrace = JSON.parse(
      JSON.stringify(trace, (_key, value) => (typeof value === 'string' ? redact(value) : value))
    );
    lines.push('', renderTraceMarkdown(redactedTrace));
  }
  if (job.workflow) {
    const childIds = new Set(collectFlowChildIds(allJobs, job));
    const children = allJobs.filter((child) => childIds.has(child.id));
    lines.push('', '## Stages');
    for (const stage of job.workflow.stages || []) {
      lines.push(
        redact(
          `- [${stage.phase === 'done' ? 'x' : ' '}] ${stage.title} (${stage.key}): ${stage.phase}`
        )
      );
    }
    lines.push('', '## Changed files', redact(changedFiles(children)), '', '## Verification');
    lines.push(...children.map((child) => redact(verificationLine(child))));
    if (!children.length) lines.push('No child verification recorded.');
  }
  lines.push('', '## Result', redact(readArtifact(job.result_file)) || '(Result unavailable.)');
  return lines.join('\n');
}

export function buildRedactedMarkdownExport(workspaceInput, jobId, { includeThread = true } = {}) {
  const records = new Map();
  for (const family of resolveFamilyTrajectories(repoRoot(workspaceInput))) {
    for (const job of loadTrajectoryJobs(family.trajectory_dir)) {
      if (!records.has(job.id)) records.set(job.id, { job, root: family.workspace_root });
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
  let markdown;
  let turnCount = 1;
  if (job.target === 'flow') {
    markdown = renderFlow(job, root, allJobs, redact);
  } else {
    const ids = includeThread ? collectExportThreadIds(allJobs, job) : new Set([job.id]);
    const turns = allJobs
      .filter((entry) => ids.has(entry.id))
      .sort((a, b) => String(a.started_at || '').localeCompare(String(b.started_at || '')));
    turnCount = turns.length;
    const sections = [`# Delegation debrief: ${redact(job.id)}`, ''];
    if (turns.length > 1) sections.push(redact(threadDiagram(turns)), '');
    sections.push(...turns.map((turn, index) => renderTurn(turn, index, redact)));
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
