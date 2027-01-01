#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { resolveNativeBraidBin } from '../src/native-bin.mjs';

const worker = process.argv[2] === '_flow_worker';
const native = worker ? null : resolveNativeBraidBin();
if (worker) {
  await (await import('../src/flow/worker-host.mjs')).cmdFlowWorker(process.argv[3]);
} else if (native) {
  const { status, signal, error } = spawnSync(native, process.argv.slice(2), { stdio: 'inherit' });
  if (error) {
    process.stderr.write(`braid error: ${error.message}\n`);
  }
  process.exitCode = status ?? 1;
  if (signal) process.kill(process.pid, signal);
} else {
  const { main } = await import('../src/cli.mjs');
  await main();
}
