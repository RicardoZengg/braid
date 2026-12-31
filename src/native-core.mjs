import { realpathSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CORE_CONTRACT_VERSION,
  CORE_EFFECT_STATES,
  CORE_ERROR_CATEGORIES,
  CORE_OPERATIONS,
  coreError,
  encodeCoreJson,
  validateByteOffset,
} from './core-contract.mjs';

const TIMELINE = 'readJobEventTimeline';
const READONLY_METHOD = 'invokeReadonlyQueryJson';
const ACTION_METHOD = 'invokeCoreActionJson';
const MIRROR_LIMIT = 8;
const JS_STATUS = { backend: 'js', reason: null, handshake: null };
let status = JS_STATUS;
let cached;
const timelineMirror = new Map();

export function resolveCoreBackend(mode = process.env.BRAID_CORE_BACKEND) {
  return mode === 'auto' || mode === 'rust' ? mode : 'js';
}

export function getNativeCoreStatus() {
  return structuredClone(status);
}

export function resetNativeCoreForTest() {
  cached = undefined;
  status = JS_STATUS;
  timelineMirror.clear();
}

function rememberMirror(key, entry) {
  timelineMirror.delete(key);
  timelineMirror.set(key, entry);
  while (timelineMirror.size > MIRROR_LIMIT) {
    timelineMirror.delete(timelineMirror.keys().next().value);
  }
}

function cloneTimelineShallow(result) {
  const tel = { ...result.telemetry };
  if (tel.usage) tel.usage = { ...tel.usage };
  if (tel.context_usage) tel.context_usage = { ...tel.context_usage };
  if (Array.isArray(tel.step_metrics)) tel.step_metrics = tel.step_metrics.slice();
  if (tel.speed) tel.speed = { ...tel.speed };
  if (tel.timing_ms) tel.timing_ms = { ...tel.timing_ms };
  return {
    ...result,
    items: result.items.slice(),
    active_tool: result.active_tool ? { ...result.active_tool } : null,
    timing_ms: { ...result.timing_ms },
    telemetry: tel,
  };
}

function invokeTimelineDelta(addon, mirrorKey, eventsFile, maxItems) {
  const prior = timelineMirror.get(mirrorKey);
  const knownVersion = prior?.version ?? 0;
  let text, response;
  try {
    text = addon.readJobEventTimelineDeltaJson(eventsFile, maxItems, knownVersion);
    response = parseWire(text);
  } catch {
    timelineMirror.delete(mirrorKey);
    fail('execution_failed');
  }
  if (response?.version !== CORE_CONTRACT_VERSION) {
    timelineMirror.delete(mirrorKey);
    fail('capability_unavailable');
  }
  const { ok, error, delta } = response;
  const contract = CORE_OPERATIONS[TIMELINE];
  if (
    ok === false &&
    contract.errors.includes(error?.category) &&
    CORE_EFFECT_STATES.includes(error.effect)
  ) {
    timelineMirror.delete(mirrorKey);
    fail(error.category, error.effect);
  }
  if (ok !== true || !delta || typeof delta.mode !== 'string') {
    timelineMirror.delete(mirrorKey);
    fail('execution_failed');
  }
  if (delta.mode === 'unchanged') {
    if (!prior || delta.evidence_version !== prior.version) {
      timelineMirror.delete(mirrorKey);
      return invokeTimelineDelta(addon, mirrorKey, eventsFile, maxItems);
    }
    rememberMirror(mirrorKey, prior);
    return cloneTimelineShallow(prior.result);
  }
  if (delta.mode === 'patch') {
    const p = delta.patch;
    if (!prior || !p || !Array.isArray(p.updated) || !Array.isArray(p.appended)) {
      timelineMirror.delete(mirrorKey);
      return invokeTimelineDelta(addon, mirrorKey, eventsFile, maxItems);
    }
    const items = p.popped > 0 ? prior.result.items.slice(p.popped) : prior.result.items.slice();
    for (const [idx, item] of p.updated) items[idx] = item;
    for (const item of p.appended) items.push(item);
    const merged = {
      items,
      total_tool_calls: p.total_tool_calls,
      total_thinking: p.total_thinking,
      streaming_text: p.streaming_text,
      byte_offset: p.byte_offset,
      truncated: p.truncated,
      live_state: p.live_state,
      active_tool: p.active_tool,
      reconnect_attempt: p.reconnect_attempt,
      last_event_ts: p.last_event_ts,
      timing_ms: p.timing_ms,
      telemetry: p.telemetry ?? prior.result.telemetry,
    };
    rememberMirror(mirrorKey, { version: delta.evidence_version, result: merged });
    return cloneTimelineShallow(merged);
  }
  if (delta.mode === 'full' && Array.isArray(delta.result?.items)) {
    if (
      Buffer.byteLength(text) > contract.maxBytes &&
      Buffer.byteLength(JSON.stringify(delta.result)) > contract.maxBytes
    ) {
      timelineMirror.delete(mirrorKey);
      fail('execution_failed');
    }
    if (delta.evidence_version > 0) {
      rememberMirror(mirrorKey, { version: delta.evidence_version, result: delta.result });
    } else {
      timelineMirror.delete(mirrorKey);
    }
    return cloneTimelineShallow(delta.result);
  }
  timelineMirror.delete(mirrorKey);
  fail('execution_failed');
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

const CHANNEL_HANDSHAKES = {
  [ACTION_METHOD]: 'getActionHandshakeJson',
  invokeStateOpJson: 'getStateHandshakeJson',
  invokeFlowOpJson: 'getFlowHandshakeJson',
  invokeRuntimeOpJson: 'getRuntimeHandshakeJson',
  invokeDispatchOpJson: 'getDispatchHandshakeJson',
};

function selectAddon(mode, nodePath, operation, method) {
  let { addon, handshake = null, reason } = binding(nodePath);
  const channelHandshake = CHANNEL_HANDSHAKES[method];
  try {
    if (addon && channelHandshake) {
      if (typeof addon[channelHandshake] !== 'function') reason = 'missing_export';
      else {
        handshake = parseWire(addon[channelHandshake]());
        if (handshake.version !== CORE_CONTRACT_VERSION) reason = 'version_mismatch';
        else if (
          !Array.isArray(handshake.operations) ||
          !handshake.operations.every((op) => typeof op === 'string')
        )
          reason = 'invalid_handshake';
      }
    }
    if (addon && !reason && !handshake.operations.includes(operation)) reason = 'missing_operation';
    else if (addon && !reason && typeof addon[method] !== 'function') reason = 'missing_export';
  } catch {
    reason = 'invalid_handshake';
  }
  if (reason) {
    timelineMirror.clear();
    // A missing peer may become available at the same path on the next query.
    if (method === READONLY_METHOD || channelHandshake) cached = undefined;
    status = { backend: mode === 'auto' ? 'js' : null, reason, handshake };
    if (mode === 'rust') fail('capability_unavailable');
    return null;
  }
  status = { backend: null, reason: null, handshake };
  return addon;
}

function invokeQuery(addon, method, operation, request) {
  let text, response;
  try {
    text = addon[method](request);
    response = parseWire(text);
  } catch {
    // Neither loader details nor native exception text belong in a public error.
    fail('execution_failed');
  }
  if (response?.version !== CORE_CONTRACT_VERSION) fail('capability_unavailable');
  const { ok, error, result, reasons, evidenceVersion } = response;
  const contract = CORE_OPERATIONS[operation];
  const errors = operation === TIMELINE ? contract.errors : CORE_ERROR_CATEGORIES;
  if (
    ok === false &&
    errors.includes(error?.category) &&
    CORE_EFFECT_STATES.includes(error.effect)
  ) {
    fail(error.category, error.effect);
  }
  // The budget excludes the envelope, but observe's public JSON includes a final LF.
  const maxBytes =
    method === 'invokeRuntimeOpJson' || method === 'invokeDispatchOpJson'
      ? 40 * 1024 * 1024
      : CHANNEL_HANDSHAKES[method]
        ? 4 * 1024 * 1024
        : contract.maxBytes - (operation === 'query.observe' ? 1 : 0);
  if (
    ok !== true ||
    error !== undefined ||
    !Array.isArray(reasons) ||
    !reasons.every((reason) => typeof reason === 'string') ||
    !(evidenceVersion === null || typeof evidenceVersion === 'string') ||
    !result ||
    typeof result !== 'object' ||
    Array.isArray(result) ||
    (operation === TIMELINE &&
      (!Array.isArray(result.items) ||
        !Number.isSafeInteger(result.byte_offset) ||
        result.byte_offset < 0)) ||
    ((operation !== TIMELINE || Buffer.byteLength(text) > maxBytes) &&
      Buffer.byteLength(JSON.stringify(result)) > maxBytes)
  ) {
    fail('execution_failed');
  }
  return result;
}

function invokeChannel(method, kind, operation, payload, options = {}) {
  const mode = resolveCoreBackend(options.mode);
  if (mode === 'js') {
    status = JS_STATUS;
    return null;
  }
  if (
    typeof operation !== 'string' ||
    !operation.trim() ||
    !payload ||
    typeof payload !== 'object' ||
    Array.isArray(payload)
  )
    fail('invalid_input');
  const addon = selectAddon(mode, options.nodePath, operation, method);
  if (!addon) return null;
  const request = encodeCoreJson({
    version: CORE_CONTRACT_VERSION,
    kind,
    operation,
    payload,
  });
  status.backend = 'rust';
  return invokeQuery(addon, method, operation, request);
}

// Trusted host facts only. These operations return decisions, never commit side effects.
export function invokeNativeCoreAction(operation, payload, options = {}) {
  return invokeChannel(ACTION_METHOD, 'action', operation, payload, options);
}

export function invokeNativeStateOp(operation, payload, options = {}) {
  return invokeChannel('invokeStateOpJson', 'state', operation, payload, options);
}

export function invokeNativeFlowOp(operation, payload, options = {}) {
  return invokeChannel('invokeFlowOpJson', 'flow', operation, payload, options);
}

export function invokeNativeRuntimeOp(operation, payload, options = {}) {
  return invokeChannel('invokeRuntimeOpJson', 'runtime', operation, payload, options);
}

export function invokeNativeDispatchOp(operation, payload, options = {}) {
  return invokeChannel('invokeDispatchOpJson', 'dispatch', operation, payload, options);
}

// For trusted host callers only. null asks the caller to re-read authoritative files in JS.
export function invokeNativeReadonlyQuery(operation, payload, options = {}) {
  const mode = resolveCoreBackend(options.mode);
  if (mode === 'js') {
    status = JS_STATUS;
    return null;
  }
  if (
    typeof operation !== 'string' ||
    !operation.trim() ||
    !payload ||
    typeof payload !== 'object' ||
    Array.isArray(payload)
  ) {
    fail('invalid_input');
  }
  const contract = CORE_OPERATIONS[operation];
  if (
    !Object.hasOwn(CORE_OPERATIONS, operation) ||
    contract.kind !== 'query' ||
    contract.mode !== 'sync'
  ) {
    fail('capability_unavailable');
  }
  const addon = selectAddon(mode, options.nodePath, operation, READONLY_METHOD);
  if (!addon) return null;
  const request = encodeCoreJson({
    version: CORE_CONTRACT_VERSION,
    kind: 'query',
    operation,
    payload,
  });
  status.backend = 'rust';
  return invokeQuery(addon, READONLY_METHOD, operation, request);
}

// Only a pre-dispatch decision can select the existing JS reader.
export function tryReadNativeTimeline(eventsFile, maxItems, byteOffset, options) {
  const mode = resolveCoreBackend(options.mode);
  if (mode === 'js') {
    status = JS_STATUS;
    return null;
  }
  const method = 'readJobEventTimelineJson';
  const addon = selectAddon(mode, options.nodePath, TIMELINE, method);
  if (!addon) return null;
  if (
    typeof eventsFile !== 'string' ||
    !eventsFile.trim() ||
    !Number.isSafeInteger(maxItems) ||
    maxItems < 1
  ) {
    fail('invalid_input');
  }
  const validOffset = validateByteOffset(byteOffset);
  status.backend = 'rust';
  if (validOffset === 0 && typeof addon.readJobEventTimelineDeltaJson === 'function') {
    const mirrorKey = `${cached.file}::${eventsFile}::${maxItems}`;
    return invokeTimelineDelta(addon, mirrorKey, eventsFile, maxItems);
  }
  const request = encodeCoreJson({
    version: CORE_CONTRACT_VERSION,
    kind: 'query',
    operation: TIMELINE,
    payload: { eventsFile, maxItems, byteOffset: validOffset },
  });
  return invokeQuery(addon, method, TIMELINE, request);
}
