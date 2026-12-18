/**
 * Parent-as-decision-maker: the bounded `pending_decision` a child raises when it cannot
 * continue without its orchestrator (or the human behind it) choosing.
 *
 * Deliberately dependency-free: `observation.mjs` imports `parseDecisionBlock` and
 * `boundPendingDecision`, so importing anything from there would close an import cycle.
 */

const DECISION_OPEN = '<braid-decision>';
const DECISION_TAG_RE = /<braid-decision>([\s\S]*?)<\/braid-decision>/u;
// The envelope teaches the shape with `"kind":"plan|option"`, so echoing a prompt or delivering
// the envelope back must never register as a decision: only the protocol kinds count.
const DECISION_KINDS = new Set(['plan', 'option']);

export const DECISION_LIMITS = { summary: 300, option: 160, options: 6 };

/** Kept in sync with the stall threshold `src/stream-worker.mjs` uses to set `live_state`. */
export const DEFAULT_STALL_WARN_MS = 180_000;

export const DEFAULT_TOOL_STALL_WARN_MS = 600_000;
export const MAX_ADAPTIVE_STALL_MS = 30 * 60 * 1000;

export function stallWarnThresholdMs() {
  const configured = Number(process.env.BRAID_STALL_WARN_MS) || DEFAULT_STALL_WARN_MS;
  return configured > 0 ? configured : 0;
}

const LOCAL_DURATION_UNITS_MS = { ms: 1, s: 1000, m: 60_000, h: 3_600_000 };

// Local copy keeps this module free of internal imports (see the file header): the caller only
// ever passes `'none'`, a number of ms, or a short `<n><ms|s|m|h>` duration like `'10m'`.
function parseDurationMs(raw) {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  if (typeof raw !== 'string' || !raw.trim()) return NaN;
  const m = /^(\d+(?:\.\d+)?)\s*(ms|s|m|h)?$/iu.exec(raw.trim());
  if (!m) return NaN;
  return Math.round(Number(m[1]) * (LOCAL_DURATION_UNITS_MS[(m[2] || 's').toLowerCase()] || 1000));
}

// Nearest-rank 75th percentile of an already-positive, finite sample.
function percentile75(values) {
  const sorted = values.slice().sort((a, b) => a - b);
  const rank = Math.min(sorted.length - 1, Math.ceil(0.75 * sorted.length) - 1);
  return sorted[Math.max(0, rank)];
}

/**
 * The effective thinking-silence window. Precedence: env override (exact, never scaled) >
 * `stallTimeout` (`'none'` disables) > builtin 180s. A higher effort tier and a slow observed
 * step pace each relax it, but the adaptive relaxation is capped at `MAX_ADAPTIVE_STALL_MS`.
 */
export function resolveStallThresholdMs({
  stallTimeout = null,
  effort = null,
  observedStepIntervalsMs = [],
  env = process.env,
} = {}) {
  const rawEnv = env?.BRAID_STALL_WARN_MS;
  if (rawEnv !== undefined && rawEnv !== '') {
    if (String(rawEnv).trim().toLowerCase() === 'none') return 0;
    const n = Number(rawEnv);
    return Number.isFinite(n) && n > 0 ? n : 0;
  }
  let base;
  if (typeof stallTimeout === 'number' && Number.isFinite(stallTimeout)) {
    base = stallTimeout;
  } else if (typeof stallTimeout === 'string' && stallTimeout.trim()) {
    base = stallTimeout.trim().toLowerCase() === 'none' ? 0 : parseDurationMs(stallTimeout);
  } else {
    base = DEFAULT_STALL_WARN_MS;
  }
  if (!Number.isFinite(base) || base < 0) base = DEFAULT_STALL_WARN_MS;
  if (base === 0) return 0;
  const multiplier = effort === 'high' ? 1.5 : effort === 'xhigh' || effort === 'max' ? 2.0 : 1.0;
  const adjusted = Math.round(base * multiplier);
  if (Array.isArray(observedStepIntervalsMs)) {
    const positives = observedStepIntervalsMs.filter((x) => Number.isFinite(x) && x > 0);
    if (positives.length >= 2) {
      const relaxed = Math.round(percentile75(positives) * 2.5);
      return Math.max(adjusted, Math.min(Math.max(adjusted, MAX_ADAPTIVE_STALL_MS), relaxed));
    }
  }
  return adjusted;
}

function stallSilenceMs(job, snapshot, now) {
  const progress =
    snapshot && 'last_progress_at' in snapshot
      ? snapshot.last_progress_at || job?.execution_started_at || job?.started_at
      : null;
  const lastMs = Date.parse(progress || snapshot?.last_event_at || '');
  return Number.isFinite(lastMs) ? Math.max(0, now - lastMs) : 0;
}

function makeStallSignal({ kind, severity, silenceMs, thresholdMs, evidence, osProbe }) {
  return {
    kind,
    severity,
    silence_seconds: Math.round(silenceMs / 1000),
    threshold_seconds: Math.round((thresholdMs || 0) / 1000),
    evidence,
    ...(osProbe ? { os_probe: osProbe } : {}),
  };
}

/**
 * Five-layer stall/slow classification. Returns `null` on normal progress, else a compact
 * bounded signal. A remote LLM `thinking` legitimately burns 0 local CPU, so `cpu_delta_ms === 0`
 * must never be treated as hung: only silence/process-death/reconnect loops escalate.
 */
export function classifyStallSignal({
  job,
  snapshot,
  effectiveStallMs,
  toolStallMs = DEFAULT_TOOL_STALL_WARN_MS,
  osProbe = null,
  now = Date.now(),
}) {
  if (!snapshot) return null;
  const silenceMs = stallSilenceMs(job, snapshot, now);
  const stall =
    Number.isFinite(effectiveStallMs) && effectiveStallMs >= 0
      ? effectiveStallMs
      : DEFAULT_STALL_WARN_MS;
  const toolStall =
    Number.isFinite(toolStallMs) && toolStallMs > 0 ? toolStallMs : DEFAULT_TOOL_STALL_WARN_MS;
  const activeTool = Boolean(snapshot.active_tool || snapshot.live_state === 'tool_running');
  const dead = osProbe?.alive === false;

  // 1. A reported loop is a hard signal.
  if (snapshot.stuck_notice) {
    return makeStallSignal({
      kind: 'looping',
      severity: 'hard',
      silenceMs,
      thresholdMs: stall || toolStall,
      evidence: `stuck_notice:${snapshot.stuck_notice.pattern || 'loop'}`,
      osProbe,
    });
  }
  // 2. Reconnect storm that never resumes.
  if (
    snapshot.live_state === 'reconnecting' &&
    ((snapshot.reconnect_attempt || 0) >= 3 || (stall > 0 && silenceMs >= stall))
  ) {
    return makeStallSignal({
      kind: 'reconnect_loop',
      severity: 'hard',
      silenceMs,
      thresholdMs: stall,
      evidence: `reconnect_attempt:${snapshot.reconnect_attempt || 0}`,
      osProbe,
    });
  }
  // 3. An active tool that has gone quiet (never the 180s thinking window).
  if (activeTool) {
    if (dead) {
      return makeStallSignal({
        kind: 'silent_suspect',
        severity: 'hard',
        silenceMs,
        thresholdMs: toolStall,
        evidence: 'active tool, process not alive',
        osProbe,
      });
    }
    if (silenceMs >= toolStall * 2) {
      return makeStallSignal({
        kind: 'waiting_tool',
        severity: 'hard',
        silenceMs,
        thresholdMs: toolStall,
        evidence: 'tool silent > 2x window',
        osProbe,
      });
    }
    if (silenceMs >= toolStall) {
      return makeStallSignal({
        kind: 'waiting_tool',
        severity: 'warning',
        silenceMs,
        thresholdMs: toolStall,
        evidence: 'tool silent past window',
        osProbe,
      });
    }
    if (stall > 0 && silenceMs >= stall) {
      return makeStallSignal({
        kind: 'waiting_tool',
        severity: 'advisory',
        silenceMs,
        thresholdMs: stall,
        evidence: 'tool silent past thinking window',
        osProbe,
      });
    }
    return null;
  }
  // 4. No active tool, but the process looks gone or the silence is extreme.
  if (dead) {
    return makeStallSignal({
      kind: 'silent_suspect',
      severity: 'hard',
      silenceMs,
      thresholdMs: stall,
      evidence: 'process not alive',
      osProbe,
    });
  }
  if (stall > 0 && silenceMs >= Math.max(stall * 3, 900_000)) {
    return makeStallSignal({
      kind: 'silent_suspect',
      severity: 'hard',
      silenceMs,
      thresholdMs: stall,
      evidence: 'no active tool, no progress',
      osProbe,
    });
  }
  // 5. Slow thinking: quiet remote reasoning, process still alive -> calm advisory, never hung.
  if (
    ['thinking', 'responding', 'stalled'].includes(snapshot.live_state) &&
    (!osProbe || osProbe.alive !== false)
  ) {
    if (stall > 0 && silenceMs >= stall * 2) {
      return makeStallSignal({
        kind: 'slow_thinking',
        severity: 'warning',
        silenceMs,
        thresholdMs: stall,
        evidence: 'thinking quiet > 2x window',
        osProbe,
      });
    }
    if (stall > 0 && silenceMs >= stall) {
      return makeStallSignal({
        kind: 'slow_thinking',
        severity: 'advisory',
        silenceMs,
        thresholdMs: stall,
        evidence: 'thinking quiet past window',
        osProbe,
      });
    }
  }
  return null;
}

function clipChars(value, limit) {
  const chars = Array.from(String(value ?? ''));
  return chars.length > limit ? chars.slice(0, limit).join('') : chars.join('');
}

function clipBytes(value, limit) {
  let out = '';
  for (const char of String(value ?? '')) {
    if (Buffer.byteLength(out + char, 'utf8') > limit) break;
    out += char;
  }
  return out;
}

function optionText(item) {
  if (typeof item === 'string') return item;
  return String(item?.text ?? item?.label ?? '');
}

/**
 * Clip a decision to the protocol caps. `summaryBytes`/`optionBytes` are only used by the
 * `observe <= 8 KiB` overflow ladder: character caps alone cannot bound CJK payloads.
 */
export function boundPendingDecision(
  value,
  { resume = null, summaryBytes = 0, optionBytes = 0 } = {}
) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  let clipped = false;
  const clip = (text, charLimit, byteLimit = 0) => {
    const raw = String(text ?? '');
    let out = clipChars(raw, charLimit);
    if (byteLimit > 0) out = clipBytes(out, byteLimit);
    if (out !== raw) clipped = true;
    return out;
  };

  const summary = clip(value.summary, DECISION_LIMITS.summary, summaryBytes).trim();
  if (!summary) return null;
  const kind = clip(value.kind || 'option', 24).trim() || 'option';
  const rawOptions = Array.isArray(value.options) ? value.options : [];
  const options = rawOptions
    .slice(0, DECISION_LIMITS.options)
    .map((item) => clip(optionText(item).trim(), DECISION_LIMITS.option, optionBytes))
    .filter(Boolean);
  if (rawOptions.length > DECISION_LIMITS.options) clipped = true;
  const resumeText = typeof value.resume === 'string' && value.resume ? value.resume : resume;
  return {
    kind,
    summary,
    options,
    ...(resumeText ? { resume: clipChars(resumeText, 160) } : {}),
    ...(clipped ? { truncated: true } : {}),
  };
}

/**
 * Parse the first `<braid-decision>` block in `text`. Never throws: malformed payloads degrade
 * to a summary-only notice, and a block without a closing tag is still being streamed.
 * `strict` drops the notice and only reports well-formed JSON (used on stored deliverables).
 */
export function parseDecisionBlock(text, { strict = false } = {}) {
  if (typeof text !== 'string' || !text.includes(DECISION_OPEN)) return null;
  const match = DECISION_TAG_RE.exec(text);
  if (!match) return null;
  const inner = match[1].trim();
  let parsed;
  try {
    parsed = JSON.parse(inner);
  } catch {
    parsed = null;
  }
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    return DECISION_KINDS.has(parsed.kind ?? 'option') ? boundPendingDecision(parsed) : null;
  }
  return strict ? null : boundPendingDecision({ kind: 'option', summary: inner });
}

function resumeCommandFor(job, { approve = false } = {}) {
  if (!job?.id) return null;
  if (!approve) return `braid continue --id ${job.id}`;
  const stage = job.workflow?.waiting_stage;
  return `braid flow approve ${job.id}${stage ? ` ${stage}` : ''}`;
}

/** Everything the parent needs to decide, in one bounded object. */
export function derivePendingDecision(job, snapshot) {
  if (!job) return null;
  if (job.workflow?.phase === 'waiting_approval') {
    const stage = job.workflow.waiting_stage || null;
    return boundPendingDecision(
      {
        kind: 'approval',
        summary:
          `Workflow paused before stage "${stage || 'unknown'}" and awaits an approval decision.` +
          (job.workflow.error ? ` ${job.workflow.error}` : ''),
        options: stage ? [`approve: resume at "${stage}"`, 'reject: stop this flow'] : [],
      },
      { resume: resumeCommandFor(job, { approve: true }) }
    );
  }
  const resume = resumeCommandFor(job);
  const stored = boundPendingDecision(snapshot?.pending_decision, { resume });
  if (stored) return stored;
  if (snapshot?.live_state === 'waiting_approval') {
    return boundPendingDecision({
      kind: 'confirm',
      summary: snapshot.latest_text?.text || 'The delegated agent is waiting for a confirmation.',
      resume,
    });
  }
  return boundPendingDecision(parseDecisionBlock(snapshot?.latest_text?.text), { resume });
}

/**
 * Why a wait should stop blocking on a still-running job, or `null` to keep waiting.
 * Every reason maps to the existing attention exit code (5). With `ownsWorker` (Windows
 * `send/continue/restart --wait`, where an early exit closes the Job Object and kills the live
 * worker) a merely advisory `slow_thinking` / `waiting_tool` never tears the worker down.
 */
export function findWaitEarlyExit(job, snapshot, opts = {}) {
  if (!job) return null;
  const decision = derivePendingDecision(job, snapshot);
  if (decision) return { reason: 'pending_decision', exitCode: 5, decision };
  if (snapshot?.stuck_notice) return { reason: 'stuck_notice', exitCode: 5, decision: null };
  const effectiveStallMs =
    opts.stallMs !== undefined
      ? opts.stallMs
      : resolveStallThresholdMs({
          stallTimeout: job.stall_timeout ?? null,
          effort: job.effort ?? null,
          observedStepIntervalsMs: snapshot?.step_intervals_ms,
        });
  const toolStallMs =
    opts.toolStallMs ??
    (Number(process.env.BRAID_TOOL_STALL_WARN_MS) || DEFAULT_TOOL_STALL_WARN_MS);
  const signal =
    snapshot?.stall_signal ||
    classifyStallSignal({ job, snapshot, effectiveStallMs, toolStallMs, now: opts.now });
  if (signal?.kind === 'reconnect_loop') {
    return { reason: 'reconnect_loop', exitCode: 5, decision: null, stall_signal: signal };
  }
  if (signal?.kind === 'silent_suspect') {
    return { reason: 'silent_suspect', exitCode: 5, decision: null, stall_signal: signal };
  }
  if (
    (signal?.kind === 'slow_thinking' || signal?.kind === 'waiting_tool') &&
    snapshot?.live_state === 'stalled'
  ) {
    // A waiting tool below its own long window is advisory: the old `isSustainedStall` kept
    // waiting there, so we do too.
    if (signal.kind === 'waiting_tool' && signal.severity === 'advisory') return null;
    if (opts.ownsWorker === true && signal.severity !== 'hard') return null;
    return { reason: 'stalled', exitCode: 5, decision: null, stall_signal: signal };
  }
  return null;
}
