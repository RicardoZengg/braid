import { formatTextOutcome, runCliAsync, validateToolCwd } from './exec.mjs';
import { runInProcess } from './in-process.mjs';

// Standalone copy (installer.mjs copies src/mcp/ verbatim into Codex plugins); revisit if bundled.
const TARGET_ENUM = ['agy', 'codex', 'claude', 'dsh', 'grok'];
const EFFORT_ENUM = ['off', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
const CWD_PROP = {
  type: 'string',
};
// Enumerated once (braid_send); the other tools point here to keep the schema small.
const MODEL_PARAM_DESC =
  'Model shortcut (verbatim): neon/carbon/hydrogen/opus/sonnet, sol/terra/astra/luna, ' +
  'haiku/fable, flash/pro/v4.1-flash/v4-pro, build/fast; full ID or <provider>/<model>. ' +
  'Never guess version numbers.';
const MODEL_REF_DESC = 'Model shortcut or full ID.';
const EFFORT_PARAM_DESC = 'Effort override.';
const CALLER_SESSION_PROP = { type: 'string', description: 'Caller session ID.' };
const CALLER_TITLE_PROP = { type: 'string', description: 'Caller session title.' };

export const TOOLS = [
  {
    name: 'braid_send',
    description: 'Launch a detached job on an external harness; collect with `braid_wait`.',
    inputSchema: {
      type: 'object',
      properties: {
        cwd: CWD_PROP,
        to: { type: 'string', enum: TARGET_ENUM, description: 'Target harness.' },
        prompt: { type: 'string', description: 'Task instructions.' },
        readonly: {
          type: 'boolean',
          description: 'true = read-only.',
        },
        restricted: {
          type: 'boolean',
          description: 'true = OS sandbox.',
        },
        raw: {
          type: 'boolean',
          description: 'true = no envelope.',
        },
        model: { type: 'string', description: MODEL_PARAM_DESC },
        effort: {
          type: 'string',
          enum: EFFORT_ENUM,
          description: EFFORT_PARAM_DESC,
        },
        timeout: { type: 'string', description: 'Worker limit, e.g. 60m.' },
        worktree: {
          type: 'string',
          description: 'Worktree name/auto.',
        },
        mirror_env: {
          type: 'boolean',
          description: 'Mirror root .env files.',
        },
        verify: {
          type: 'string',
          description: 'Post-run check command.',
        },
        caller_session: CALLER_SESSION_PROP,
        caller_title: CALLER_TITLE_PROP,
      },
      required: ['cwd', 'to', 'prompt'],
    },
  },
  {
    name: 'braid_wait',
    description: 'Block until job(s) finish or `timeout`; exit 2 = running.',
    inputSchema: {
      type: 'object',
      properties: {
        cwd: CWD_PROP,
        id: {
          type: 'string',
          description: 'Job ID.',
        },
        ids: {
          type: 'array',
          items: { type: 'string' },
          minItems: 1,
          description: 'Job IDs to wait for together.',
        },
        timeout: {
          type: 'string',
          description: 'Max wait, default 20m.',
        },
        fail_fast: {
          type: 'boolean',
          description: 'Return on first error/blocking state.',
        },
      },
      required: ['cwd'],
    },
  },
  {
    name: 'braid_observe',
    description: 'Return a bounded (<= 8 KiB) JSON progress snapshot.',
    inputSchema: {
      type: 'object',
      properties: {
        cwd: CWD_PROP,
        id: { type: 'string', description: 'Job ID.' },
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
        id: { type: 'string', description: 'Job ID.' },
        last: {
          type: 'boolean',
          description: 'true = latest finished job.',
        },
        to: {
          type: 'string',
          enum: TARGET_ENUM,
          description: 'Target filter.',
        },
        prompt: { type: 'string', description: 'Follow-up prompt.' },
        restricted: {
          type: 'boolean',
          description: 'OS sandbox override.',
        },
        model: { type: 'string', description: MODEL_REF_DESC },
        effort: { type: 'string', enum: EFFORT_ENUM, description: EFFORT_PARAM_DESC },
        timeout: { type: 'string', description: 'Worker limit, e.g. 60m.' },
        caller_session: CALLER_SESSION_PROP,
        caller_title: CALLER_TITLE_PROP,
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
        id: { type: 'string', description: 'Job ID.' },
        markdown: { type: 'boolean', description: 'true = redacted Markdown.' },
        redact: { type: 'boolean', description: 'true = redact secrets.' },
      },
      required: ['cwd', 'id'],
    },
  },
  {
    name: 'braid_cancel',
    description: 'Cancel a running job and its descendant process group.',
    inputSchema: {
      type: 'object',
      properties: {
        cwd: CWD_PROP,
        id: { type: 'string', description: 'Job ID.' },
      },
      required: ['cwd', 'id'],
    },
  },
  {
    name: 'braid_status',
    description: 'List jobs or inspect one record; `verbose: true` for detail.',
    inputSchema: {
      type: 'object',
      properties: {
        cwd: CWD_PROP,
        id: { type: 'string', description: 'Job ID; omit to list.' },
        verbose: {
          type: 'boolean',
          description: 'true = full record.',
        },
      },
      required: ['cwd'],
    },
  },
  {
    name: 'braid_ask',
    description: 'Run a fast synchronous read-only question on one harness.',
    inputSchema: {
      type: 'object',
      properties: {
        cwd: CWD_PROP,
        to: { type: 'string', enum: TARGET_ENUM, description: 'Target harness.' },
        prompt: { type: 'string', description: 'Short question.' },
        restricted: {
          type: 'boolean',
          description: 'true = OS sandbox.',
        },
        model: { type: 'string', description: MODEL_REF_DESC },
        effort: { type: 'string', enum: EFFORT_ENUM, description: EFFORT_PARAM_DESC },
        timeout: { type: 'string', description: 'Timeout, default 2m.' },
      },
      required: ['cwd', 'to', 'prompt'],
    },
  },
  {
    name: 'braid_handoff',
    description: 'Hand off a finished or failed job with a context packet.',
    inputSchema: {
      type: 'object',
      properties: {
        cwd: CWD_PROP,
        id: { type: 'string', description: 'Job ID.' },
        to: { type: 'string', enum: TARGET_ENUM, description: 'New target harness.' },
        prompt: {
          type: 'string',
          description: 'Handoff instructions.',
        },
        readonly: { type: 'boolean', description: 'Read-only override.' },
        model: { type: 'string', description: MODEL_REF_DESC },
        effort: { type: 'string', enum: EFFORT_ENUM, description: EFFORT_PARAM_DESC },
        timeout: { type: 'string', description: 'Worker limit, e.g. 60m.' },
      },
      required: ['cwd', 'id', 'to'],
    },
  },
  {
    name: 'braid_models',
    description: 'List models, defaults, and shortcuts per harness.',
    inputSchema: {
      type: 'object',
      properties: {
        cwd: CWD_PROP,
        target: { type: 'string', description: 'Harness ID to inspect.' },
        refresh: { type: 'boolean', description: 'true = re-probe.' },
        fast: {
          type: 'boolean',
          description: 'true = cache first.',
        },
      },
      required: ['cwd'],
    },
  },
  {
    name: 'braid_worktree',
    description: 'List, preflight or clean up managed Braid worktrees.',
    inputSchema: {
      type: 'object',
      properties: {
        cwd: CWD_PROP,
        action: {
          type: 'string',
          enum: ['list', 'cleanup', 'preflight'],
          description: 'list, cleanup or preflight.',
        },
        name: { type: 'string', description: 'Worktree name.' },
        force: { type: 'boolean', description: 'true = force when idle.' },
        target_ref: { type: 'string' },
      },
      required: ['cwd', 'action'],
    },
  },
  {
    name: 'braid_restart',
    description: 'Restart a finished or failed `braid` job as a new job.',
    inputSchema: {
      type: 'object',
      properties: {
        cwd: CWD_PROP,
        id: { type: 'string', description: 'Job ID.' },
        timeout: { type: 'string', description: 'Worker limit override.' },
      },
      required: ['cwd', 'id'],
    },
  },
  {
    name: 'braid_route',
    description: 'Suggest a harness for a task (read-only; never dispatches).',
    inputSchema: {
      type: 'object',
      properties: {
        cwd: CWD_PROP,
        scenario: { type: 'string' },
        session: { type: 'string' },
        prompt: { type: 'string' },
        caller_host: { type: 'string' },
        readonly: { type: 'boolean' },
        worktree: { type: 'boolean' },
        effort: { type: 'string' },
        files: { type: 'array', items: { type: 'string' } },
      },
      required: ['cwd'],
    },
  },
  {
    name: 'braid_flow',
    description: 'Inspect or control a staged Braid flow.',
    inputSchema: {
      type: 'object',
      properties: {
        cwd: CWD_PROP,
        action: {
          type: 'string',
          enum: ['status', 'approve', 'cancel', 'rerun'],
          description: 'Flow action.',
        },
        id: { type: 'string', description: 'Flow job ID.' },
        stage: { type: 'string', description: 'Stage key.' },
      },
      required: ['cwd', 'action', 'id'],
    },
  },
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
  else if (args.fast !== false) cliArgs.push('--fast');
  return cliArgs;
}

function routeCliArgs(args) {
  const cliArgs = ['route', '--json'];
  if (args.scenario) cliArgs.push('--scenario', String(args.scenario));
  if (args.caller_host) cliArgs.push('--caller-host', String(args.caller_host));
  if (args.session) cliArgs.push('--session', String(args.session));
  if (args.readonly === true) cliArgs.push('--readonly');
  if (args.worktree === true || (typeof args.worktree === 'string' && args.worktree.trim())) {
    cliArgs.push('--worktree');
    if (typeof args.worktree === 'string' && args.worktree.trim()) cliArgs.push(args.worktree);
  }
  if (args.effort) cliArgs.push('--effort', String(args.effort));
  if (args.files !== undefined) {
    const files = Array.isArray(args.files) ? args.files : [args.files];
    const joined = files
      .map((item) => String(item).trim())
      .filter(Boolean)
      .join(',');
    if (joined) cliArgs.push('--files', joined);
  }
  return cliArgs;
}

const SAFE_CALLER_SESSION_RE = /^[a-zA-Z0-9._:@-]{1,160}$/u;

function isSafeSessionId(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed === '.' || trimmed === '..' || trimmed.includes('..')) return null;
  return SAFE_CALLER_SESSION_RE.test(trimmed) ? trimmed : null;
}

function sanitizeCallerTitle(value) {
  if (typeof value !== 'string') return null;
  const cleaned = value
    .replace(/\p{Cc}+/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim()
    .slice(0, 160)
    .trim();
  return cleaned || null;
}

// Host-supplied identity (Codex `_meta`, DSH/AGY env) always outranks caller-provided hints.
function hasAuthoritativeCaller(env, options) {
  return (
    options.authoritativeCaller === true ||
    Boolean(env?.BRAID_CALLER_SESSION_ID) ||
    Boolean(process.env.BRAID_CALLER_SESSION_ID)
  );
}

function appendCallerFlags(cliArgs, args, env, options) {
  if (hasAuthoritativeCaller(env, options)) return;
  const sessionId = isSafeSessionId(args.caller_session);
  if (sessionId) cliArgs.push('--caller-session', sessionId);
  if (!env?.BRAID_CALLER_SESSION_TITLE && !process.env.BRAID_CALLER_SESSION_TITLE) {
    const title = sanitizeCallerTitle(args.caller_title);
    if (title) cliArgs.push('--caller-title', title);
  }
}

const TOOL_HANDLERS = {
  async braid_send(braidBin, args, cwd, env, options) {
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
    appendCallerFlags(cliArgs, args, env, options);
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

  async braid_continue(braidBin, args, cwd, env, options) {
    const cliArgs = ['continue'];
    if (args.last) {
      cliArgs.push('--last');
      if (args.to) cliArgs.push('--to', String(args.to));
    } else {
      cliArgs.push('--id', String(args.id || ''));
    }
    cliArgs.push('--stdin', '--json');
    appendCommonExecFlags(cliArgs, args);
    appendCallerFlags(cliArgs, args, env, options);
    const res = await runCliAsync(braidBin, cliArgs, {
      cwd,
      stdinText: String(args.prompt ?? ''),
      env,
    });
    return formatTextOutcome(res, res.exitCode !== 0);
  },

  async braid_result(braidBin, args, cwd, env) {
    const fast = await runInProcess(braidBin, 'braid_result', args, cwd, env);
    if (fast) return formatTextOutcome(fast, fast.exitCode !== 0 && fast.exitCode !== 5);
    const cliArgs = [
      'result',
      ...(args.id ? [String(args.id)] : []),
      ...(args.markdown === true ? ['--markdown'] : []),
      ...(args.redact === true ? ['--redact'] : []),
    ];
    const res = await runCliAsync(braidBin, cliArgs, { cwd, env });
    return formatTextOutcome(res, res.exitCode !== 0 && res.exitCode !== 5);
  },

  async braid_worktree(braidBin, args, cwd, env) {
    if (args.action !== 'list' && args.action !== 'cleanup' && args.action !== 'preflight') {
      return {
        isError: true,
        content: [
          {
            type: 'text',
            text: 'braid_worktree: `action` must be "list", "cleanup" or "preflight".',
          },
        ],
      };
    }
    if (args.action === 'list') {
      const fast = await runInProcess(braidBin, 'braid_worktree', args, cwd, env);
      if (fast) return formatTextOutcome(fast, fast.exitCode !== 0);
      const res = await runCliAsync(braidBin, ['worktree', 'list', '--json'], { cwd, env });
      return formatTextOutcome(res, res.exitCode !== 0);
    }
    const name = String(args.name ?? '').trim();
    if (!name) {
      return {
        isError: true,
        content: [{ type: 'text', text: `braid_worktree ${args.action}: \`name\` is required.` }],
      };
    }
    if (args.action === 'preflight') {
      const fast = await runInProcess(braidBin, 'braid_worktree', args, cwd, env);
      if (fast) return formatTextOutcome(fast, fast.exitCode !== 0);
      const cliArgs = ['worktree', 'preflight', name];
      if (args.target_ref) cliArgs.push('--target', String(args.target_ref));
      cliArgs.push('--json');
      const res = await runCliAsync(braidBin, cliArgs, { cwd, env });
      return formatTextOutcome(res, res.exitCode !== 0);
    }
    const cliArgs = [
      'worktree',
      'cleanup',
      name,
      ...(args.force === true ? ['--force'] : []),
      '--json',
    ];
    const res = await runCliAsync(braidBin, cliArgs, { cwd, env });
    return formatTextOutcome(res, res.exitCode !== 0);
  },

  async braid_restart(braidBin, args, cwd, env) {
    const id = String(args.id ?? '').trim();
    if (!id) {
      return {
        isError: true,
        content: [{ type: 'text', text: 'braid_restart: `id` is required.' }],
      };
    }
    const cliArgs = [
      'restart',
      id,
      '--json',
      ...(args.timeout ? ['--timeout', String(args.timeout)] : []),
    ];
    const res = await runCliAsync(braidBin, cliArgs, { cwd, env });
    return formatTextOutcome(res, res.exitCode !== 0);
  },

  async braid_cancel(braidBin, args, cwd, env) {
    const res = await runCliAsync(braidBin, ['cancel', String(args.id || '')], { cwd, env });
    return formatTextOutcome(res, res.exitCode !== 0);
  },

  async braid_status(braidBin, args, cwd, env) {
    const fast = await runInProcess(braidBin, 'braid_status', args, cwd, env);
    if (fast) return formatTextOutcome(fast, fast.exitCode === 1);
    const cliArgs = args.id ? ['status', String(args.id)] : ['status'];
    const res = await runCliAsync(braidBin, cliArgs, {
      cwd,
      env: { ...env, BRAID_MCP_STATUS_VIEW: args.verbose ? 'verbose' : 'compact' },
    });
    return formatTextOutcome(res, res.exitCode === 1);
  },

  async braid_models(braidBin, args, cwd, env) {
    const fast = await runInProcess(braidBin, 'braid_models', args, cwd, env);
    if (fast) return formatTextOutcome(fast, fast.exitCode !== 0);
    const res = await runCliAsync(braidBin, modelsCliArgs(args), { cwd, env });
    return formatTextOutcome(res, res.exitCode !== 0);
  },

  async braid_route(braidBin, args, cwd, env) {
    const fast = await runInProcess(braidBin, 'braid_route', args, cwd, env);
    if (fast) return formatTextOutcome(fast, fast.exitCode !== 0);
    const cliArgs = routeCliArgs(args);
    const hasPrompt = args.prompt !== undefined && args.prompt !== null;
    if (hasPrompt) cliArgs.push('--stdin');
    const res = await runCliAsync(braidBin, cliArgs, {
      cwd,
      stdinText: hasPrompt ? String(args.prompt) : undefined,
      env,
    });
    return formatTextOutcome(res, res.exitCode !== 0);
  },

  async braid_flow(braidBin, args, cwd, env) {
    const action = String(args.action || '').trim();
    const id = String(args.id ?? '').trim();
    if (!['status', 'approve', 'cancel', 'rerun'].includes(action)) {
      return {
        isError: true,
        content: [{ type: 'text', text: 'braid_flow: invalid `action`.' }],
      };
    }
    if (!id) {
      return { isError: true, content: [{ type: 'text', text: 'braid_flow: `id` is required.' }] };
    }
    if (action === 'status') {
      const fast = await runInProcess(braidBin, 'braid_flow', args, cwd, env);
      if (fast) return formatTextOutcome(fast, fast.exitCode !== 0);
      const res = await runCliAsync(braidBin, ['flow', 'status', id, '--json'], { cwd, env });
      return formatTextOutcome(res, res.exitCode !== 0);
    }
    const stage = typeof args.stage === 'string' ? args.stage.trim() : '';
    if (action === 'rerun' && !stage) {
      return {
        isError: true,
        content: [{ type: 'text', text: 'braid_flow rerun: `stage` is required.' }],
      };
    }
    const cliArgs =
      action === 'approve'
        ? ['flow', 'approve', id, ...(stage ? [stage] : []), '--json']
        : action === 'cancel'
          ? ['flow', 'cancel', id, '--json']
          : ['flow', 'rerun', id, '--from', stage, '--json'];
    const res = await runCliAsync(braidBin, cliArgs, { cwd, env });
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
  return handler(braidBin, args, cwdCheck.cwd, options.env || null, options);
}
