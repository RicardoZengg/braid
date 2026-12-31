// Loaded lazily from the version-checked package, never from the copied plugin directory.
import { fileURLToPath } from 'node:url';
import * as jobStore from './job-store.mjs';
import * as cliArgs from './cli-args.mjs';
import * as diagnostics from './job-diagnostics.mjs';
import * as config from './config.mjs';
import * as flowStatus from './flow/status.mjs';
import { resolveCoreBackend } from './native-core.mjs';
import { readWithWorkerProbe } from './process-tree.mjs';

export function loadMcpAdapter() {
  return {
    srcDir: fileURLToPath(new URL('.', import.meta.url)),
    backend: resolveCoreBackend(),
    jobStore,
    cliArgs,
    diagnostics,
    config,
    flowStatus,
    readWithWorkerProbe,
  };
}
