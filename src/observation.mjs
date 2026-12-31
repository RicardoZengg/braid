import { redactSensitiveText } from './guardrails.mjs';
import { StringDecoder } from 'node:string_decoder';
import { normalizeUsageTokens } from './context-window.mjs';
import { invokeNativeReadonlyQuery, resolveCoreBackend } from './native-core.mjs';
import {
  boundPendingDecision,
  parseDecisionBlock,
  DEFAULT_TOOL_STALL_WARN_MS,
  resolveStallThresholdMs,
} from './pending-decision.mjs';
import { createStuckDetector } from './stuck-detector.mjs';

const SNAPSHOT_MAX_BYTES = 8192;
const ACTIVE_TOOL_SUMMARY_BYTES = 120;
const MAX_TOOL_INPUTS = 512;
// Larger than the biggest legal `<braid-decision>` block (300 + 6 * 160 chars) with slack.
const DECISION_PROBE_MAX_CHARS = 12_000;

/** Fine-grained headless state; `phase` stays as the coarse, backward-compatible companion. */
export const LIVE_STATES = new Set([
  'initializing',
  'thinking',
  'tool_running',
  'reconnecting',
  'stalled',
  'waiting_approval',
  'responding',
  'done',
  'error',
]);

// States that prove the stream is healthy again: they clear a pending reconnect counter.
const RESUME_STATES = new Set(['thinking', 'tool_running', 'responding', 'done']);

export const bytes = (value) => Buffer.byteLength(JSON.stringify(value), 'utf8');

// Keep the host's single identity probe. Sidecar inspection may explicitly clear optional fields.
export function queryInspectedJob(operation, job, view, facts = {}, compact = false) {
  if (resolveCoreBackend() === 'js' || !job?.id || !job.target || !view.status) return null;
  const record = { ...job, ...view };
  for (const key of Object.keys(record)) if (record[key] === undefined) delete record[key];
  return invokeNativeReadonlyQuery(operation, {
    job: record,
    facts: { worker_check: record.worker_check ?? null, ...facts },
    ...(compact && { compact: true }),
  });
}

/** Seconds since `lastEventAt`, or `null` when the timestamp is missing or unparseable. */
export function heartbeatAgeSeconds(lastEventAt, now = Date.now()) {
  const lastMs = Date.parse(lastEventAt || '');
  return Number.isFinite(lastMs) ? Math.max(0, Math.round((now - lastMs) / 1000)) : null;
}

export function progressHealth(job, snapshot, now = Date.now(), thresholdMs) {
  const tool =
    snapshot?.live_state === 'tool_running' ||
    (snapshot?.live_state === 'stalled' && snapshot.active_tool);
  const start = job.execution_started_at || job.worker_started_at || job.started_at;
  const last = snapshot?.last_progress_at || start;
  const idle = heartbeatAgeSeconds(last, now);
  const anchor = Date.parse((tool && snapshot.last_event_at) || last || '');
  const ms = Number.isFinite(anchor) ? Math.max(0, now - anchor) : null;
  const base = resolveStallThresholdMs({
    stallTimeout: job.stall_timeout,
    effort: job.effort,
    observedStepIntervalsMs: snapshot?.step_intervals_ms,
  });
  const threshold =
    thresholdMs ??
    (tool ? Number(process.env.BRAID_TOOL_STALL_WARN_MS) || DEFAULT_TOOL_STALL_WARN_MS : base);
  const stale =
    base > 0 &&
    threshold > 0 &&
    snapshot?.live_state !== 'waiting_approval' &&
    (snapshot?.live_state === 'stalled' || ms >= threshold);
  return {
    heartbeat_age_seconds: heartbeatAgeSeconds(snapshot?.last_event_at, now),
    progress_age_seconds: idle,
    ...(stale ? { stale_busy: true, stale_silence_ms: ms } : {}),
  };
}

export function redactActivity(value) {
  if (typeof value !== 'string') return value;
  return redactSensitiveText(value).replace(
    /((?:--|\b)(?:api[_-]?key|access[_-]?token|token|password|secret|authorization)["']?\s*(?:[=:]\s*|\s+)).*/giu,
    '$1[REDACTED]'
  );
}

export function redactActivities(activities) {
  if (!Array.isArray(activities)) return [];
  return activities.map((item) => ({
    ...item,
    ...(item?.input_preview ? { input_preview: redactActivity(item.input_preview) } : {}),
    ...(item?.output_preview ? { output_preview: redactActivity(item.output_preview) } : {}),
  }));
}

export function excerpt(value, limit, tail = false) {
  const text = typeof value === 'string' ? value : JSON.stringify(value ?? '');
  if (bytes(text) <= limit) return { text, truncated: false };
  const chars = Array.from(text);
  let lo = 0;
  let hi = chars.length;
  while (lo < hi) {
    const n = Math.ceil((lo + hi) / 2);
    const part = tail ? chars.slice(-n).join('') : chars.slice(0, n).join('');
    if (bytes(part) <= limit) lo = n;
    else hi = n - 1;
  }
  const slice = tail ? chars.slice(-lo) : chars.slice(0, lo);
  return { text: lo ? slice.join('') : '', truncated: true };
}

function trimValueDeep(value, limit) {
  if (typeof value === 'string') return excerpt(value, limit).text;
  if (Array.isArray(value)) return value.map((item) => trimValueDeep(item, limit));
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, trimValueDeep(item, limit)])
    );
  }
  return value;
}

function truncateTopLevelStrings(out) {
  for (const key of Object.keys(out)) {
    if (typeof out[key] === 'string') out[key] = excerpt(out[key], 256).text;
  }
  for (const key of Object.keys(out.details || {})) {
    if (typeof out.details[key] === 'string')
      out.details[key] = excerpt(out.details[key], 512).text;
  }
  out.truncated = true;
  out.details_truncated = true;
}

function fallbackMinimalSnapshot(out) {
  for (const limit of [256, 128, 64]) {
    const compact = trimValueDeep(out, limit);
    if (bytes(compact) + 1 <= SNAPSHOT_MAX_BYTES) return compact;
  }
  return {
    job_id: excerpt(out.job_id || '', 256).text,
    target: excerpt(out.target || '', 64).text,
    status: out.status,
    result_file: excerpt(out.result_file || out.details?.result || '', 512).text,
    truncated: true,
    details_truncated: true,
  };
}

export function boundSnapshot(snapshot) {
  const out = structuredClone(snapshot);
  while (bytes(out) + 1 > SNAPSHOT_MAX_BYTES && out.recent_activities?.length) {
    out.recent_activities.shift();
    out.truncated = true;
  }
  if (bytes(out) + 1 > SNAPSHOT_MAX_BYTES) {
    out.latest_text = null;
    out.truncated = true;
  }
  // `active_tool` is the last optional weight: shrink it before the whole snapshot degrades.
  if (bytes(out) + 1 > SNAPSHOT_MAX_BYTES && out.active_tool) {
    out.active_tool = {
      name: excerpt(out.active_tool.name || '', 80).text,
      summary: excerpt(out.active_tool.summary || '', 64).text,
    };
    out.truncated = true;
  }
  if (bytes(out) + 1 > SNAPSHOT_MAX_BYTES) {
    out.active_tool = null;
    out.truncated = true;
  }
  // A decision outlives progress detail, so it is clipped before it is ever dropped.
  if (bytes(out) + 1 > SNAPSHOT_MAX_BYTES && out.pending_decision) {
    out.pending_decision = boundPendingDecision(out.pending_decision, {
      summaryBytes: 300,
      optionBytes: 160,
    });
    out.truncated = true;
  }
  if (bytes(out) + 1 > SNAPSHOT_MAX_BYTES && out.pending_decision) {
    delete out.pending_decision;
    out.decision_truncated = true;
    out.truncated = true;
  }
  // A stall signal survives the ladder; its free-text evidence is the last thing to go.
  if (bytes(out) + 1 > SNAPSHOT_MAX_BYTES && out.stall_signal?.evidence) {
    delete out.stall_signal.evidence;
    out.truncated = true;
  }
  if (bytes(out) + 1 > SNAPSHOT_MAX_BYTES) {
    truncateTopLevelStrings(out);
  }
  if (bytes(out) + 1 > SNAPSHOT_MAX_BYTES) {
    out.truncated = true;
    out.details_truncated = true;
    return fallbackMinimalSnapshot(out);
  }
  return out;
}

const VERIFICATION_CMD_RE =
  /\b(tests?|lint|build|type-?check|check|verify|validate|pytest|jest|vitest|tsc|eslint|ruff)\b/i;

function inferPhaseFromTool(toolName, inputPreview) {
  const t = String(toolName || '').toLowerCase();
  if (
    /file_change|write_file|edit_file|patch|multiedit|notebookedit|editnotebook/.test(t) ||
    /search_replace|hashline_edit|strreplace|^(write|edit|delete)$/.test(t)
  ) {
    return 'editing';
  }
  if (
    /command|run_terminal_cmd|bash|shell/.test(t) &&
    VERIFICATION_CMD_RE.test(String(inputPreview || ''))
  ) {
    return 'verifying';
  }
  return 'investigating';
}

function isStaleActivityStep(activities, stepIndex) {
  return (
    stepIndex !== null &&
    activities.length === 5 &&
    Number.isInteger(activities[0].step_index) &&
    stepIndex < activities[0].step_index
  );
}

function populateActivityItem(item, { tool, status, input, output, now }) {
  const toolEx = excerpt(tool || item.tool || 'unknown', 100);
  item.tool = toolEx.text;
  item.tool_truncated = toolEx.truncated || !!item.tool_truncated;
  item.updated_at = now;
  item.status = status || item.status || 'running';
  if (input !== undefined) {
    const inp = excerpt(
      redactActivity(typeof input === 'string' ? input : JSON.stringify(input)),
      240
    );
    item.input_preview = inp.text;
    item.input_truncated = inp.truncated;
  }
  if (output !== undefined) {
    const out = excerpt(
      redactActivity(typeof output === 'string' ? output : JSON.stringify(output)),
      240
    );
    item.output_preview = out.text;
    item.output_truncated = out.truncated;
  }
  item.truncated = !!(item.input_truncated || item.output_truncated || item.tool_truncated);
  const publicItem = { ...item };
  delete publicItem.key;
  if (bytes(publicItem) > 1024) {
    item.input_preview = '';
    item.output_preview = '';
    item.truncated = true;
  }
}

function buildUpdatedLatestText(current, { key, stepIndex, text, delta, status, now }) {
  const prev = current?.key === key ? current : null;
  if (typeof text === 'string' && text.length > 0) {
    const combined = delta ? (prev?.text || '') + text : text;
    const bounded = excerpt(combined, 1700, true);
    return {
      key,
      ...(stepIndex !== null ? { step_index: stepIndex } : {}),
      text: bounded.text,
      truncated: !!(prev?.truncated || bounded.truncated),
      updated_at: now,
      incomplete: status !== 'done',
      status,
    };
  }
  if (prev) {
    prev.incomplete = status !== 'done';
    prev.status = status;
    prev.updated_at = now;
  }
  return current;
}

function buildActiveTool(item) {
  return {
    name: excerpt(item.tool || 'tool', 80).text,
    summary: excerpt(item.input_preview || '', ACTIVE_TOOL_SUMMARY_BYTES).text,
  };
}

function resumeNormalState(data, nextState) {
  data.live_state = nextState;
  if (RESUME_STATES.has(nextState)) data.reconnect_attempt = 0;
}

function syncToolState(data, toolState, item) {
  if (item.status === 'running') {
    toolState.activeKey = item.key;
    data.active_tool = buildActiveTool(item);
    resumeNormalState(data, 'tool_running');
    return;
  }
  // Key identity, not the (possibly clipped) display name, decides who owns `active_tool`.
  if (toolState.activeKey !== null && toolState.activeKey === item.key) {
    toolState.activeKey = null;
    data.active_tool = null;
    resumeNormalState(data, 'thinking');
    return;
  }
  // Any tool finishing proves the stream is alive again, even a non-active one.
  if (data.live_state === 'reconnecting') resumeNormalState(data, 'thinking');
}

function warnOnce(data, message) {
  if (!message || data.warnings.includes(message) || data.warnings.length >= 5) return;
  data.warnings.push(message);
}

/** Loop detection is advisory only: one warning per new pattern, never a status change. */
function feedStuckDetector(data, stuckDetector, { key, tool, status, input, output }) {
  if (status !== 'done' && status !== 'error') return;
  const notice = stuckDetector.recordToolCompletion({
    key,
    tool,
    status,
    inputPreview: input,
    outputPreview: output,
  });
  const fresh = Boolean(notice) && notice.pattern !== data.stuck_notice?.pattern;
  data.stuck_notice = notice;
  if (!fresh) return;
  warnOnce(
    data,
    `Possible loop detected (${notice.pattern}, ${notice.count}x on ${notice.tool}); ` +
      'inspect timeline or cancel if stuck.'
  );
}

/** `{ ...params, input }` with the call's remembered input, so a result-only completion is fair. */
function withRememberedInput(toolInputs, params) {
  if (params.key !== undefined && params.input !== undefined) {
    toolInputs.set(params.key, params.input);
    if (toolInputs.size > MAX_TOOL_INPUTS) toolInputs.delete(toolInputs.keys().next().value);
  }
  // A running call keeps its input for the completion that follows; a completed one drops it.
  if (params.status !== 'done' && params.status !== 'error') return params;
  const input = params.input !== undefined ? params.input : toolInputs.get(params.key);
  toolInputs.delete(params.key);
  return { ...params, input };
}

function recordTouchedFileIn(data, filePath) {
  if (!filePath || typeof filePath !== 'string') return;
  const bounded = excerpt(filePath, 200).text;
  if (!data.touched_files.includes(bounded) && data.touched_files.length < 25) {
    data.touched_files.push(bounded);
  }
}

function applyActivity(data, seenToolKeys, toolState, params, now) {
  const { key, stepIndex = null, tool, status, input, output, touchedFiles = [] } = params;
  for (const filePath of touchedFiles) recordTouchedFileIn(data, filePath);
  const firstSeen = !seenToolKeys.has(key);
  if (firstSeen) {
    seenToolKeys.add(key);
    data.total_tool_calls += 1;
  }
  let item = data.recent_activities.find((a) => a.key === key);
  if (!item) {
    if (isStaleActivityStep(data.recent_activities, stepIndex)) return;
    item = { key, ...(stepIndex !== null ? { step_index: stepIndex } : {}), started_at: now };
    data.recent_activities.push(item);
    if (data.recent_activities.length > 5) data.recent_activities.shift();
  }
  populateActivityItem(item, { tool, status, input, output, now });
  // 首条记录也可能是结果。只统计本轮首次出现且已被接纳的运行中活动。
  if (firstSeen && item.status === 'running') toolState.startRevision++;
  data.phase = inferPhaseFromTool(item.tool, item.input_preview);
  syncToolState(data, toolState, item);
  data.turn_seq += 1;
  if (item.status === 'error') warnOnce(data, 'Tool reported an explicit error; see raw output.');
}

function applyText(data, toolState, params, now) {
  const { key, stepIndex = null, text, delta = false, status = 'running' } = params;
  const prevStep = data.latest_text?.step_index;
  if (stepIndex !== null && prevStep !== undefined && stepIndex < prevStep) return;
  data.latest_text = buildUpdatedLatestText(data.latest_text, {
    key,
    stepIndex,
    text,
    delta,
    status,
    now,
  });
  data.active_tool = null;
  toolState.activeKey = null;
  resumeNormalState(data, status === 'done' ? 'done' : 'responding');
  data.turn_seq += 1;
}

/** Shared bounded activity/text tracker used by target drivers (`agy`, `codex`, etc.). */
export function createActivityTracker() {
  const data = {
    phase: 'starting',
    live_state: 'initializing',
    turn_seq: 0,
    active_tool: null,
    reconnect_attempt: 0,
    total_tool_calls: 0,
    usage: null,
    last_event_at: null,
    last_progress_at: null,
    stuck_notice: null,
    pending_decision: null,
    recent_activities: [],
    touched_files: [],
    latest_text: null,
    warnings: [],
  };
  const seenToolKeys = new Set();
  // Per-tool bookkeeping: who owns `active_tool`, plus each call's raw input for its completion.
  // The input map is bounded and an entry is dropped once its call completes, so a reused key
  // can never read stale arguments.
  const toolState = { activeKey: null, inputs: new Map(), startRevision: 0 };
  const stuckDetector = createStuckDetector();
  // `latest_text` is tail-bounded, so the decision block is parsed from its own accumulator;
  // a delta stream may split the tag across chunks.
  let decisionProbe = '';

  const noteDecision = (text, delta) => {
    if (data.pending_decision || typeof text !== 'string') return;
    decisionProbe = delta ? decisionProbe + text : text;
    if (decisionProbe.length > DECISION_PROBE_MAX_CHARS) {
      decisionProbe = decisionProbe.slice(-DECISION_PROBE_MAX_CHARS);
    }
    const found = parseDecisionBlock(decisionProbe);
    if (found) data.pending_decision = found;
  };

  const touch = () => {
    data.last_event_at = new Date().toISOString();
    return data.last_event_at;
  };

  // Effective progress, not transport liveness: a reconnect storm must never look like work.
  const touchProgress = () => {
    data.last_progress_at = touch();
    return data.last_progress_at;
  };

  const clearStuck = () => {
    data.stuck_notice = null;
    stuckDetector.clear();
  };

  const warn = (message) => warnOnce(data, message);

  const setLiveState = (nextState, extra = {}) => {
    if (!LIVE_STATES.has(nextState)) return;
    resumeNormalState(data, nextState);
    data.turn_seq += 1;
    // A `stalled` snapshot must keep `last_event_at` truthful or Heartbeat Age would lie.
    if (nextState !== 'stalled') touch();
    if (extra.active_tool !== undefined) data.active_tool = extra.active_tool;
    if (extra.warning) warn(extra.warning);
  };

  const setReconnecting = (attempt, detail) => {
    const next =
      Number.isFinite(attempt) && attempt > 0 ? Math.floor(attempt) : data.reconnect_attempt + 1;
    data.live_state = 'reconnecting';
    data.reconnect_attempt = next;
    data.turn_seq += 1;
    // A reconnect proves the transport, never effective progress: `last_progress_at` stays put.
    touch();
    if (detail) warn(excerpt(String(detail), 200).text);
  };

  const setUsage = (rawUsage) => {
    const normalized = normalizeUsageTokens(rawUsage);
    if (normalized) data.usage = normalized;
    return data.usage;
  };

  const setStalled = () => setLiveState('stalled');

  const clearStalled = () => {
    if (data.live_state !== 'stalled') return;
    setLiveState(data.active_tool ? 'tool_running' : 'thinking');
  };

  const recordTouchedFile = (filePath) => {
    touchProgress();
    recordTouchedFileIn(data, filePath);
    clearStuck();
  };

  const upsertActivity = (params) => {
    applyActivity(data, seenToolKeys, toolState, params, touchProgress());
    feedStuckDetector(data, stuckDetector, withRememberedInput(toolState.inputs, params));
  };

  const updateText = (params) => {
    const now = touchProgress();
    data.phase = 'responding';
    noteDecision(params.text, params.delta);
    applyText(data, toolState, params, now);
    clearStuck();
  };

  const setPhase = (phase) => {
    if (typeof phase !== 'string' || !phase) return;
    const changed = data.phase !== phase;
    data.phase = phase;
    touch();
    if (phase === 'thinking') {
      data.active_tool = null;
      toolState.activeKey = null;
      resumeNormalState(data, 'thinking');
    }
    if (changed || phase === 'thinking') data.turn_seq += 1;
  };

  const snapshot = () => {
    const out = structuredClone(data);
    out.recent_activities.forEach((item) => delete item.key);
    if (out.latest_text) delete out.latest_text.key;
    return out;
  };

  return {
    touch,
    warn,
    setPhase,
    recordTouchedFile,
    upsertActivity,
    updateText,
    snapshot,
    toolStartRevision: () => toolState.startRevision,
    setLiveState,
    setReconnecting,
    setUsage,
    setStalled,
    clearStalled,
  };
}

/** Stream NDJSON line parser with bounded record memory. */
export function createParser(onEvent, onWarning, maxRecord = 8 * 1024 * 1024) {
  const decoder = new StringDecoder('utf8');
  let pending = '';
  let pendingBytes = 0;
  let dropping = false;
  const consume = (text) => {
    for (const fragment of text.split(/(?<=\n)/)) {
      const end = fragment.endsWith('\n');
      if (!dropping) {
        const fragmentBytes = Buffer.byteLength(fragment);
        if (pendingBytes + fragmentBytes > maxRecord) {
          pending = '';
          pendingBytes = 0;
          dropping = true;
          onWarning('Oversized record omitted from projection; see raw output.');
        } else {
          pending += fragment;
          pendingBytes += fragmentBytes;
        }
      }
      if (end) {
        if (!dropping && pending.trim()) {
          let event;
          try {
            event = JSON.parse(pending);
          } catch {
            onWarning('Malformed record retained in raw output.');
          }
          if (event && typeof event === 'object') onEvent(event);
        }
        pending = '';
        pendingBytes = 0;
        dropping = false;
      }
    }
  };
  return {
    write: (chunk) => consume(decoder.write(chunk)),
    end: () => consume(decoder.end() + '\n'),
  };
}
