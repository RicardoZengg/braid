import { realpathSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CORE_CONTRACT_VERSION,
  CORE_EFFECT_STATES,
  CORE_OPERATIONS,
  coreError,
  encodeCoreJson,
  validateByteOffset,
} from './core-contract.mjs';

const TIMELINE = 'readJobEventTimeline';
const JS_STATUS = { backend: 'js', reason: null, handshake: null };
let status = JS_STATUS;
let cached;

export function resolveCoreBackend(mode = process.env.BRAID_CORE_BACKEND) {
  return mode === 'auto' || mode === 'rust' ? mode : 'js';
}

export function getNativeCoreStatus() {
  return structuredClone(status);
}

export function resetNativeCoreForTest() {
  cached = undefined;
  status = JS_STATUS;
}

function fail(category, effect = 'not_applied') {
  throw Object.assign(new Error(category), coreError(category, effect));
}

function parseWire(text) {
  if (typeof text !== 'string') throw new TypeError('Expected JSON text');
  return JSON.parse(text);
}

function load(file) {
  let addon;
  try {
    // Require an exact native file, not a package directory or an extension fallback.
    const target = realpathSync(file);
    if (!target.endsWith('.node') || !statSync(target).isFile()) return { reason: 'invalid_path' };
    addon = createRequire(import.meta.url)(target);
  } catch (error) {
    return { reason: error?.code === 'ENOENT' ? 'missing' : 'load_failed' };
  }

  try {
    const { version, operations } = parseWire(addon.getHandshakeJson());
    if (
      !Number.isSafeInteger(version) ||
      !Array.isArray(operations) ||
      !operations.every((op) => typeof op === 'string')
    ) {
      return { reason: 'invalid_handshake' };
    }
    const handshake = { version, operations };
    if (version !== CORE_CONTRACT_VERSION) return { handshake, reason: 'version_mismatch' };
    if (!operations.includes(TIMELINE)) return { handshake, reason: 'missing_operation' };
    if (typeof addon.readJobEventTimelineJson !== 'function') {
      return { handshake, reason: 'missing_export' };
    }
    return { handshake, addon };
  } catch {
    return { reason: 'invalid_handshake' };
  }
}

function binding(nodePath = process.env.BRAID_RUST_NODE_PATH) {
  const file =
    nodePath === undefined
      ? fileURLToPath(new URL('../rust/target/release/braid_node.node', import.meta.url))
      : typeof nodePath === 'string' && resolve(nodePath);
  if (!file) return { reason: 'invalid_path' };
  if (cached?.file !== file) cached = { file, ...load(file) };
  return cached;
}

function invokeTimeline(addon, request) {
  let text, response;
  try {
    text = addon.readJobEventTimelineJson(request);
    response = parseWire(text);
  } catch {
    // Neither loader details nor native exception text belong in a public error.
    fail('execution_failed');
  }
  if (response?.version !== CORE_CONTRACT_VERSION) fail('capability_unavailable');
  const { ok, error, result, reasons, evidenceVersion } = response;
  const contract = CORE_OPERATIONS[TIMELINE];
  if (
    ok === false &&
    contract.errors.includes(error?.category) &&
    CORE_EFFECT_STATES.includes(error.effect)
  ) {
    fail(error.category, error.effect);
  }
  if (
    ok !== true ||
    error !== undefined ||
    !Array.isArray(reasons) ||
    !reasons.every((reason) => typeof reason === 'string') ||
    !(evidenceVersion === null || typeof evidenceVersion === 'string') ||
    !Array.isArray(result?.items) ||
    !Number.isSafeInteger(result.byte_offset) ||
    result.byte_offset < 0 ||
    // The budget excludes the envelope. Don't re-encode results that already fit.
    (Buffer.byteLength(text) > contract.maxBytes &&
      Buffer.byteLength(JSON.stringify(result)) > contract.maxBytes)
  ) {
    fail('execution_failed');
  }
  return result;
}

// Only a pre-dispatch decision can select the existing JS reader.
export function tryReadNativeTimeline(eventsFile, maxItems, byteOffset, options) {
  const mode = resolveCoreBackend(options.mode);
  if (mode === 'js') {
    status = JS_STATUS;
    return null;
  }
  const { addon, handshake = null, reason = null } = binding(options.nodePath);
  if (!addon) {
    status = { backend: mode === 'auto' ? 'js' : null, reason, handshake };
    if (mode === 'rust') fail('capability_unavailable');
    return null;
  }
  status = { backend: null, reason: null, handshake };
  if (
    typeof eventsFile !== 'string' ||
    !eventsFile.trim() ||
    !Number.isSafeInteger(maxItems) ||
    maxItems < 1
  ) {
    fail('invalid_input');
  }
  const request = encodeCoreJson({
    version: CORE_CONTRACT_VERSION,
    kind: 'query',
    operation: TIMELINE,
    payload: { eventsFile, maxItems, byteOffset: validateByteOffset(byteOffset) },
  });
  status.backend = 'rust';
  return invokeTimeline(addon, request);
}
