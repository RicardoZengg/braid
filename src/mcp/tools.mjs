import { formatTextOutcome, runCliAsync, validateToolCwd } from './exec.mjs';
import { FLOW_MCP_TOOL, runFlowMcpTool } from './flow-tool.mjs';

// Standalone copy (installer.mjs copies src/mcp/ verbatim into Codex plugins); revisit if bundled.
const TARGET_ENUM = ['agy', 'codex', 'claude', 'dsh', 'grok'];
const EFFORT_ENUM = ['off', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
const CWD_PROP = {
  type: 'string',
  description: 'Absolute path to the workspace/repository directory.',
};
const MODEL_PARAM_DESC =
  'Optional model shortcut (pass verbatim, e.g. sol/terra/astra/luna, ' +
  'neon/carbon/hydrogen/opus/sonnet, haiku/fable, flash/pro/v4.1-flash/v4-pro, build/fast), ' +
  'explicit full model ID, or <provider>/<model>. Omit when unspecified to use braid ' +
  'effective defaults; never guess version numbers or append effort suffixes.';
const EFFORT_PARAM_DESC =
  'Optional reasoning effort override. Pass separately instead of appending ' +
  'effort suffixes (such as -medium) to model.';

export const TOOLS = [
  {
    name: 'braid_send',
    description:
      'Launch an asynchronous background delegation job to an external headless harness ' +
      '(`agy`, `codex`, `claude`, `dsh`, or `grok`). Returns immediately with `job_id`; ' +
      'call `braid_wait` next to collect its output.',
    inputSchema: {
      type: 'object',
      properties: {
        cwd: CWD_PROP,
        to: { type: 'string', enum: TARGET_ENUM, description: 'Target harness ID.' },
        prompt: { type: 'string', description: 'Task instructions to send to the target harness.' },
        readonly: {
          type: 'boolean',
          description:
            'Set true for read-only inspection/review/research; ' +
            'false (default) allows workspace edits.',
        },
        restricted: {
          type: 'boolean',
          description:
            'Set true to opt into OS sandboxing; ' +
            'false/omitted uses braid config default ("unrestricted").',
        },
        raw: {
          type: 'boolean',
          description: 'Set true to skip the braid protocol envelope and send raw prompt text.',
        },
        model: { type: 'string', description: MODEL_PARAM_DESC },
        effort: {
          type: 'string',
          enum: EFFORT_ENUM,
          description: EFFORT_PARAM_DESC,
        },
        timeout: { type: 'string', description: 'Optional worker hard limit (e.g. "60m", "30m").' },
        worktree: {
          type: 'string',
          description:
            'Optional isolated git worktree name (or "auto") created out-of-tree under ' +
            '~/.braid/worktrees/ so parallel edits never collide.',
        },
        mirror_env: {
          type: 'boolean',
          description: 'When `worktree` is set, mirror root `.env*` files into the new worktree.',
        },
        verify: {
          type: 'string',
          description:
            'Optional shell command run after worker completion to capture verifiable ' +
            'pass/fail evidence and workspace staleness fingerprint.',
        },
      },
      required: ['cwd', 'to', 'prompt'],
    },
  },
  {
    name: 'braid_wait',
    description:
      'Block quietly until one (`id`) or multiple (`ids`, pure WaitAll / allSettled barrier) ' +
      'detached `braid` jobs finish (or `timeout` elapses), then return terminal status and ' +
      'deliverable outputs. Exit code 2 (`status: "running"`) means still running—call ' +
      '`braid_wait` again.',
    inputSchema: {
      type: 'object',
      properties: {
        cwd: CWD_PROP,
        id: {
          type: 'string',
          description: 'Single job ID returned by `braid_send`, `braid_continue`, or `braid_flow`.',
        },
        ids: {
          type: 'array',
          items: { type: 'string' },
          minItems: 1,
          description:
            'Batch WaitAll: list of job IDs to wait for together (allSettled barrier) when ' +
            'the next step needs all parallel outputs before proceeding.',
        },
        timeout: {
          type: 'string',
          description: 'How long this wait call may block before returning status (default "20m").',
        },
      },
      required: ['cwd'],
    },
  },
  {
    name: 'braid_observe',
    description:
      'Return an immediate bounded (<= 8 KiB) JSON progress snapshot of a job ' +
      'without consuming or printing the full result body.',
    inputSchema: {
      type: 'object',
      properties: {
        cwd: CWD_PROP,
        id: { type: 'string', description: 'Job ID to observe.' },
      },
      required: ['cwd', 'id'],
    },
  },
  {
    name: 'braid_continue',
    description:
      'Continue a previous job in its native target conversation/thread (`--conversation` in ' +
      'agy, `exec resume` in codex, `--resume` in claude/grok, `--session-id` in dsh). Pass ' +
      'either `id` or `last: true`. Returns a new linked `job_id`; collect it with `braid_wait`.',
    inputSchema: {
      type: 'object',
      properties: {
        cwd: CWD_PROP,
        id: { type: 'string', description: 'Previous job ID whose session should be resumed.' },
        last: {
          type: 'boolean',
          description:
            'If true, resume the latest finished job in `cwd` (optionally filtered by `to`).',
        },
        to: {
          type: 'string',
          enum: TARGET_ENUM,
          description: 'Optional target filter when `last: true`.',
        },
        prompt: { type: 'string', description: 'Delta follow-up prompt for the resumed session.' },
        restricted: {
          type: 'boolean',
          description: 'Optional override to opt into OS sandboxing on the continued turn.',
        },
        model: { type: 'string', description: MODEL_PARAM_DESC },
        effort: { type: 'string', enum: EFFORT_ENUM, description: EFFORT_PARAM_DESC },
        timeout: { type: 'string', description: 'Optional worker hard limit (e.g. "60m").' },
      },
      required: ['cwd', 'prompt'],
    },
  },
  {
    name: 'braid_result',
    description: 'Read the stored deliverable output of a completed `braid` job.',
    inputSchema: {
      type: 'object',
      properties: {
        cwd: CWD_PROP,
        id: { type: 'string', description: 'Completed job ID.' },
      },
      required: ['cwd', 'id'],
    },
  },
  {
    name: 'braid_cancel',
    description: 'Safely cancel a running `braid` job and its descendant process group.',
    inputSchema: {
      type: 'object',
      properties: {
        cwd: CWD_PROP,
        id: { type: 'string', description: 'Running job ID to cancel.' },
      },
      required: ['cwd', 'id'],
    },
  },
  {
    name: 'braid_status',
    description: 'List recorded `braid` jobs in the repository or inspect one job record.',
    inputSchema: {
      type: 'object',
      properties: {
        cwd: CWD_PROP,
        id: { type: 'string', description: 'Optional job ID.' },
      },
      required: ['cwd'],
    },
  },
  {
    name: 'braid_ask',
    description:
      'Run a fast, synchronous, read-only foreground Q&A check against ' +
      '`agy`, `codex`, `claude`, `dsh`, or `grok`.',
    inputSchema: {
      type: 'object',
      properties: {
        cwd: CWD_PROP,
        to: { type: 'string', enum: TARGET_ENUM, description: 'Target harness ID.' },
        prompt: { type: 'string', description: 'Short question to ask.' },
        restricted: {
          type: 'boolean',
          description: 'Optional override to opt into OS sandboxing.',
        },
        model: { type: 'string', description: MODEL_PARAM_DESC },
        effort: { type: 'string', enum: EFFORT_ENUM, description: EFFORT_PARAM_DESC },
        timeout: { type: 'string', description: 'Optional timeout (default "2m").' },
      },
      required: ['cwd', 'to', 'prompt'],
    },
  },
  {
    name: 'braid_handoff',
    description:
      'Hand off a finished/failed/timed-out job to a different target harness ' +
      '(`agy`, `codex`, `claude`, `dsh`, or `grok`) with an auto-assembled bounded context ' +
      'packet (goal, diff --stat, prior conclusion/diagnostics) while preserving thread_id.',
    inputSchema: {
      type: 'object',
      properties: {
        cwd: CWD_PROP,
        id: { type: 'string', description: 'Source job ID to hand off.' },
        to: { type: 'string', enum: TARGET_ENUM, description: 'New target harness ID.' },
        prompt: {
          type: 'string',
          description: 'Optional handoff instructions for the receiving agent.',
        },
        readonly: { type: 'boolean', description: 'Override read-only mode for the handoff turn.' },
        model: { type: 'string', description: MODEL_PARAM_DESC },
        effort: { type: 'string', enum: EFFORT_ENUM, description: EFFORT_PARAM_DESC },
        timeout: { type: 'string', description: 'Optional worker hard limit (e.g. "60m").' },
      },
      required: ['cwd', 'id', 'to'],
    },
  },
  FLOW_MCP_TOOL,
];

const EXIT_STATUS_LABELS = {
  0: 'done',
  2: 'running',
  3: 'error',
  4: 'canceled',
  5: 'attention',
};

function appendCommonExecFlags(cliArgs, args) {
  if (args.restricted === true) cliArgs.push('--restricted');
  else if (args.restricted === false) cliArgs.push('--unrestricted');
  if (args.model) cliArgs.push('--model', String(args.model));
  if (args.effort) cliArgs.push('--effort', String(args.effort));
  if (args.timeout) cliArgs.push('--timeout', String(args.timeout));
}

function parseWaitIds(args) {
  const ids = [];
  const push = (v) => {
    const s = v === undefined || v === null ? '' : String(v).trim();
    if (s) ids.push(s);
  };
  push(args.id);
  if (args.ids !== undefined) {
    if (!Array.isArray(args.ids)) {
      return { error: 'braid_wait: `ids` must be an array of job IDs' };
    }
    for (const item of args.ids) push(item);
    if (!ids.length) return { error: 'braid_wait: `ids` must contain at least one job ID' };
  }
  return { ids };
}

const TOOL_HANDLERS = {
  async braid_send(braidBin, args, cwd, env) {
    const cliArgs = ['send', '--to', String(args.to || ''), '--stdin', '--json'];
    if (args.readonly) cliArgs.push('--readonly');
    if (args.raw) cliArgs.push('--raw');
    if (args.worktree) {
      if (args.worktree === 'auto' || args.worktree === true) cliArgs.push('--worktree');
      else cliArgs.push('--worktree', String(args.worktree));
      if (args.mirror_env) cliArgs.push('--mirror-env');
    }
    if (args.verify) cliArgs.push('--verify', String(args.verify));
    appendCommonExecFlags(cliArgs, args);
    const res = await runCliAsync(braidBin, cliArgs, {
      cwd,
      stdinText: String(args.prompt ?? ''),
      env,
    });
    return formatTextOutcome(res, res.exitCode !== 0);
  },

  async braid_wait(braidBin, args, cwd, env) {
    const parsed = parseWaitIds(args);
    if (parsed.error) return { isError: true, content: [{ type: 'text', text: parsed.error }] };
    const cliArgs = ['wait', ...parsed.ids, '--timeout', String(args.timeout || '20m')];
    const res = await runCliAsync(braidBin, cliArgs, { cwd, env });
    const status = EXIT_STATUS_LABELS[res.exitCode] || 'error';
    const header = `[braid_wait exit_code=${res.exitCode} status=${status}]`;
    const body = (res.stdout || res.stderr).trim();
    // Exit code 2 ("still running") and 5 ("attention") are structured lifecycle outcomes,
    // not transport crashes.
    return {
      isError: res.exitCode === 1 || res.exitCode === 3,
      content: [{ type: 'text', text: `${header}\n${body}`.trim() }],
    };
  },

  async braid_observe(braidBin, args, cwd, env) {
    const cliArgs = args.id ? ['observe', String(args.id)] : ['observe'];
    const res = await runCliAsync(braidBin, cliArgs, { cwd, env });
    return formatTextOutcome(res, res.exitCode === 1);
  },

  async braid_continue(braidBin, args, cwd, env) {
    const cliArgs = ['continue'];
    if (args.last) {
      cliArgs.push('--last');
      if (args.to) cliArgs.push('--to', String(args.to));
    } else {
      cliArgs.push('--id', String(args.id || ''));
    }
    cliArgs.push('--stdin', '--json');
    appendCommonExecFlags(cliArgs, args);
    const res = await runCliAsync(braidBin, cliArgs, {
      cwd,
      stdinText: String(args.prompt ?? ''),
      env,
    });
    return formatTextOutcome(res, res.exitCode !== 0);
  },

  async braid_result(braidBin, args, cwd, env) {
    const cliArgs = args.id ? ['result', String(args.id)] : ['result'];
    const res = await runCliAsync(braidBin, cliArgs, { cwd, env });
    return formatTextOutcome(res, res.exitCode !== 0 && res.exitCode !== 5);
  },

  async braid_cancel(braidBin, args, cwd, env) {
    const res = await runCliAsync(braidBin, ['cancel', String(args.id || '')], { cwd, env });
    return formatTextOutcome(res, res.exitCode !== 0);
  },

  async braid_status(braidBin, args, cwd, env) {
    const cliArgs = args.id ? ['status', String(args.id)] : ['status'];
    const res = await runCliAsync(braidBin, cliArgs, { cwd, env });
    return formatTextOutcome(res, res.exitCode === 1);
  },

  async braid_ask(braidBin, args, cwd, env) {
    const cliArgs = ['ask', '--to', String(args.to || ''), '--stdin'];
    appendCommonExecFlags(cliArgs, args);
    const res = await runCliAsync(braidBin, cliArgs, {
      cwd,
      stdinText: String(args.prompt ?? ''),
      env,
    });
    return formatTextOutcome(res, res.exitCode !== 0);
  },

  async braid_handoff(braidBin, args, cwd, env) {
    const cliArgs = ['handoff', String(args.id || ''), '--to', String(args.to || ''), '--json'];
    if (args.readonly === true) cliArgs.push('--readonly');
    else if (args.readonly === false) cliArgs.push('--writable');
    if (args.prompt) cliArgs.push('--stdin');
    appendCommonExecFlags(cliArgs, args);
    const res = await runCliAsync(braidBin, cliArgs, {
      cwd,
      stdinText: args.prompt ? String(args.prompt) : undefined,
      env,
    });
    return formatTextOutcome(res, res.exitCode !== 0);
  },

  async braid_flow(braidBin, args, cwd, env) {
    return runFlowMcpTool(runCliAsync, formatTextOutcome, braidBin, args, cwd, env);
  },
};

export async function callTool(braidBin, name, args = {}, options = {}) {
  const handler = Object.prototype.hasOwnProperty.call(TOOL_HANDLERS, name)
    ? TOOL_HANDLERS[name]
    : null;
  if (!handler) {
    throw Object.assign(new Error(`Unknown tool: ${name}`), { code: -32601 });
  }
  const cwdCheck = validateToolCwd(args?.cwd);
  if (!cwdCheck.ok) {
    return { isError: true, content: [{ type: 'text', text: cwdCheck.error }] };
  }
  return handler(braidBin, args, cwdCheck.cwd, options.env || null);
}
