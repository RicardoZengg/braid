import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { createInterface } from 'node:readline';
import { MessageChannel, receiveMessageOnPort, Worker, workerData } from 'node:worker_threads';
import {
  CORE_CONTRACT_VERSION as version,
  CORE_EFFECT_STATES,
  CORE_ERROR_CATEGORIES,
  encodeCoreJson,
} from '../core-contract.mjs';
import { resolveNativeBraidBin } from '../native-bin.mjs';

const MAX_INPUT = 40 * 1024 * 1024;
const MAX_RESULT = 4 * 1024 * 1024;
let session;

// The SDK has synchronous entrypoints (including calls under state.lock). Only the
// worker does async pipe I/O; a single outstanding frame needs no request IDs.
if (workerData?.flowBridge) {
  const { port, bin, ready } = workerData.flowBridge;
  const child = spawn(bin, ['_bridge'], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
  const notify = (state) => {
    Atomics.store(ready, 0, state);
    Atomics.notify(ready, 0);
  };
  const fail = () => {
    notify(-1);
    port.close();
    child.stdin.destroy();
  };
  child.on('error', fail).on('close', fail);
  child.stdin.on('error', fail);
  child.stdout.on('error', fail);
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  lines.on('line', (line) => {
    port.postMessage(line);
    notify(1);
  });
  port.on('message', (frame) => child.stdin.write(frame));
  port.on('close', () => child.stdin.end());
}

function failure(message, category = 'execution_failed', effect = 'unknown') {
  return Object.assign(new Error(message), { category, effect });
}

function connect(bin) {
  const { port1, port2 } = new MessageChannel();
  const ready = new Int32Array(new SharedArrayBuffer(4));
  const worker = new Worker(new URL(import.meta.url), {
    workerData: { flowBridge: { bin, port: port2, ready } },
    transferList: [port2],
    execArgv: [],
  });
  worker.on('error', () => Atomics.store(ready, 0, -1));
  worker.unref();
  port1.unref();
  return { bin, ready, port: port1, worker };
}

function exchange(bin, frame) {
  if (!session || session.bin !== bin) {
    session?.port.close();
    session = connect(bin);
  }
  const { port, ready, worker } = session;
  port.postMessage(frame);
  Atomics.wait(ready, 0, 0, 30_000);
  if (Atomics.compareExchange(ready, 0, 1, 0) === 1) {
    return receiveMessageOnPort(port)?.message;
  }
  // Never replay a request after a broken pipe: a commit might have succeeded.
  port.close();
  void worker.terminate();
  session = null;
  throw failure('braid _bridge disconnected or timed out.');
}

function request(kind, operation, input, options) {
  const bin = resolveNativeBraidBin();
  if (!bin) {
    throw failure(
      'Cannot find braid _bridge; set BRAID_BIN_NATIVE.',
      'capability_unavailable',
      'not_applied'
    );
  }
  const payload = JSON.parse(JSON.stringify(input));
  const frame = `${encodeCoreJson({ version, kind, operation, payload })}\n`;
  if (Buffer.byteLength(frame) > MAX_INPUT) {
    throw failure('Flow request too large.', 'invalid_input', 'not_applied');
  }
  // Launches must inherit this turn's environment (including the scoped roster),
  // not the environment captured when the first preset was declared.
  const line = options
    ? spawnSync(bin, ['_bridge'], {
        ...options,
        input: frame,
        encoding: 'utf8',
        windowsHide: true,
        maxBuffer: MAX_RESULT + 1024,
        timeout: 30_000,
      }).stdout
    : exchange(bin, frame);
  let response;
  try {
    response = JSON.parse(line);
  } catch {
    throw failure('Invalid braid _bridge response.');
  }
  if (response?.version !== version) throw failure('Incompatible braid _bridge version.');
  const { ok, result, error, reasons, evidenceVersion } = response;
  if (
    ok === false &&
    CORE_ERROR_CATEGORIES.includes(error?.category) &&
    CORE_EFFECT_STATES.includes(error.effect)
  ) {
    throw failure(error.category, error.category, error.effect);
  }
  const validReasons = Array.isArray(reasons) && reasons.every((r) => typeof r === 'string');
  const validEvidence = evidenceVersion === null || typeof evidenceVersion === 'string';
  if (
    ok !== true ||
    error !== undefined ||
    !result ||
    typeof result !== 'object' ||
    Array.isArray(result) ||
    !validReasons ||
    !validEvidence ||
    Buffer.byteLength(line) > MAX_RESULT + 1024
  ) {
    throw failure('Invalid braid _bridge response.');
  }
  return result;
}

export function nativeState(operation, payload) {
  return request('state', operation, payload);
}

export function dispatchTurn({ env, ...turn }) {
  return request('flow', 'dispatch_turn', turn, {
    cwd: turn.cwd,
    env: { ...process.env, ...env },
  });
}

export function braidHomeDir() {
  return (
    process.env.BRAID_HOME || process.env.BRAID_CONFIG_DIR || path.join(os.homedir(), '.braid')
  );
}

export function workspace(cwd = process.cwd()) {
  return nativeState('workspace', { cwd: path.resolve(cwd), home: path.resolve(braidHomeDir()) });
}

// Host objects can contain optional undefined fields. Keep the wire JSON-only,
// and let legacy validators supply the public FlowError and its exact diagnostics.
export function nativeFlow(operation, payload, { strict = false } = {}) {
  const input = typeof payload === 'function' ? payload() : payload;
  if (!input) return null;
  try {
    return request('flow', operation, input);
  } catch (err) {
    if (
      !strict &&
      err.effect === 'not_applied' &&
      ['invalid_input', 'not_found'].includes(err.category)
    )
      return null;
    throw err;
  }
}

export function frozenFlowSource(job) {
  if (!job?.spec_file) return null;
  try {
    const def = JSON.parse(fs.readFileSync(job.spec_file, 'utf8')).workflow_definition;
    if (
      !def ||
      (def.definitionHash &&
        job.workflow?.definition_hash &&
        def.definitionHash !== job.workflow.definition_hash)
    )
      return null;
    return JSON.stringify(def);
  } catch {
    return null;
  }
}
