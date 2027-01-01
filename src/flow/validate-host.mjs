// Called directly by the native CLI. Never dispatch back through bin/braid.mjs.
import path from 'node:path';
import { parseCliArgs } from '../cli-args.mjs';
import { repoRoot } from '../workspace-paths.mjs';
import { validateFlowFile } from './validate.mjs';

const { opts } = parseCliArgs(process.argv.slice(2));
const result = await validateFlowFile(opts._[1], {
  workspaceRoot: repoRoot(),
  explicitConfigPath: opts.config ? path.resolve(opts.config) : null,
});
process.stdout.write(JSON.stringify(result));
