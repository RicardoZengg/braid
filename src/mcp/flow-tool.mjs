export const FLOW_MCP_TOOL = {
  name: 'braid_flow',
  description:
    'Launch a detached `braid-flow` programmable multi-agent `.mjs` workflow ' +
    '(`<workspace>/.braid/flows/<name>/flow.mjs`, `~/.braid/flows/<name>/flow.mjs`, ' +
    'single-file `<name>.mjs`, or explicit `.mjs`/directory path), list flows (`list: true`), ' +
    'or inspect a run trace (`trace: "<flow-id>"`). Returns `job_id` (`flow-xxxx`); ' +
    'collect with `braid_wait`, peek with `braid_observe`, or abort with `braid_cancel`.',
  inputSchema: {
    type: 'object',
    properties: {
      cwd: {
        type: 'string',
        description: 'Absolute path to the workspace/repository directory.',
      },
      flow: {
        type: 'string',
        description: 'Flow preset name (e.g. "dev") or path to a `.mjs` flow file or directory.',
      },
      prompt: {
        type: 'string',
        description: 'Task instructions passed as `prompt` to the flow entry function.',
      },
      list: {
        type: 'boolean',
        description: 'Set true to list discovered workspace and global flows instead of running.',
      },
      trace: {
        type: 'string',
        description: 'Flow ID (`flow-xxxx`) to inspect its stage profile / Mermaid trace.',
      },
      approve: {
        type: 'string',
        description: 'Paused staged workflow ID (`flow-xxxx`) to approve and resume.',
      },
      stage: {
        type: 'string',
        description: 'Optional stage key to approve when using `approve`.',
      },
      resume: {
        type: 'string',
        description: 'Staged workflow ID (`flow-xxxx`) to resume from its persisted checkpoint.',
      },
      markdown: {
        type: 'boolean',
        description: 'With `trace`, return a PR-ready Markdown report with Mermaid loop diagram.',
      },
      timeout: {
        type: 'string',
        description: 'Optional flow hard limit up to "120m" (default "120m").',
      },
      restricted: {
        type: 'boolean',
        description:
          'Set true to propagate restricted target permissions (`--restricted`) across all ' +
          'spawned child harness executions; false/omitted uses braid config default ' +
          '("unrestricted").',
      },
    },
    required: ['cwd'],
  },
};

function hasValidFlowLaunchId(stdout) {
  try {
    const parsed = JSON.parse(String(stdout || '').trim());
    if (!parsed || typeof parsed !== 'object') return false;
    const jobId = typeof parsed.job_id === 'string' && parsed.job_id.trim();
    const flowId = typeof parsed.flow_id === 'string' && parsed.flow_id.trim();
    return Boolean(jobId || flowId);
  } catch {
    return false;
  }
}

export async function runFlowMcpTool(runCliAsync, formatTextOutcome, braidBin, args, cwd, env) {
  if (args.list) {
    const res = await runCliAsync(braidBin, ['flow', 'list', '--json'], { cwd, env });
    return formatTextOutcome(res, res.exitCode !== 0);
  }
  if (args.trace) {
    const fmt = args.markdown ? '--markdown' : '--json';
    const res = await runCliAsync(braidBin, ['flow', 'trace', String(args.trace), fmt], {
      cwd,
      env,
    });
    return formatTextOutcome(res, res.exitCode !== 0);
  }
  if (args.approve) {
    const cliArgs = ['flow', 'approve', String(args.approve)];
    if (args.stage) cliArgs.push(String(args.stage));
    cliArgs.push('--json');
    const res = await runCliAsync(braidBin, cliArgs, { cwd, env });
    return formatTextOutcome(res, res.exitCode !== 0);
  }
  if (args.resume) {
    const res = await runCliAsync(braidBin, ['flow', 'resume', String(args.resume), '--json'], {
      cwd,
      env,
    });
    return formatTextOutcome(res, res.exitCode !== 0);
  }
  const flowSpec = String(args.flow || '').trim();
  if (!flowSpec) {
    return {
      isError: true,
      content: [
        { type: 'text', text: 'braid_flow requires `flow` (or `list: true` / `trace: "<id>"`).' },
      ],
    };
  }
  if (flowSpec.startsWith('-')) {
    return {
      isError: true,
      content: [{ type: 'text', text: `braid_flow: invalid flow specifier "${flowSpec}".` }],
    };
  }
  const cliArgs = ['flow', 'run', '--stdin', '--json'];
  if (args.restricted === true) cliArgs.push('--restricted');
  else if (args.restricted === false) cliArgs.push('--unrestricted');
  if (args.timeout) cliArgs.push('--timeout', String(args.timeout));
  cliArgs.push('--', flowSpec);
  const res = await runCliAsync(braidBin, cliArgs, {
    cwd,
    stdinText: String(args.prompt ?? ''),
    env,
  });
  return formatTextOutcome(res, res.exitCode !== 0 || !hasValidFlowLaunchId(res.stdout));
}
