export const FLOW_MCP_TOOL = {
  name: 'braid_flow',
  description:
    'Run a `.braid/flows/<name>/flow.mjs` flow, list flows (`list: true`), or inspect a trace.',
  inputSchema: {
    type: 'object',
    properties: {
      cwd: {
        type: 'string',
        description: 'Workspace/repository directory (absolute path).',
      },
      flow: {
        type: 'string',
        description: 'Flow name or `.mjs`/directory path.',
      },
      prompt: {
        type: 'string',
        description: 'Instructions passed as `prompt`.',
      },
      list: {
        type: 'boolean',
        description: 'true = list flows.',
      },
      trace: {
        type: 'string',
        description: 'Flow ID (`flow-xxxx`) to inspect.',
      },
      approve: {
        type: 'string',
        description: 'Paused flow ID (`flow-xxxx`).',
      },
      stage: {
        type: 'string',
        description: 'Stage key to approve.',
      },
      resume: {
        type: 'string',
        description: 'Flow ID (`flow-xxxx`) to resume.',
      },
      markdown: {
        type: 'boolean',
        description: 'Markdown + Mermaid report.',
      },
      timeout: {
        type: 'string',
        description: 'Overall finite limit (default "120m").',
      },
      restricted: {
        type: 'boolean',
        description: 'true = restricted children.',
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
