/* Shared inspector helpers: brand icons, toasts, chimes, formatting, job stamps,
   the lifecycle stepper and the usage summary that several inspector panels read. */
function brandIcon(targetId, size) {
  const wrap = el('span', 'braid-brand-icon-wrap');
  wrap.style.display = 'inline-flex';
  wrap.style.alignItems = 'center';
  wrap.style.justifyContent = 'center';
  if (size) {
    wrap.style.width = `${size}px`;
    wrap.style.height = `${size}px`;
  }
  wrap.appendChild(svgNode(TARGET_PIXEL_SVGS[targetId] || TARGET_PIXEL_SVGS[DEFAULT_TARGET_ID]));
  return wrap;
}

function statusIcon(status) {
  return createPixelStatusIcon(status);
}

function buildContinueCmd(job) {
  if (!job || !job.id) return '';
  if (!job.conversation_id) return `braid restart ${job.id}`;
  return `braid continue --id ${job.id} --prompt "..."`;
}

function formatByteSize(bytes) {
  const n = Math.max(0, Number(bytes) || 0);
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

function formatNumberCompact(num) {
  const n = Number(num);
  if (!Number.isFinite(n)) return '—';
  try {
    return n.toLocaleString();
  } catch {
    return String(n);
  }
}

function playBraidChime(mode) {
  if (!mode || mode === 'off') return;
  try {
    const AudioCtor =
      typeof window !== 'undefined' && (window.AudioContext || window.webkitAudioContext);
    if (!AudioCtor) return;
    const ctx = new AudioCtor();
    const now = ctx.currentTime || 0;
    const freqs = mode === 'crisp' ? [587.33, 880] : [523.25, 659.25];
    const type = mode === 'crisp' ? 'triangle' : 'sine';
    const gainPeak = mode === 'crisp' ? 0.1 : 0.07;
    freqs.forEach((hz, idx) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = type;
      osc.frequency.setValueAtTime(hz, now + idx * 0.09);
      gain.gain.setValueAtTime(0.0001, now + idx * 0.09);
      gain.gain.exponentialRampToValueAtTime(gainPeak, now + idx * 0.09 + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + idx * 0.09 + 0.22);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now + idx * 0.09);
      osc.stop(now + idx * 0.09 + 0.24);
    });
    setTimeout(() => {
      try {
        void ctx.close();
      } catch {}
    }, 600);
  } catch {}
}

// Monotonic so a click always reads as a fresh focus request, even for the same job.
let focusJobSeq = 0;

function notifyBraidJobFinished(job, uiPrefs, tr) {
  if (!job || !uiPrefs) return;
  const sound = uiPrefs.soundOnFinish || 'off';
  if (sound && sound !== 'off') playBraidChime(sound);
  if (uiPrefs.notifyOnFinish && typeof Notification !== 'undefined') {
    try {
      if (Notification.permission === 'granted') {
        const isDone = job.status === 'done';
        const isNeedsYou =
          Boolean(job.recovery?.reasons.length) ||
          job.status === 'error' ||
          job.status === 'crashed' ||
          job.status === 'attention' ||
          job.workflow_phase === 'waiting_approval';
        const title = isDone
          ? tr.notifyDoneTitle(job.target || 'agent')
          : tr.notifyErrTitle(job.target || 'agent');
        const wsPath = job.workspace_root || job._workspace_root || job.workspace || '';
        const wsLabel = job.ws_label || (wsPath ? formatWorkspaceLabel(wsPath) : '');
        const preview = (job.prompt_preview || job.id || '').slice(0, 120);
        // A cross-workspace notification must say which project finished.
        const body = wsLabel ? `${wsLabel} · ${preview}` : preview;
        const trajectoryId = job._trajectory_id || job.trajectory_id || null;
        const tag = JSON.stringify([trajectoryId, job.id, job.execution_id]);
        const notif = new Notification(title, { body, tag });
        notif.onclick = () => {
          try {
            if (typeof window !== 'undefined' && typeof window.focus === 'function') window.focus();
          } catch {}
          try {
            patchSharedUi({
              focusJob: {
                jobId: job.id,
                executionId: job.execution_id,
                executionSeq: job.execution_seq,
                parentHost: job.root_caller?.host || job.caller_host,
                parentSession: job.root_caller?.session_id || job.caller_session_id,
                reason: job.recovery?.reasons[0],
                trajectoryId,
                workspace: job.workspace_root || job._workspace_root || job.workspace || null,
                nav: isNeedsYou ? 'needs_you' : null,
                seq: ++focusJobSeq,
              },
            });
          } catch {}
          try {
            if (typeof notif.close === 'function') notif.close();
          } catch {}
        };
      }
    } catch {}
  }
}

function showBraidToast(message, tone) {
  if (typeof document === 'undefined' || !document.body || !message) return;
  let stack =
    typeof document.getElementById === 'function'
      ? document.getElementById('braid-toast-stack')
      : null;
  if (!stack && typeof document.body.appendChild === 'function') {
    stack = el('div', 'braid-toast-stack');
    stack.id = 'braid-toast-stack';
    stack.setAttribute('role', 'status');
    stack.setAttribute('aria-live', 'polite');
    document.body.appendChild(stack);
  }
  if (!stack) return;
  const item = el('div', `braid-toast braid-toast-${tone || 'info'}`, String(message));
  item.setAttribute('role', tone === 'error' ? 'alert' : 'status');
  stack.appendChild(item);
  while (stack.children && stack.children.length > 3 && stack.firstChild) {
    stack.removeChild(stack.firstChild);
  }
  setTimeout(() => {
    if (item.parentNode) item.parentNode.removeChild(item);
  }, 2600);
}

function parseUnifiedDiffSections(diffText) {
  const sections = [];
  let cur = null;
  let inHunk = false;
  for (const line of String(diffText || '').split(/\r?\n/u)) {
    const hdr = /^diff --git a\/(.+?) b\/(.+)$/u.exec(line);
    if (hdr) {
      cur = {
        path: hdr[2],
        added: 0,
        removed: 0,
        isNew: false,
        isDeleted: false,
        lines: [],
      };
      sections.push(cur);
      inHunk = false;
      continue;
    }
    if (!cur) continue;
    // Only the file header precedes a hunk: inside one, "-- x" / "++ x" are real content lines.
    if (line.startsWith('@@ ')) inHunk = true;
    if (!inHunk) {
      if (line.startsWith('new file') || line.startsWith('--- /dev/null')) cur.isNew = true;
      if (line.startsWith('deleted file') || line.startsWith('+++ /dev/null')) cur.isDeleted = true;
    }
    if (
      !inHunk &&
      (line.startsWith('index ') ||
        line.startsWith('--- ') ||
        line.startsWith('+++ ') ||
        line.startsWith('new file') ||
        line.startsWith('deleted file'))
    ) {
      continue;
    }
    if (line.startsWith('+')) cur.added += 1;
    else if (line.startsWith('-')) cur.removed += 1;
    cur.lines.push(line);
  }
  return sections;
}

function summarizeDiffSections(sections) {
  const list = Array.isArray(sections) ? sections : [];
  let added = 0;
  let modified = 0;
  let deleted = 0;
  for (const sec of list) {
    if (sec && sec.isNew) added += 1;
    else if (sec && sec.isDeleted) deleted += 1;
    else modified += 1;
  }
  return { added, modified, deleted, files: list.length };
}

function deliveryStamp(source) {
  return JSON.stringify([source.report_reinject, source.callback_receipts]);
}

function jobContentStamp(job) {
  if (!job) return '';
  const wfPhase = (job.workflow && job.workflow.phase) || job.workflow_phase || '';
  const wfSeq = job.execution_seq || job.workflow?.execution_seq || 1;
  return [
    job.id,
    job.status || '',
    job.finished_at || '',
    job.last_event_at || '',
    job.last_progress_at || '',
    job.latest_text,
    job.total_tool_calls,
    deliveryStamp(job),
    job.recovery?.revision,
    job.recovery?.blocked,
    job.worker_check?.state,
    job.worker_check?.reason,
    job.cancel_requested_at,
    job.stale_busy,
    JSON.stringify(job.verification),
    wfPhase,
    wfSeq,
    job.archived_at || '',
    job.turn_count || 0,
  ].join('|');
}

// A `sinceOffset` delta carries only the newest events, so a tool_result whose tool_use landed in an
// earlier chunk must merge into that row instead of appending a second bare `✓ tool` line.
function findTrailingToolRow(items, id) {
  if (!id) return -1;
  for (let i = items.length - 1; i >= 0; i -= 1) {
    const row = items[i];
    if (row && row.kind === 'tool' && row.id === id) return i;
  }
  return -1;
}

// Server snapshots count cumulatively, a delta counts only its own block: the sum may never shrink.
function monotonicCount(base, block, added) {
  return Math.max((Number(base) || 0) + added, Number(block) || 0);
}

/** Merges an incremental timeline block into the snapshot already on screen. */
function mergeIncrementalTimeline(prev, delta, cap) {
  const base = prev || {};
  const patch = delta || {};
  const added = Array.isArray(patch.items) ? patch.items : [];
  const items = Array.isArray(base.items) ? base.items.slice() : [];
  let tools = 0;
  let thinking = 0;
  for (const item of added) {
    if (!item) continue;
    const idx = item.kind === 'tool' ? findTrailingToolRow(items, item.id) : -1;
    if (idx !== -1) {
      // Copy first: the caller still holds the row objects inside `prev.items`.
      const row = (items[idx] = { ...items[idx] });
      // Keep the specific tool name and the input preview the earlier chunk already resolved.
      if (item.tool && item.tool !== 'tool') row.tool = item.tool;
      if (!row.input_preview && item.input_preview) row.input_preview = item.input_preview;
      if (item.status) row.status = item.status;
      if (item.output_preview) row.output_preview = item.output_preview;
      if (item.ts) row.ts = item.ts;
      continue;
    }
    items.push(item);
    if (item.kind === 'tool') tools += 1;
    else if (item.kind === 'thinking') thinking += 1;
  }
  const timeline = { ...base, ...patch, items: items.length > cap ? items.slice(-cap) : items };
  // A delta read carries zeroed tool timing (fresh state); keep the running sum from the first read.
  if (base.timing_ms && !(patch.timing_ms && patch.timing_ms.tool_samples)) {
    timeline.timing_ms = base.timing_ms;
  }
  timeline.total_tool_calls = monotonicCount(base.total_tool_calls, patch.total_tool_calls, tools);
  timeline.total_thinking = monotonicCount(base.total_thinking, patch.total_thinking, thinking);
  // An empty block must not blank the live fields the mounted process head is reading.
  if (!added.length && !patch.last_event_ts) {
    for (const key of ['live_state', 'active_tool', 'last_event_ts', 'streaming_text']) {
      if (key in base) timeline[key] = base[key];
    }
  }
  return timeline;
}

const SCROLL_STICKY_PX = 48;

function draftKeyForJob(jobOrId, trajectoryId, legacy = false, includeHost = true) {
  const job = jobOrId && typeof jobOrId === 'object' ? jobOrId : null;
  const id = typeof jobOrId === 'string' ? jobOrId : job?.id;
  if (!id) return '';
  const scope = String(
    trajectoryId ||
      job?._trajectory_id ||
      job?.trajectory_id ||
      job?.workspace_root ||
      job?._workspace_root ||
      job?.cwd ||
      ''
  ).trim();
  const parent = job?.caller_session_id || '';
  const round = job?.execution_seq ?? job?.workflow?.execution_seq ?? 1;
  const host = job?.root_caller?.host || job?.caller_host;
  if (!legacy && (job?.execution_id || parent || round !== 1 || (includeHost && host))) {
    const fields = [scope, parent, id, round];
    if (job?.execution_id || (includeHost && host))
      fields.push(job?.execution_id, job?.root_caller?.session_id);
    if (includeHost && host) fields.push(host);
    return JSON.stringify(fields);
  }
  return scope ? `${scope}::${id}` : String(id);
}

/** A container without layout metrics (a detached host) reads as stuck: `NaN > n` is false. */
function inspectorReadingPosition(st) {
  return {
    tab: st.activeTab,
    focus: st.readingFocus,
    query: st.diffFilterQuery,
    hideGenerated: st.hideGeneratedDiff,
    scroll: st.restoreScroll || st.mainScrollEl?.scrollTop || 0,
    stick: st.stickScroll,
    timelineScroll: st.restoreTimelineScroll || st.timelineScrollEl?.scrollTop || 0,
    turnId: (st.job && st.job.id) || '',
    execExpanded: Boolean(st.execExpanded),
    expandedBursts: [...(st.expandedBursts || [])],
    liveOpenKeys: [...(st.liveOpenKeys || [])],
    liveProcOpen: typeof st.liveProcOpen === 'boolean' ? st.liveProcOpen : null,
    diffFocusFile: st.diffFocusFile || '',
    collapsedDiffFiles: [...(st.collapsedDiffFiles || [])],
  };
}

function isScrollNearBottom(node) {
  return !node || !(node.scrollHeight - node.scrollTop - node.clientHeight > SCROLL_STICKY_PX);
}

function scrollNodeToBottom(node, smooth) {
  // No layout metrics (a detached host) means there is no tail to scroll to.
  if (!node || !Number.isFinite(node.scrollHeight)) return;
  if (node.scrollTo)
    node.scrollTo({ top: node.scrollHeight, behavior: smooth ? 'smooth' : 'auto' });
  else node.scrollTop = node.scrollHeight;
}

function hasWindowSelection() {
  try {
    const sel =
      (typeof window !== 'undefined' && typeof window.getSelection === 'function'
        ? window.getSelection()
        : null) ||
      (typeof document !== 'undefined' && typeof document.getSelection === 'function'
        ? document.getSelection()
        : null);
    const text = sel && typeof sel.toString === 'function' ? sel.toString() : '';
    return Boolean(text && text.trim());
  } catch {
    return false;
  }
}

/** A live run has nowhere to hand off yet: omit the action, never a dead button. */
function handoffAction(job, fn) {
  return job && !isLiveRunning(job.status) ? fn : undefined;
}

// --- lifecycle stepper, usage summary and status words (shared by banners, conversation, aside, metrics) ---

function buildLifecycleStepper(job, tr) {
  const status = String((job && job.status) || 'running');
  const isRunning = status === 'running' || status === 'queued';
  const isDone = status === 'done';
  const isAttention = status === 'attention';
  const isErr = status === 'error' || status === 'crashed';
  const isCanceled = status === 'canceled' || status === 'cancelled';
  const finalLabel = isAttention
    ? tr.insStepAttention || tr.insStepError
    : isErr
      ? tr.insStepError
      : isCanceled
        ? tr.insStepCanceled
        : tr.insStepDone;
  const finalState = isRunning
    ? 'pending'
    : isDone
      ? 'done'
      : isAttention
        ? 'attention'
        : isErr
          ? 'error'
          : 'muted';

  const steps = [
    { label: tr.insStepDispatched, state: 'done' },
    { label: tr.insStepRunning, state: isRunning ? 'active' : 'done' },
    {
      label: tr.insStepResult,
      state: isRunning ? 'pending' : isDone ? 'done' : isErr ? 'error' : 'muted',
    },
    { label: finalLabel, state: finalState },
  ];
  const bar = el('div', 'braid-stepper');
  steps.forEach((step, idx) => {
    if (idx > 0) {
      const conn = el('span', 'braid-stepper-line');
      if (step.state === 'done' || step.state === 'active') conn.classList.add('is-lit');
      bar.appendChild(conn);
    }
    const item = el('div', `braid-stepper-node is-${step.state}`);
    const dot = el('span', 'braid-stepper-dot');
    dot.textContent = step.state === 'done' ? '✓' : step.state === 'error' ? '!' : '';
    item.appendChild(dot);
    item.appendChild(el('span', 'braid-stepper-label', step.label));
    bar.appendChild(item);
  });
  return bar;
}

function extractUsageSummary(job) {
  const u = job && job.usage && typeof job.usage === 'object' ? job.usage : null;
  if (!u) return null;
  const input = u.input_tokens ?? u.inputTokens ?? u.prompt_tokens ?? u.promptTokens ?? null;
  const output =
    u.output_tokens ?? u.outputTokens ?? u.completion_tokens ?? u.completionTokens ?? null;
  const cached =
    u.cached_input_tokens ??
    u.cached_tokens ??
    u.cache_read_input_tokens ??
    u.cachedTokens ??
    u.cacheReadTokens ??
    null;
  if (input === null && output === null && cached === null) return null;
  return { input, output, cached };
}

function statusExitCode(status) {
  const key = String(status || '').toLowerCase();
  if (key === 'done') return 0;
  if (key === 'running' || key === 'queued') return 2;
  if (key === 'error' || key === 'crashed') return 3;
  if (key === 'canceled' || key === 'cancelled') return 4;
  if (key === 'attention') return 5;
  return null;
}

function jobExecutionExitCode(job) {
  if (job && typeof job.exit_code === 'number' && Number.isFinite(job.exit_code)) {
    return job.exit_code;
  }
  return statusExitCode(job && job.status);
}

function callbackChannelStatus(item) {
  if (!item || typeof item !== 'object') return 'missing';
  if (item.status === 'unknown' || item.outcome_unknown) return 'unknown';
  return item.status ? String(item.status) : 'missing';
}

function callbackKindLabel(kind, tr) {
  if (kind === 'webhook') return tr.callbackKindWebhook || 'Webhook';
  if (kind === 'command') return tr.callbackKindCommand || 'Local command';
  return String(kind || '');
}

function callbackChannelCodeText(item) {
  if (!item || typeof item !== 'object') return '';
  if (item.status_code != null) return `HTTP ${item.status_code}`;
  if (item.exit_code != null) return `exit ${item.exit_code}`;
  return '';
}

function callbackIdempotencyKeyFor(job, receipt) {
  if (!receipt || receipt.kind !== 'webhook') return '';
  const jobId = receipt.job_id || (job && job.id) || '';
  const seq = receipt.execution_seq ?? (job && job.workflow && job.workflow.execution_seq) ?? 1;
  const waiting =
    job &&
    job.status === 'attention' &&
    (job.reason === 'waiting_approval' ||
      (job.workflow && job.workflow.phase === 'waiting_approval'));
  const event = receipt.event || (waiting ? 'waiting_approval' : (job && job.status) || 'error');
  return [jobId, seq, event, 'webhook'].join(':');
}

function callbackVerificationText(job, receipt, tr) {
  const kind = (receipt && receipt.kind) || '';
  const seq = (receipt && receipt.execution_seq) ?? 1;
  const lines = [
    `${tr.callbackTitle}: ${callbackKindLabel(kind, tr)} (${kind})`,
    `Job ID: ${(receipt && receipt.job_id) || (job && job.id) || ''}`,
    `Status: ${callbackChannelStatus(receipt)}`,
    tr.callbackExecRound ? tr.callbackExecRound(seq) : `Execution #${seq}`,
  ];
  const event = (receipt && receipt.event) || '';
  if (event) lines.push(`Event: ${event}`);
  const code = callbackChannelCodeText(receipt);
  if (code) lines.push(code);
  if (receipt && receipt.attempts) lines.push(tr.callbackAttempts(receipt.attempts));
  const idem = callbackIdempotencyKeyFor(job, receipt);
  if (idem) lines.push(`${tr.callbackIdempotencyKey}: ${idem}`);
  if (receipt && receipt.at) lines.push(`${tr.callbackAt}: ${receipt.at}`);
  const reason = redactExportMarkdown((receipt && receipt.error) || '');
  if (reason) lines.push(`${tr.callbackReason}: ${reason}`);
  return lines.join('\n');
}

function groupCallbackReceipts(receipts, job, explicitSeq) {
  const list = Array.isArray(receipts) ? receipts.filter((item) => item && item.kind) : [];
  const currentSeq = Number(
    explicitSeq ?? (job && job.workflow && job.workflow.execution_seq) ?? job?.execution_seq ?? 1
  );
  const groups = new Map();
  for (const item of list) {
    const seq = Number(item.execution_seq ?? currentSeq) || 1;
    if (!groups.has(seq)) groups.set(seq, []);
    groups.get(seq).push(item);
  }
  return { currentSeq, groups: [...groups.entries()].sort((a, b) => b[0] - a[0]) };
}

function collectCallbackReceipts(detail, job) {
  const rawCurrent = detail?.callback_receipts ?? job?.callback_receipts;
  const current = Array.isArray(rawCurrent) ? rawCurrent : [];
  const rawHistory = detail?.callback_receipt_history ?? job?.callback_receipt_history;
  const history = Array.isArray(rawHistory) ? rawHistory : [];
  const turns = Array.isArray(detail?.thread_turns) ? detail.thread_turns : [];
  const turnReceipts = [];
  for (const turn of turns) {
    if (!turn || turn.id === (job && job.id)) continue;
    if (Array.isArray(turn.callback_receipts)) turnReceipts.push(...turn.callback_receipts);
  }
  const seen = new Set();
  const out = [];
  for (const item of [...history, ...turnReceipts, ...current]) {
    if (!item || !item.kind) continue;
    const key = [
      item.kind,
      item.execution_seq ?? 1,
      item.at || '',
      item.status || '',
      item.status_code ?? '',
      item.exit_code ?? '',
      item.error || '',
    ].join('|');
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

function formatStatusWord(status, tr) {
  if (status === 'running' || status === 'queued') return tr.insStepRunning;
  if (status === 'done') return tr.insStepDone;
  if (status === 'attention') return tr.insStepAttention || tr.insStepError;
  if (status === 'canceled' || status === 'cancelled') return tr.insStepCanceled;
  return tr.insStepError;
}
