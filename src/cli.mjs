import {
  die,
  durationToMs,
  JOB_EXIT_CODES,
  PACKAGE_VERSION,
  parseCliArgs,
  printHelp,
} from './cli-args.mjs';
import { repoRoot, workspaceStateDir } from './job-store.mjs';

export { durationToMs, JOB_EXIT_CODES, parseCliArgs, repoRoot, workspaceStateDir };

const SUBCOMMAND_HANDLERS = {
  send: async (opts) => (await import('./commands/dispatch.mjs')).cmdSend(opts),
  ask: async (opts) => (await import('./commands/dispatch.mjs')).cmdAsk(opts),
  steer: async (opts) => (await import('./commands/steer.mjs')).cmdSteer(opts),
  continue: async (opts) => (await import('./commands/dispatch.mjs')).cmdContinue(opts),
  wait: async (opts) => (await import('./commands/lifecycle.mjs')).cmdWait(opts),
  observe: async (opts) => (await import('./commands/lifecycle.mjs')).cmdObserve(opts),
  result: async (opts) => (await import('./commands/lifecycle.mjs')).cmdResult(opts),
  cancel: async (opts) => (await import('./commands/lifecycle.mjs')).cmdCancel(opts),
  callback: async (opts) => (await import('./commands/lifecycle.mjs')).cmdCallback(opts),
  restart: async (opts) => (await import('./commands/dispatch.mjs')).cmdRestart(opts),
  handoff: async (opts) => (await import('./handoff.mjs')).cmdHandoff(opts),
  fork: async (opts) => (await import('./fork.mjs')).cmdFork(opts),
  status: async (opts) => (await import('./commands/lifecycle.mjs')).cmdStatus(opts),
  flow: async (opts) => (await import('./commands/flow.mjs')).cmdFlow(opts),
  worktree: async (opts) => (await import('./commands/worktree.mjs')).cmdWorktree(opts),
  route: async (opts) => (await import('./commands/route.mjs')).cmdRoute(opts),
  models: async (opts) => (await import('./commands/admin.mjs')).cmdModels(opts),
  config: async (opts) => (await import('./commands/admin.mjs')).cmdConfig(opts),
  doctor: async (opts) => (await import('./commands/admin.mjs')).cmdDoctor(opts),
  usage: async (opts) => (await import('./usage-ledger.mjs')).cmdUsage(opts),
  prune: async (opts) => (await import('./doctor-hygiene.mjs')).cmdPrune(opts),
  install: async (opts) => (await import('./commands/admin.mjs')).cmdInstall(opts),
  uninstall: async (opts) => (await import('./commands/admin.mjs')).cmdUninstall(opts),
  ui: async (opts) => (await import('./commands/admin.mjs')).cmdUi(opts),
  update: async (opts) => (await import('./commands/admin.mjs')).cmdUpdate(opts),
  _update_check: async () => {
    // Respect `updateCheck: false` even when the detached MCP/background probe triggers this.
    const { config } = (await import('./config.mjs')).loadEffectiveConfig();
    return (await import('./update-check.mjs')).checkForUpdate({ config });
  },
  _worker: async (opts) => (await import('./job-worker.mjs')).cmdWorker(opts._[0]),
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
