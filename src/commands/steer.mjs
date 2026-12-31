import { randomUUID } from 'node:crypto';
import { die, readTaskPrompt } from '../cli-args.mjs';
import { repoRoot } from '../job-store.mjs';
import { invokeNativeDispatchOp } from '../native-core.mjs';
import { previewSteer, readSteerReceipt } from '../steer.mjs';
import { executeSteer, steerRoots } from '../steer-runtime.mjs';

export async function cmdSteer(opts) {
  const allowed = [
    '_',
    'operationId',
    'executionId',
    'trajectory',
    'receipt',
    'json',
    'dryRun',
    'prompt',
    'promptFile',
    'stdin',
  ];
  if (opts._.length !== 1 || Object.keys(opts).some((key) => !allowed.includes(key)))
    die('steer requires <job-id> and does not accept launch overrides');
  const request = {
    jobId: opts._[0],
    operationId: opts.operationId ?? randomUUID(),
    executionId: opts.executionId,
    trajectoryId: opts.trajectory,
  };
  const scope = { entry: 'cli', roots: steerRoots(repoRoot()), canSteer: true };
  let result;
  if (opts.receipt) {
    if (
      !opts.operationId ||
      opts.dryRun ||
      opts.stdin ||
      opts.prompt !== undefined ||
      opts.promptFile !== undefined
    )
      die('steer --receipt requires --operation-id <id> and no prompt');
    result = readSteerReceipt(scope, request);
  } else {
    request.prompt = readTaskPrompt(opts);
    const plan = previewSteer(scope, request);
    result = plan;
    if (!opts.dryRun && (plan.ok || plan.reason === 'operation_exists')) {
      request.executionId = plan.receipt?.execution_id ?? plan.execution_id;
      request.trajectoryId = plan.trajectory_id;
      request.confirmedWorkerId = plan.worker_id;
      const notice = plan.interrupts ? ' (interrupt and resume after verified exit)' : '';
      process.stderr.write(`[braid] steer operation_id=${request.operationId}${notice}\n`);
      result = await executeSteer(scope, request);
    }
  }
  const r = result.receipt;
  if (opts.json) process.stdout.write(JSON.stringify(result) + '\n');
  else if (!result.ok)
    process.stderr.write(
      `braid steer: ${result.reason}` +
        `${result.successor_job_id ? `: ${result.successor_job_id}` : ''}\n`
    );
  else if (r)
    process.stdout.write(
      `${r.operation_id} ${r.method}: ${r.progress}` +
        (r.reason ? ` (${r.reason})` : '') +
        `${r.continued_job_id ? ` → ${r.continued_job_id}` : ''}\n`
    );
  else process.stdout.write(`${planText(result)}\n`);
  if (!result.ok) process.exitCode = 1;
  else if (r && !opts.receipt) {
    const native = invokeNativeDispatchOp('steer_execute', { receipt: r });
    const code =
      native?.exitCode ??
      (['continued', 'injected'].includes(r.progress) ? 0 : r.progress === 'stopped' ? 3 : 2);
    if (code) process.exitCode = code;
  }
}

function planText(plan) {
  return `${plan.job_id}: ${plan.method} (execution ${plan.execution_id})`;
}
