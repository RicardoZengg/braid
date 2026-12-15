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

export function stallWarnThresholdMs() {
  const configured = Number(process.env.BRAID_STALL_WARN_MS) || DEFAULT_STALL_WARN_MS;
  return configured > 0 ? configured : 0;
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

function isSustainedStall(job, snapshot, stallMs) {
  if (snapshot?.live_state !== 'stalled') return false;
  const threshold = snapshot.active_tool
    ? Number(process.env.BRAID_TOOL_STALL_WARN_MS) || 600_000
    : stallMs;
  const progress =
    'last_progress_at' in snapshot &&
    (snapshot.last_progress_at || job.execution_started_at || job.started_at);
  const lastMs = Date.parse(progress || snapshot.last_event_at || '');
  return threshold > 0 && Number.isFinite(lastMs) && Date.now() - lastMs >= threshold;
}

/**
 * Why a wait should stop blocking on a still-running job, or `null` to keep waiting.
 * Every reason maps to the existing attention exit code (5).
 */
export function findWaitEarlyExit(job, snapshot, { stallMs = stallWarnThresholdMs() } = {}) {
  if (!job) return null;
  const decision = derivePendingDecision(job, snapshot);
  if (decision) return { reason: 'pending_decision', exitCode: 5, decision };
  if (snapshot?.stuck_notice) return { reason: 'stuck_notice', exitCode: 5, decision: null };
  if (isSustainedStall(job, snapshot, stallMs))
    return { reason: 'stalled', exitCode: 5, decision: null };
  return null;
}
