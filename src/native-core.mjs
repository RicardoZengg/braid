import { existsSync, realpathSync, statSync } from 'node:fs';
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
const INITIAL_STATUS = { backend: null, reason: null, handshake: null };
let status = INITIAL_STATUS;
let cached;
const timelineMirror = new Map();

export function resolveCoreBackend(mode = process.env.BRAID_CORE_BACKEND) {
  if (mode === 'js') {
    fail(
      'capability_unavailable',
      'not_applied',
      'Legacy JS core has been retired; unset BRAID_CORE_BACKEND ' +
        'or roll back to the previous release.'
    );
  }
  return 'rust';
}

export function getNativeCoreStatus() {
  return structuredClone(status);
}

export function resetNativeCoreForTest() {
  cached = undefined;
  status = INITIAL_STATUS;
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

function fail(category, effect = 'not_applied', message = category) {
  throw Object.assign(new Error(message), coreError(category, effect));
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

function defaultBindingPath() {
  const packaged = fileURLToPath(
    new URL(`../native/${process.platform}-${process.arch}/braid_node.node`, import.meta.url)
  );
  if (existsSync(packaged)) return packaged;
  return fileURLToPath(new URL('../rust/target/release/braid_node.node', import.meta.url));
}

function binding(nodePath = process.env.BRAID_RUST_NODE_PATH) {
  const file =
    nodePath === undefined
      ? defaultBindingPath()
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
    // Always re-probe on the next call so a repaired binding works without restarting.
    cached = undefined;
    status = { backend: null, reason, handshake };
    fail(
      'capability_unavailable',
      'not_applied',
      `Native Rust core binding unavailable (${reason}). ` +
        'Reinstall @ricardozengg/braid for your platform or roll back to the previous version.'
    );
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
  if (
    typeof operation !== 'string' ||
    !operation.trim() ||
    !payload ||
    typeof payload !== 'object' ||
    Array.isArray(payload)
  )
    fail('invalid_input');
  const addon = selectAddon(mode, options.nodePath, operation, method);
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

// For trusted host callers only. Legacy JS core is retired; fails closed without the native addon.
export function invokeNativeReadonlyQuery(operation, payload, options = {}) {
  const mode = resolveCoreBackend(options.mode);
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
  const request = encodeCoreJson({
    version: CORE_CONTRACT_VERSION,
    kind: 'query',
    operation,
    payload,
  });
  status.backend = 'rust';
  return invokeQuery(addon, READONLY_METHOD, operation, request);
}

// Always reads through the native Rust timeline reader (fails closed if unavailable).
export function tryReadNativeTimeline(eventsFile, maxItems, byteOffset, options = {}) {
  const mode = resolveCoreBackend(options.mode);
  const method = 'readJobEventTimelineJson';
  const addon = selectAddon(mode, options.nodePath, TIMELINE, method);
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
