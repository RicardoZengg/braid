import { die, durationToMs, JOB_EXIT_CODES, parseCliArgs, printHelp } from './cli-args.mjs';
import {
  cmdConfig,
  cmdDoctor,
  cmdInstall,
  cmdModels,
  cmdUi,
  cmdUninstall,
} from './commands/admin.mjs';
import { cmdAsk, cmdContinue, cmdRestart, cmdSend } from './commands/dispatch.mjs';
import { cmdCancel, cmdObserve, cmdResult, cmdStatus, cmdWait } from './commands/lifecycle.mjs';
import { repoRoot, workspaceStateDir } from './job-store.mjs';
import { cmdWorker } from './job-worker.mjs';
import { checkForUpdate, PACKAGE_VERSION } from './update-check.mjs';

export { durationToMs, JOB_EXIT_CODES, parseCliArgs, repoRoot, workspaceStateDir };

const SUBCOMMAND_HANDLERS = {
  send: cmdSend,
  ask: cmdAsk,
  continue: cmdContinue,
  wait: cmdWait,
  observe: cmdObserve,
  result: cmdResult,
  cancel: cmdCancel,
  restart: cmdRestart,
  handoff: async (opts) => (await import('./handoff.mjs')).cmdHandoff(opts),
  status: cmdStatus,
  flow: async (opts) => (await import('./commands/flow.mjs')).cmdFlow(opts),
  worktree: async (opts) => (await import('./commands/worktree.mjs')).cmdWorktree(opts),
  models: cmdModels,
  config: cmdConfig,
  doctor: cmdDoctor,
  usage: async (opts) => (await import('./usage-ledger.mjs')).cmdUsage(opts),
  prune: async (opts) => (await import('./doctor-hygiene.mjs')).cmdPrune(opts),
  install: cmdInstall,
  uninstall: cmdUninstall,
  ui: cmdUi,
  _update_check: () => checkForUpdate(),
  _worker: (opts) => cmdWorker(opts._[0]),
  _flow_worker: async (opts) => (await import('./commands/flow.mjs')).cmdFlowWorker(opts._[0]),
};

export async function main(argv = process.argv.slice(2)) {
  try {
    const { subcmd, opts } = parseCliArgs(argv);
    if (opts.version) {
      process.stdout.write(`braid ${PACKAGE_VERSION}\n`);
      return;
    }
    if (!subcmd || subcmd === 'help' || opts.help) {
      printHelp();
      return;
    }
    const handler = Object.prototype.hasOwnProperty.call(SUBCOMMAND_HANDLERS, subcmd)
      ? SUBCOMMAND_HANDLERS[subcmd]
      : null;
    if (!handler) {
      die(`unknown subcommand "${subcmd}" (run \`braid --help\`)`);
    }
    await handler(opts);
  } catch (error) {
    if (!error?.alreadyPrinted) {
      process.stderr.write(`braid error: ${error?.message || error}\n`);
    }
    process.exitCode = error?.exitCode ?? 1;
  }
}
