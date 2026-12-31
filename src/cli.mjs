import { spawnSync } from 'node:child_process';
import {
  die,
  durationToMs,
  JOB_EXIT_CODES,
  PACKAGE_VERSION,
  parseCliArgs,
  printHelp,
} from './cli-args.mjs';
import { resolveNativeBraidBin } from './native-bin.mjs';
import { repoRoot, workspaceStateDir } from './workspace-paths.mjs';

export { durationToMs, JOB_EXIT_CODES, parseCliArgs, repoRoot, workspaceStateDir };

export async function main(argv = process.argv.slice(2)) {
  try {
    // Leave native-only flags (including future ones) to the native parser.
    const local =
      !argv.length ||
      argv[0] === 'help' ||
      argv[0] === '_flow_worker' ||
      argv.some((arg) => ['-h', '--help', '-v', '--version'].includes(arg));
    if (local) {
      const { subcmd, opts } = parseCliArgs(argv);
      if (opts.version) {
        process.stdout.write(`braid ${PACKAGE_VERSION}\n`);
        return;
      }
      if (!subcmd || subcmd === 'help' || opts.help) return printHelp();
      if (subcmd === '_flow_worker') {
        await (await import('./flow/worker-host.mjs')).cmdFlowWorker(opts._[0]);
        return;
      }
    }
    const native = resolveNativeBraidBin();
    if (!native) die('Cannot find the native braid binary; set BRAID_BIN_NATIVE to its path.');
    const { status, signal, error } = spawnSync(native, argv, { stdio: 'inherit' });
    if (error) throw error;
    process.exitCode = status ?? 1;
    if (signal) process.kill(process.pid, signal);
  } catch (error) {
    if (!error?.alreadyPrinted) process.stderr.write(`braid error: ${error?.message || error}\n`);
    process.exitCode = error?.exitCode ?? 1;
  }
}
