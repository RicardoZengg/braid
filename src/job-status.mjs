import { JOB_EXIT_CODES } from './cli-args.mjs';
import { redactSensitiveText } from './guardrails.mjs';
import {
  inspectJob,
  jobMonitor,
  loadState,
  lookupJob,
  refreshJobs,
  repoRoot,
} from './job-store.mjs';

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
  'execution_seq',
  'worker_check',
  'cancel_requested_at',
  'next_step',
  'delivery',
];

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
  if (job.worker_check && job.worker_check.state !== 'matched')
    cells.push(job.worker_check.state + ': ' + job.worker_check.reason);
  return cells.join(' | ');
}

// CLI 返回完整单条记录，MCP 的两种执行路径共用同一投影与脱敏逻辑。
export function jobStatusOutcome(cwd, id, view = 'cli', probe) {
  const root = repoRoot(cwd);
  const verbose = view === 'verbose';
  const render = view === 'cli' ? (text) => text : redactSensitiveText;
  if (id) {
    const found = lookupJob(id, root);
    if (!found) return { error: render(`no job "${id}" in this repository`), exitCode: 1 };
    const job = { ...found.job, ...inspectJob(found.job, probe) };
    Object.assign(job, jobMonitor(job));
    const data = view === 'compact' ? slimJob(job) : job;
    return {
      text: render(JSON.stringify(data, null, 2)),
      exitCode: JOB_EXIT_CODES[job.status] ?? 1,
    };
  }
  const state = loadState(root);
  const jobs = (state.jobs || []).slice(-20);
  if (!jobs.length) return { text: 'No braid jobs recorded in this repository.', exitCode: 0 };
  refreshJobs({ jobs }, probe);
  const header = verbose ? VERBOSE_HEADER : COMPACT_HEADER;
  const lines = jobs.map((job) => formatStatusRow(job, verbose));
  return { text: render([header, ...lines].join('\n')), exitCode: 0 };
}
