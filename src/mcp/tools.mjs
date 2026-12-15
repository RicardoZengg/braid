import { formatTextOutcome, runCliAsync, validateToolCwd } from './exec.mjs';
import { FLOW_MCP_TOOL, runFlowMcpTool } from './flow-tool.mjs';
import { runInProcess } from './in-process.mjs';

// Standalone copy (installer.mjs copies src/mcp/ verbatim into Codex plugins); revisit if bundled.
const TARGET_ENUM = ['agy', 'codex', 'claude', 'dsh', 'grok'];
const EFFORT_ENUM = ['off', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
const CWD_PROP = {
  type: 'string',
  description: 'Absolute workspace path.',
};
// Enumerated once (braid_send); the other tools point here to keep the schema small.
const MODEL_PARAM_DESC =
  'Model shortcut (verbatim, e.g. sol/terra/astra/luna, neon/carbon/hydrogen/opus/sonnet, ' +
  'haiku/fable, flash/pro/v4.1-flash/v4-pro, build/fast), full model ID, or <provider>/<model>. ' +
  'Omit for braid defaults; never guess version numbers or append effort suffixes.';
const MODEL_REF_DESC = 'Model shortcut or full ID; see `braid_send`.';
const EFFORT_PARAM_DESC = 'Effort override; never append suffixes to model.';

export const TOOLS = [
  {
    name: 'braid_send',
    description:
      'Launch a detached background job on an external harness; collect output with `braid_wait`.',
    inputSchema: {
      type: 'object',
      properties: {
        cwd: CWD_PROP,
        to: { type: 'string', enum: TARGET_ENUM, description: 'Target harness ID.' },
        prompt: { type: 'string', description: 'Task instructions for the harness.' },
        readonly: {
          type: 'boolean',
          description: 'true = read-only; false allows edits.',
        },
        restricted: {
          type: 'boolean',
          description: 'true = OS sandboxing; default from config.',
        },
        raw: {
          type: 'boolean',
          description: 'true = raw prompt, no envelope.',
        },
        model: { type: 'string', description: MODEL_PARAM_DESC },
        effort: {
          type: 'string',
          enum: EFFORT_ENUM,
          description: EFFORT_PARAM_DESC,
        },
        timeout: { type: 'string', description: 'Worker limit ("none" default, or e.g. "60m").' },
        worktree: {
          type: 'string',
          description: 'Worktree name or "auto".',
        },
        mirror_env: {
          type: 'boolean',
          description: 'Mirror root `.env*` files.',
        },
        verify: {
          type: 'string',
          description: 'Post-run pass/fail command.',
        },
      },
      required: ['cwd', 'to', 'prompt'],
    },
  },
  {
    name: 'braid_wait',
    description:
      'Block until job(s) finish or `timeout` elapses, then return status and output; ' +
      'exit 2 = running.',
    inputSchema: {
      type: 'object',
      properties: {
        cwd: CWD_PROP,
        id: {
          type: 'string',
          description: 'Job ID from `braid_send`.',
        },
        ids: {
          type: 'array',
          items: { type: 'string' },
          minItems: 1,
          description: 'Job IDs to wait for together (allSettled).',
        },
        timeout: {
          type: 'string',
          description: 'Max block time (default "20m").',
        },
        fail_fast: {
          type: 'boolean',
          description: 'Return immediately on first error or blocking state.',
        },
      },
      required: ['cwd'],
    },
  },
  {
    name: 'braid_observe',
    description: 'Return a bounded (<= 8 KiB) JSON progress snapshot without the result body.',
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
    description: 'Continue a previous job in its native thread; pass `id` or `last: true`.',
    inputSchema: {
      type: 'object',
      properties: {
        cwd: CWD_PROP,
        id: { type: 'string', description: 'Previous job ID to resume.' },
        last: {
          type: 'boolean',
          description: 'true = resume the latest finished job.',
        },
        to: {
          type: 'string',
          enum: TARGET_ENUM,
          description: 'Target filter for `last`.',
        },
        prompt: { type: 'string', description: 'Follow-up prompt for the session.' },
        restricted: {
          type: 'boolean',
          description: 'Sandbox override.',
        },
        model: { type: 'string', description: MODEL_REF_DESC },
        effort: { type: 'string', enum: EFFORT_ENUM, description: EFFORT_PARAM_DESC },
        timeout: { type: 'string', description: 'Worker limit ("none" default, or e.g. "60m").' },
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
    description:
      'List recorded jobs or inspect one job record; `verbose: true` returns full detail.',
    inputSchema: {
      type: 'object',
      properties: {
        cwd: CWD_PROP,
        id: { type: 'string', description: 'Job ID; omit to list jobs.' },
        verbose: {
          type: 'boolean',
          description: 'true = full record / extra columns.',
        },
      },
      required: ['cwd'],
    },
  },
  {
    name: 'braid_ask',
    description:
      'Run a fast, synchronous, read-only foreground question against one external harness.',
    inputSchema: {
      type: 'object',
      properties: {
        cwd: CWD_PROP,
        to: { type: 'string', enum: TARGET_ENUM, description: 'Target harness ID.' },
        prompt: { type: 'string', description: 'Short question to ask.' },
        restricted: {
          type: 'boolean',
          description: 'true = OS sandboxing.',
        },
        model: { type: 'string', description: MODEL_REF_DESC },
        effort: { type: 'string', enum: EFFORT_ENUM, description: EFFORT_PARAM_DESC },
        timeout: { type: 'string', description: 'Timeout (default "2m").' },
      },
      required: ['cwd', 'to', 'prompt'],
    },
  },
  {
    name: 'braid_handoff',
    description:
      'Hand off a finished or failed job to another harness with an assembled context packet.',
    inputSchema: {
      type: 'object',
      properties: {
        cwd: CWD_PROP,
        id: { type: 'string', description: 'Source job ID.' },
        to: { type: 'string', enum: TARGET_ENUM, description: 'New target harness ID.' },
        prompt: {
          type: 'string',
          description: 'Handoff instructions for the receiver.',
        },
        readonly: { type: 'boolean', description: 'Override read-only mode.' },
        model: { type: 'string', description: MODEL_REF_DESC },
        effort: { type: 'string', enum: EFFORT_ENUM, description: EFFORT_PARAM_DESC },
        timeout: { type: 'string', description: 'Worker limit ("none" default, or e.g. "60m").' },
      },
      required: ['cwd', 'id', 'to'],
    },
  },
  {
    name: 'braid_models',
    description: 'List discovered models, defaults, and shortcuts per harness.',
    inputSchema: {
      type: 'object',
      properties: {
        cwd: CWD_PROP,
        target: { type: 'string', description: 'Single harness ID to inspect.' },
        refresh: { type: 'boolean', description: 'true = re-probe instead of cache.' },
        fast: {
          type: 'boolean',
          description: 'true (default) = cache first.',
        },
      },
      required: ['cwd'],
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

function modelsCliArgs(args) {
  const cliArgs = ['models', '--json'];
  if (args.target) cliArgs.push('--to', String(args.target));
  if (args.refresh) cliArgs.push('--refresh');
  return cliArgs;
}

const TOOL_HANDLERS = {
  async braid_send(braidBin, args, cwd, env) {
    const cliArgs = ['send', '--to', String(args.to || ''), '--stdin', '--json'];
    if (args.readonly) cliArgs.push('--readonly');
    else if (args.readonly === false) cliArgs.push('--writable');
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
    if (args.fail_fast === true) cliArgs.push('--fail-fast');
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
    const fast = await runInProcess(braidBin, 'braid_observe', args, cwd, env);
    if (fast) return formatTextOutcome(fast, fast.exitCode === 1);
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
    const fast = await runInProcess(braidBin, 'braid_status', args, cwd, env);
    if (fast) return formatTextOutcome(fast, fast.exitCode === 1);
    const cliArgs = args.id ? ['status', String(args.id)] : ['status'];
    const res = await runCliAsync(braidBin, cliArgs, { cwd, env });
    return formatTextOutcome(res, res.exitCode === 1);
  },

  async braid_models(braidBin, args, cwd, env) {
    const fast = await runInProcess(braidBin, 'braid_models', args, cwd, env);
    if (fast) return formatTextOutcome(fast, fast.exitCode !== 0);
    const res = await runCliAsync(braidBin, modelsCliArgs(args), { cwd, env });
    return formatTextOutcome(res, res.exitCode !== 0);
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
    const fast = await runInProcess(braidBin, 'braid_flow', args, cwd, env);
    if (fast) return formatTextOutcome(fast, fast.exitCode !== 0);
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
