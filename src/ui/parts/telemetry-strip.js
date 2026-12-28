/* Braid v1.3 live telemetry: top strip, fine-grained live state, 1s clock and the context meter. */

const LIVE_RUNNING_STATUSES = new Set(['running', 'queued']);
const NEEDS_YOU_STATUSES = new Set(['attention', 'error', 'crashed']);
const HEARTBEAT_WARN_SEC = 60;

function isLiveRunning(status) {
  return LIVE_RUNNING_STATUSES.has(String(status || ''));
}

/** One resolution order for every surface: live progress, then the event timeline, then the row. */
function liveStateSource(job, detail) {
  if (job?.status && !isLiveRunning(job.status)) return job.live_state || job.status;
  const progress = detail && detail.progress;
  const timeline = detail && detail.timeline;
  return (
    (progress && progress.live_state) ||
    (timeline && timeline.live_state) ||
    (job && job.live_state) ||
    ''
  );
}

function reconnectAttempt(job, detail) {
  const progress = detail && detail.progress;
  const raw = Number(
    (progress && progress.reconnect_attempt) || (job && job.reconnect_attempt) || 0
  );
  return Number.isFinite(raw) && raw > 0 ? Math.round(raw) : 1;
}

function activeToolOf(job, detail) {
  const progress = detail && detail.progress;
  return (progress && progress.active_tool) || (job && job.active_tool) || null;
}

/** Tool pills name a clean activity, never the raw tool call or its JSON payload. */
const TOOL_TEST_RE = /test|lint|check|pytest|jest|vitest|typecheck|tsc|eslint|prettier|build/iu;
const TOOL_TITLE_MAX = 160;

function stuckNotice(job, detail) {
  const progress = detail && detail.progress;
  return (job && job.stuck_notice) || (progress && progress.stuck_notice) || null;
}

function toolFamilyLabel(tool, tr) {
  const name = String((tool && tool.name) || '');
  const family = name === 'job_output' ? 'exec' : liveToolFamily(name);
  if (family === 'read') return tr.liveStateRead;
  if (family === 'search') return tr.liveStateSearch;
  if (family === 'edit') return tr.liveStateEdit;
  if (family === 'exec') {
    const summary = String((tool && tool.summary) || '');
    // A JSON payload is output, not the command line: never let its words pick the label.
    const keywordText = summary.trim().startsWith('{') ? name : `${name} ${summary}`;
    return TOOL_TEST_RE.test(keywordText) ? tr.liveStateExecTest : tr.liveStateExec;
  }
  return tr.liveStateToolGeneric;
}

function toolRawTitle(tool) {
  if (!tool) return '';
  const name = (tool && tool.name) || 'tool';
  return clipText(`${name}${tool.summary ? ` · ${tool.summary}` : ''}`, TOOL_TITLE_MAX);
}

function liveStateLabel(job, detail, tr) {
  const state = liveStateSource(job, detail);
  if (job?.worker_check?.state === 'reused') return tr.workerReused;
  if (isLiveRunning(job?.status) && job.cancel_requested_at) return tr.workerCancelPending;
  if (isLiveRunning(job?.status) && job.worker_check?.state === 'unknown') {
    return job.worker_check.reason === 'startup_pending' && !job.stale_busy && !job.last_event_at
      ? tr.workerStarting
      : tr.workerUnknown;
  }
  if (stuckNotice(job, detail)) return tr.liveStateStuck;
  if (state === 'initializing') return tr.liveStateInit;
  if (state === 'thinking') return tr.liveStateThinking;
  if (state === 'tool_running') return toolFamilyLabel(activeToolOf(job, detail), tr);
  if (state === 'reconnecting') return tr.liveStateReconnecting(reconnectAttempt(job, detail));
  if (state === 'stalled') return tr.liveStateStalled;
  if (state === 'waiting_approval') return tr.liveStateWaitingApproval;
  if (state === 'responding') return tr.liveStateResponding;
  return '';
}

function liveStateTone(state) {
  if (state === 'reconnecting') return 'is-reconnecting';
  if (state === 'stalled') return 'is-stalled';
  if (state === 'waiting_approval') return 'is-waiting';
  return 'is-active';
}

// A running job's duration is the wall clock from `started_at`: the row's `elapsed_ms` is a poll
// snapshot, so it would freeze for up to a poll period between refreshes.
function resolveElapsedMs(job, running, now) {
  if (!job) return 0;
  if (running) {
    const started = Date.parse(job.started_at || '');
    if (Number.isFinite(started)) return Math.max(0, now - started);
  }
  return Number(job.elapsed_ms) || 0;
}

function liveClockState(job, detail, tr, nowMs) {
  const now = Number.isFinite(nowMs) ? nowMs : Date.now();
  const running = isLiveRunning(job?.status);
  const age = (value) => Math.max(0, Math.round((now - Date.parse(value)) / 1000));
  const progress = detail?.progress;
  const heartbeat = age(job?.last_event_at || progress?.last_event_at);
  const heartbeatAgeSec = Number.isFinite(heartbeat)
    ? heartbeat
    : (job?.heartbeat_age_seconds ?? null);
  const elapsedMs = resolveElapsedMs(job, running, now);
  const idle = age(
    job?.last_progress_at ||
      progress?.last_progress_at ||
      job?.execution_started_at ||
      job?.worker_started_at
  );
  return {
    running,
    state: liveStateSource(job, detail),
    label: liveStateLabel(job, detail, tr),
    elapsedMs,
    heartbeatAgeSec,
    idleSec: Number.isFinite(idle) ? idle : Math.round(elapsedMs / 1000) || heartbeatAgeSec || 0,
  };
}

/** `思考中` / `运行 bash` / `重连中 #2` / `疑似停滞` as a small inline pill, or null when settled. */
function formatLiveStateBadge(job, detail, tr, nowMs) {
  const view = liveClockState(job, detail, tr, nowMs);
  if (!view.label) return null;
  if (!view.running && view.state !== 'waiting_approval' && job.worker_check?.state !== 'reused')
    return null;
  const badge = el('span', `braid-live-state-badge ${liveStateTone(view.state)}`, view.label);
  badge.setAttribute('data-live-state', view.state);
  // The raw call stays in the tooltip so the pill itself never leaks a tool name or JSON.
  const tool = view.state === 'tool_running' ? activeToolOf(job, detail) : null;
  const check = job.worker_check;
  badge.title = [
    tool ? toolRawTitle(tool) : view.label,
    check?.reason,
    check?.checked_at,
    job.worker_started_at,
    job.execution_seq && tr.workerRun(job.execution_seq),
    view.running && tr.liveStalledNotice(view.idleSec),
  ]
    .filter(Boolean)
    .join(' · ');
  return badge;
}

function paintHeartbeatChip(node, sec, tr) {
  if (!node) return;
  if (sec == null) {
    node.textContent = tr.workerNoEvent;
    node.classList.remove('is-warn');
    return;
  }
  const age = Number(sec);
  const safe = Number.isFinite(age) ? Math.max(0, Math.round(age)) : 0;
  node.textContent = tr.liveHeartbeatAgo(safe);
  if (safe >= HEARTBEAT_WARN_SEC) node.classList.add('is-warn');
  else node.classList.remove('is-warn');
}

function buildHeartbeatChip(sec, tr) {
  const chip = el('span', 'braid-live-heartbeat-label braid-mono');
  chip.setAttribute('data-heartbeat-age', 'true');
  paintHeartbeatChip(chip, sec, tr);
  return chip;
}

/** The 1s tick: text-only, no fetch and no rebuild, so the process fold keeps its scroll and open. */
function tickInspectorLiveClock(rootEl, job, detail, tr) {
  if (!rootEl || !job || typeof rootEl.querySelector !== 'function') return;
  const view = liveClockState(job, detail, tr, Date.now());
  const statusEl = rootEl.querySelector('.braid-live-head-status-label');
  if (statusEl) {
    statusEl.textContent = liveHeadStatusText(tr, view.running, view.elapsedMs, view.label);
  }
  const beatEl = rootEl.querySelector('.braid-live-heartbeat-label');
  if (beatEl) paintHeartbeatChip(beatEl, view.heartbeatAgeSec, tr);
  const idle = rootEl.querySelector('.braid-live-idle');
  if (idle) idle.textContent = tr.liveStalledNotice(view.idleSec);
}

function resolveContextWindow(job, detail) {
  return (
    (job && job.context_window) ||
    (detail && detail.job && detail.job.context_window) ||
    (detail && detail.progress && detail.progress.context_window) ||
    null
  );
}

/** Slim usage meter; `.is-high` is the >= 80% amber tone that pairs with the handoff hint. */
function renderContextWatermarkBar(ctxWin, tr, opts) {
  if (!ctxWin || !Number(ctxWin.limit_tokens)) return null;
  const o = opts || {};
  const raw = Number(ctxWin.percent);
  const pct = Number.isFinite(raw) ? Math.max(0, raw) : 0;
  const high = Boolean(ctxWin.suggest_handoff) || pct >= 80;
  const box = el(
    'div',
    `braid-ctx-meter${high ? ' is-high' : ''}${o.compact ? ' is-compact' : ''}`
  );
  box.setAttribute('data-context-watermark', 'true');
  const head = el('div', 'braid-ctx-meter-head');
  head.appendChild(el('span', 'braid-ctx-meter-title', tr.ctxWatermarkTitle));
  head.appendChild(
    el(
      'span',
      'braid-ctx-meter-label braid-mono',
      `${Math.round(pct)}% · ${formatNumberCompact(ctxWin.used_tokens)}/${formatNumberCompact(ctxWin.limit_tokens)}`
    )
  );
  box.appendChild(head);
  const track = el('div', 'braid-ctx-meter-track');
  const fill = el('div', 'braid-ctx-meter-fill');
  fill.style.width = `${Math.min(100, pct)}%`;
  track.appendChild(fill);
  box.appendChild(track);
  if (ctxWin.suggest_handoff) {
    const hint = el('div', 'braid-ctx-meter-hint');
    hint.appendChild(el('span', 'braid-ctx-meter-hint-text', tr.ctxWatermarkHandoffHint));
    if (typeof o.onHandoff === 'function') {
      const btn = el('button', 'braid-ctx-meter-btn', tr.ctxWatermarkHandoffBtn);
      btn.type = 'button';
      btn.setAttribute('data-action', 'context-handoff');
      btn.addEventListener('click', () => o.onHandoff());
      hint.appendChild(btn);
    }
    box.appendChild(hint);
  }
  return box;
}

function renderReconnectingNotice(job, detail, tr) {
  if (!job || !isLiveRunning(job.status)) return null;
  if (liveStateSource(job, detail) !== 'reconnecting') return null;
  const box = el('div', 'braid-live-notice is-reconnecting');
  box.setAttribute('data-live-notice', 'reconnecting');
  box.appendChild(el('span', 'braid-live-notice-dot'));
  box.appendChild(
    el('span', 'braid-live-notice-text', tr.liveReconnectingNotice(reconnectAttempt(job, detail)))
  );
  return box;
}

function isStalledJob(job, detail) {
  if (!job || String(job.status) !== 'running') return false;
  return liveStateSource(job, detail) === 'stalled' || job.stale_busy === true;
}

function renderStalledStrip(job, d, tr, hs) {
  // A settled job can keep a stale notice in progress; it must never show the loop strip or its
  // cancel/retry buttons.
  if (!job || !isLiveRunning(job.status)) return null;
  const stalled = isStalledJob(job, d);
  const stuck = stalled ? null : job.stuck_notice || d?.progress?.stuck_notice;
  if (!stalled && !stuck) return null;
  const h = hs || {};
  const v = liveClockState(job, d, tr);
  const box = el('div', 'braid-live-notice is-stalled');
  box.setAttribute('data-live-notice', stalled ? 'stalled' : 'stuck');
  const copy = el('div', 'braid-live-notice-copy');
  copy.appendChild(el('strong', 'braid-live-notice-title', tr.liveStateStalled));
  copy.appendChild(
    el(
      'span',
      stalled ? 'braid-live-notice-text braid-live-idle' : 'braid-live-notice-text',
      stalled ? tr.liveStalledNotice(v.idleSec) : tr.liveStuckNotice(stuck.tool, stuck.count)
    )
  );
  box.appendChild(copy);
  const acts = el('div', 'braid-live-notice-actions');
  const addAction = (action, label, tone, fn) => {
    const btn = el('button', `braid-ins-btn${tone ? ` ${tone}` : ''}`, label);
    btn.type = 'button';
    btn.setAttribute('data-action', action);
    btn.addEventListener('click', () => fn());
    acts.appendChild(btn);
  };
  addAction('stalled-view-log', tr.liveStalledViewLog, '', () => {
    if (typeof h.onViewLog === 'function') h.onViewLog();
  });
  if (h.onCancelRetry)
    addAction('stalled-cancel-retry', tr.liveStalledCancelRetry, 'is-primary', h.onCancelRetry);
  if (h.onHandoff) addAction('stalled-handoff', tr.liveStalledHandoff, '', h.onHandoff);
  if (h.onSteer) addAction('stalled-steer', tr.steerPreview, '', h.onSteer);
  box.appendChild(acts);
  return box;
}

/** `definite` = nothing was written yet; `unknown` = a partial edit may exist, so inspect Diff. */
function attachCertaintyNote(box, certainty, tr, handlers) {
  if (!box || (certainty !== 'definite' && certainty !== 'unknown')) return;
  const h = handlers || {};
  box.setAttribute('data-failure-certainty', certainty);
  const note = el('div', `braid-rec-certainty is-${certainty}`);
  note.appendChild(
    el(
      'span',
      'braid-rec-certainty-note',
      certainty === 'definite' ? tr.recCertaintyDefinite : tr.recCertaintyUnknown
    )
  );
  if (certainty === 'unknown' && typeof h.onViewDiff === 'function') {
    const btn = el('button', 'braid-ins-btn', tr.recViewDiff);
    btn.type = 'button';
    btn.setAttribute('data-action', 'recovery-view-diff');
    btn.addEventListener('click', () => h.onViewDiff());
    note.appendChild(btn);
  }
  box.appendChild(note);
}

function isNeedsYouJob(job) {
  if (!job || job.archived_at) return false;
  if (job.recovery?.reasons.length) return true;
  if (NEEDS_YOU_STATUSES.has(String(job.status || ''))) return true;
  const phase = job.workflow_phase || (job.workflow && job.workflow.phase);
  return phase === 'waiting_approval';
}

/**
 * One compact single-line strip above the list. Idle is silent: `hidden` and no children, so a
 * quiet workspace keeps zero visual clutter.
 */
function syncTelemetryStrip(host, jobs, tr, opts) {
  if (!host) return null;
  host.setAttribute('data-telemetry-strip', 'true');
  // A continued/restarted round supersedes its parent: only the newest round of each thread counts,
  // so the old round's settled attention/crashed never ghosts into "needs you" here.
  const list = collapseThreadedJobs(Array.isArray(jobs) ? jobs : [], true);
  const o = opts || {};
  const clickable = typeof o.onClickNeedsYou === 'function';
  const busy = list.filter((job) => !job.archived_at && isLiveRunning(job.status));
  const need = list.filter(isNeedsYouJob).length;
  if (busy.length === 0 && need === 0) {
    host.hidden = true;
    if (host.children && host.children.length > 0) host.textContent = '';
    return null;
  }
  host.hidden = false;
  const per = new Map();
  for (const job of busy) {
    const target = job.target || DEFAULT_TARGET_ID;
    per.set(target, (per.get(target) || 0) + 1);
  }
  const sig = [
    tr.telemetryActive(busy.length),
    tr.telemetryNeedsYou(need),
    Array.from(per, ([target, count]) => `${target}:${count}`).join(','),
    +clickable,
  ].join('|');
  if (host.dataset.telemetrySig === sig && host.children.length > 0) return host;
  host.dataset.telemetrySig = sig;
  host.textContent = '';

  const row = el('div', 'braid-telemetry-row');
  if (busy.length > 0) {
    const live = el('span', 'braid-telemetry-live');
    live.appendChild(el('span', 'braid-telemetry-dot'));
    live.appendChild(el('span', 'braid-telemetry-count', tr.telemetryActive(busy.length)));
    row.appendChild(live);
    for (const [target, count] of per) {
      const pill = el('span', 'braid-telemetry-harness braid-mono');
      pill.setAttribute('data-telemetry-harness', target);
      pill.appendChild(brandIcon(target, 12));
      pill.appendChild(el('span', '', `${target} ${count}`));
      row.appendChild(pill);
    }
  }
  if (need > 0) {
    const attention = el(
      clickable ? 'button' : 'span',
      'braid-telemetry-attention',
      tr.telemetryNeedsYou(need)
    );
    attention.setAttribute('data-telemetry-needs-you', 'true');
    if (clickable) {
      attention.type = 'button';
      attention.addEventListener('click', () => o.onClickNeedsYou());
    }
    row.appendChild(attention);
  }
  host.appendChild(row);
  return host;
}
