function brandIcon(targetId, size) {
  const wrap = el('span', 'braid-brand-icon-wrap');
  wrap.style.display = 'inline-flex';
  wrap.style.alignItems = 'center';
  wrap.style.justifyContent = 'center';
  if (size) {
    wrap.style.width = `${size}px`;
    wrap.style.height = `${size}px`;
  }
  wrap.appendChild(svgNode(TARGET_PIXEL_SVGS[targetId] || TARGET_PIXEL_SVGS.agy));
  return wrap;
}

function statusIcon(status) {
  return createPixelStatusIcon(status);
}

function buildContinueCmd(job) {
  if (!job || !job.id) return '';
  if (job.target === 'flow') return `braid flow trace ${job.id} --markdown`;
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

function notifyBraidJobFinished(job, uiPrefs, tr) {
  if (!job || !uiPrefs) return;
  const sound = uiPrefs.soundOnFinish || 'off';
  if (sound && sound !== 'off') playBraidChime(sound);
  if (uiPrefs.notifyOnFinish && typeof Notification !== 'undefined') {
    try {
      if (Notification.permission === 'granted') {
        const isDone = job.status === 'done';
        const title = isDone
          ? tr.notifyDoneTitle(job.target || 'agent')
          : tr.notifyErrTitle(job.target || 'agent');
        new Notification(title, {
          body: (job.prompt_preview || job.id || '').slice(0, 120),
        });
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
    document.body.appendChild(stack);
  }
  if (!stack) return;
  const item = el('div', `braid-toast braid-toast-${tone || 'info'}`, String(message));
  stack.appendChild(item);
  while (stack.children && stack.children.length > 3 && stack.firstChild) {
    stack.removeChild(stack.firstChild);
  }
  setTimeout(() => {
    if (item.parentNode) item.parentNode.removeChild(item);
  }, 2600);
}

const READ_TOOL_RE =
  /(?:^|[\s_./:-])(read|view|grep|search|find|glob|list|ls|cat|outline|slice|inspect|status)(?:$|[\s_./:-])/i;
const EDIT_TOOL_RE =
  /(?:^|[\s_./:-])(edit|edits|write|patch|apply|create|delete|rm|mv|replace|rename|save)(?:$|[\s_./:-])/i;
const EXEC_TOOL_RE =
  /(?:^|[\s_./:-])(run|exec|bash|shell|cmd|command|terminal|powershell|sh)(?:$|[\s_./:-])/i;

function classifyActivityKind(act) {
  const tool = String((act && (act.tool || act.kind || act.label)) || '').toLowerCase();
  if (tool.includes('warn') || tool.includes('err') || (act && act.error)) return 'warn';
  if (READ_TOOL_RE.test(tool)) return 'read';
  if (EDIT_TOOL_RE.test(tool)) return 'edit';
  if (EXEC_TOOL_RE.test(tool)) return 'exec';
  return 'step';
}

function groupActivitiesForTimeline(activities) {
  const raw = Array.isArray(activities) ? activities : [];
  const entries = [];
  let readBuf = [];
  const flushReads = () => {
    if (readBuf.length >= 2) entries.push({ kind: 'burst', items: readBuf.slice() });
    else if (readBuf.length === 1) entries.push(readBuf[0]);
    readBuf = [];
  };
  for (const act of raw) {
    const label = formatActivityItem(act);
    if (!label) continue;
    const category = classifyActivityKind(act);
    const entry = { kind: 'item', category, label, raw: act };
    if (category === 'read') readBuf.push(entry);
    else {
      flushReads();
      entries.push(entry);
    }
  }
  flushReads();
  return entries;
}

function parseUnifiedDiffSections(diffText) {
  const sections = [];
  let cur = null;
  let inHunk = false;
  for (const line of String(diffText || '').split(/\r?\n/u)) {
    const hdr = /^diff --git a\/(.+?) b\/(.+)$/u.exec(line);
    if (hdr) {
      cur = { path: hdr[2], added: 0, removed: 0, lines: [] };
      sections.push(cur);
      inHunk = false;
      continue;
    }
    if (!cur) continue;
    // Only the file header precedes a hunk: inside one, "-- x" / "++ x" are real content lines.
    if (line.startsWith('@@ ')) inHunk = true;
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

function redactExportMarkdown(raw) {
  return String(raw || '')
    .replace(
      /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/gu,
      '[REDACTED:PEM_PRIVATE_KEY]'
    )
    .replace(
      /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b|\bgithub_pat_[A-Za-z0-9_]{22,}\b/gu,
      '[REDACTED:GITHUB_TOKEN]'
    )
    .replace(/\bAKIA[0-9A-Z]{16}\b/gu, '[REDACTED:AWS_ACCESS_KEY]')
    .replace(/\bAIza[0-9A-Za-z_-]{35}\b/gu, '[REDACTED:GOOGLE_API_KEY]')
    .replace(/\bxox[baprs]-[0-9A-Za-z-]{16,}\b/gu, '[REDACTED:SLACK_TOKEN]')
    .replace(/\bsk-(?:proj-|ant-)?[A-Za-z0-9_-]{20,}\b/gu, '[REDACTED:API_KEY]')
    .replace(
      /(\bAuthorization\s*:\s*Bearer\s+)([A-Za-z0-9._~+/=-]{16,})/giu,
      '$1[REDACTED:BEARER_TOKEN]'
    );
}

function buildJobMarkdownExport(job, detail) {
  const title = `${job.target || 'agent'} · ${shortModelLabel(job.model, job.effort)}`;
  const prompt = (detail && detail.prompt) || job.prompt_preview || '';
  const reply = (detail && detail.result_text) || '';
  return redactExportMarkdown(
    `# Braid Delegation: ${title}\n\n` +
      `- **Job ID**: \`${job.id}\`\n` +
      `- **Status**: ${job.status}\n` +
      (job.branch ? `- **Branch**: \`${job.branch}\`\n` : '') +
      `- **Duration**: ${formatClockDuration(job.elapsed_ms)}\n\n` +
      `## Prompt\n\n${prompt}\n\n` +
      `## Reply\n\n${reply || '*(no reply yet)*'}\n`
  );
}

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
    u.cache_read_input_tokens ??
    u.cachedTokens ??
    u.cacheReadTokens ??
    null;
  if (input === null && output === null && cached === null) return null;
  return { input, output, cached };
}

function formatStatusWord(status, tr) {
  if (status === 'running' || status === 'queued') return tr.insStepRunning;
  if (status === 'done') return tr.insStepDone;
  if (status === 'attention') return tr.insStepAttention || tr.insStepError;
  if (status === 'canceled' || status === 'cancelled') return tr.insStepCanceled;
  return tr.insStepError;
}

function describeRecoveryCopy({ job, rec, failure, tr }) {
  const status = String((job && job.status) || '');
  const isAttention = status === 'attention';
  const reason = String((job && job.reason) || (failure && failure.reason) || '');
  const isTimeout = /timeout/iu.test(reason);
  const suggested = rec && rec.suggested_timeout ? String(rec.suggested_timeout) : '';
  const atCeiling = Boolean(rec && rec.at_timeout_ceiling);
  if (job && job.target === 'flow') {
    return {
      isAttention,
      title: isAttention ? tr.recFlowTitle : tr.recErrorTitle,
      desc: isAttention ? tr.recFlowDesc : (failure && failure.headline) || tr.recErrorDesc,
    };
  }
  if (isAttention && isTimeout) {
    return {
      isAttention: true,
      title: tr.recAttentionTimeoutTitle,
      desc: job.conversation_id
        ? tr.recAttentionTimeoutDesc(suggested, atCeiling)
        : tr.recAttentionTimeoutNoConvDesc(suggested),
    };
  }
  if (isAttention) {
    return { isAttention: true, title: tr.recAttentionTitle, desc: tr.recAttentionDesc };
  }
  const errDesc = (failure && failure.headline) || reason || tr.recErrorDesc;
  return { isAttention: false, title: tr.recErrorTitle, desc: errDesc };
}

function renderRecoveryDiagnosticsFoot(failure, tr, rawOpen, onToggleRaw) {
  const foot = el('div', 'braid-rec-foot');
  const rawBtn = el('button', 'braid-link-btn braid-err-raw-toggle');
  rawBtn.type = 'button';
  rawBtn.dataset.action = 'raw-diagnostics';
  rawBtn.setAttribute('aria-expanded', String(rawOpen));
  rawBtn.textContent = rawOpen ? tr.errRawDiagnosticsHide : tr.errRawDiagnosticsShow;
  rawBtn.addEventListener('click', (ev) => {
    ev.stopPropagation();
    onToggleRaw();
  });
  foot.appendChild(rawBtn);
  if (rawOpen) {
    if (failure.chips.length > 0) {
      const chipRow = el('div', 'braid-err-chips');
      for (const chip of failure.chips) {
        const chipEl = el('span', 'braid-err-chip');
        chipEl.appendChild(el('span', 'braid-err-chip-key', chip.label));
        chipEl.appendChild(el('span', 'braid-err-chip-val braid-mono', chip.value));
        chipRow.appendChild(chipEl);
      }
      foot.appendChild(chipRow);
    }
    if (failure.hint) {
      foot.appendChild(el('div', 'braid-err-hint braid-mono', failure.hint));
    }
    foot.appendChild(el('pre', 'braid-err-raw braid-mono', failure.payloadText));
  }
  return foot;
}

function resolveTimelineItems(detail) {
  const tl = detail && detail.timeline;
  return tl && Array.isArray(tl.items) ? tl.items : [];
}

function renderLiveToolRow(item, tr) {
  const row = el('div', `braid-live-tool is-${item.status || 'running'}`);
  const mark = item.status === 'error' ? '✗' : item.status === 'done' ? '✓' : '◌';
  row.appendChild(el('span', 'braid-live-tool-mark braid-mono', mark));
  row.appendChild(el('span', 'braid-live-tool-name braid-mono', item.tool || 'tool'));
  const preview = item.input_preview || item.output_preview || '';
  if (preview) row.appendChild(el('span', 'braid-live-tool-preview braid-mono', preview));
  row.title =
    item.status === 'error'
      ? tr.liveToolError
      : item.status === 'done'
        ? tr.liveToolDone
        : tr.liveToolRunning;
  return row;
}

function renderLiveThinkingBlock(item, tr, key, openKeys, onToggle) {
  const box = el('details', 'braid-live-thinking');
  box.dataset.liveKey = key;
  if (openKeys && openKeys.has(key)) box.open = true;
  const summary = el('summary', 'braid-live-thinking-summary', tr.liveThinkingLabel);
  box.appendChild(summary);
  box.appendChild(el('div', 'braid-live-thinking-text', item.text || ''));
  if (onToggle) box.addEventListener('toggle', () => onToggle(key, box.open));
  return box;
}

function renderLiveStream(timeline, tr, isRunning, liveState) {
  const box = el('div', 'braid-live-stream');
  box.appendChild(el('div', 'braid-live-stream-title', tr.liveStreamTitle));
  const items = resolveTimelineItems({ timeline });
  const body = el('div', 'braid-live-stream-body');
  const openKeys = liveState && liveState.openKeys;
  const onToggle = liveState && liveState.onToggle;
  if (items.length === 0) {
    // A job that has only streamed plain text so far still has something to show.
    const streamingText = (timeline && timeline.streaming_text) || '';
    body.appendChild(el('div', 'braid-ins-muted', streamingText || tr.liveStreamEmpty));
  } else {
    items.forEach((item, idx) => {
      if (item.kind === 'thinking') {
        body.appendChild(renderLiveThinkingBlock(item, tr, `t${idx}`, openKeys, onToggle));
      } else if (item.kind === 'text') {
        const md = el('div', 'braid-ins-md braid-live-text');
        md.appendChild(
          renderFormattedMarkdown(item.text || '', {
            copyLabel: tr.copyText,
            copiedLabel: tr.copiedInline,
          })
        );
        body.appendChild(md);
      } else if (item.kind === 'tool') body.appendChild(renderLiveToolRow(item, tr));
      else if (item.kind === 'error') {
        body.appendChild(el('div', 'braid-live-error', item.text || ''));
      }
    });
  }
  box.appendChild(body);
  if (isRunning) {
    const foot = el('div', 'braid-live-stream-foot');
    foot.appendChild(el('span', 'braid-live-pulse'));
    foot.appendChild(el('span', '', tr.liveStreamFooter));
    box.appendChild(foot);
  }
  return box;
}

function createInspectorController(container, opts) {
  const adapter = opts.adapter;
  const getLang = opts.getLang || (() => readSavedLang());
  const getEnabledAgents = opts.getEnabledAgents || (() => defaultEnabledAgents());
  const getParentTitle = opts.getParentTitle || (() => '');
  const getSidebarCollapsed = opts.getSidebarCollapsed || (() => false);
  const onToggleSidebar = opts.onToggleSidebar || null;
  const onSelectJobId = opts.onSelectJobId || null;
  const onDeleted = opts.onDeleted;
  const onChanged = opts.onChanged;
  const onClose = opts.onClose;
  const trajectoryId = opts.trajectoryId || null;

  const st = {
    destroyed: false,
    job: null,
    activeTab: 'conversation',
    asideOpen: false,
    execExpanded: false,
    detail: null,
    detailJobId: null,
    detailStamp: '',
    detailLoading: false,
    detailSeq: 0,
    fullLoading: false,
    diff: null,
    diffJobId: null,
    diffStamp: '',
    diffSeq: 0,
    diffLoading: false,
    rawReply: false,
    rawDiagOpen: false,
    showEnvelope: false,
    promptExpanded: false,
    showRetryMenu: false,
    showHandoffMenu: false,
    approving: false,
    expandedBursts: new Set(),
    collapsedDiffFiles: new Set(),
    hideGeneratedDiff: true,
    diffFilterQuery: '',
    diffComments: [],
    activeCommentKey: null,
    activeCommentDraft: '',
    diffDraftSignature: '',
    diffDraftBaseHead: '',
    sendingReview: false,
    followupDraft: '',
    followupDraftStamp: '',
    exportingMd: false,
    dispatchingAction: false,
    deleteConfirm: false,
    deleteTimer: null,
    canceling: false,
    archiving: false,
    liveTimer: null,
    sseDetailTimer: null,
    lastSseDetailAt: 0,
    liveOpenKeys: new Set(),
  };

  let mainScrollEl = null;
  const root = el('div', 'braid-ins');
  container.textContent = '';
  container.appendChild(root);

  let renderDeferred = false;

  function hasActiveInput() {
    const active = typeof document !== 'undefined' ? document.activeElement : null;
    if (!active || !root.contains(active)) return false;
    const tag = String(active.tagName || '').toLowerCase();
    return tag === 'input' || tag === 'textarea' || active.isContentEditable === true;
  }

  // Rebuilding the stage wipes focus, selection and open <details>. While the user types in the
  // inspector, keep the DOM alive and flush the pending rebuild once focus leaves.
  root.addEventListener('focusout', () => {
    if (!renderDeferred) return;
    setTimeout(() => {
      if (st.destroyed || renderDeferred === false || hasActiveInput()) return;
      renderDeferred = false;
      renderNow();
    }, 0);
  });

  const t = () => I18N[getLang()] || I18N.en;

  function clearDelTimer() {
    if (st.deleteTimer) {
      clearTimeout(st.deleteTimer);
      st.deleteTimer = null;
    }
    st.deleteConfirm = false;
  }

  function jobContentStamp(job) {
    if (!job) return '';
    const wfPhase = (job.workflow && job.workflow.phase) || job.workflow_phase || '';
    const wfSeq = (job.workflow && job.workflow.execution_seq) || 0;
    return [
      job.id,
      job.status || '',
      job.finished_at || '',
      job.last_event_at || '',
      wfPhase,
      wfSeq,
      job.archived_at || '',
      job.turn_count || 0,
    ].join('|');
  }

  async function ensureDetail(full, silent) {
    if (!st.job || !adapter || !adapter.fetchDetail) return;
    const jobId = st.job.id;
    const stamp = jobContentStamp(st.job);
    // Never let a background refresh downgrade an already-full reply back to the truncated one.
    const useFull =
      Boolean(full) || (st.detailJobId === jobId && Boolean(st.detail && st.detail.full));
    if (!useFull && st.detailJobId === jobId && st.detail && st.detailStamp === stamp) return;
    if (full) st.fullLoading = true;
    else if (!silent) st.detailLoading = true;
    if (!silent) render();
    const seq = (st.detailSeq += 1);
    try {
      const res = await adapter.fetchDetail(jobId, {
        full: useFull,
        trajectoryId: trajectoryId || undefined,
      });
      if (st.destroyed || !st.job || st.job.id !== jobId) return;
      if (res && res.ok) {
        st.detail = res;
        st.detailJobId = jobId;
        if (res.job) st.job = Object.assign({}, st.job, res.job);
        st.detailStamp = jobContentStamp(st.job);
      }
    } catch {
      /* keep prior state */
    } finally {
      if (seq === st.detailSeq) {
        st.detailLoading = false;
        st.fullLoading = false;
        if (!st.destroyed) render({ deferIfTyping: true });
      }
    }
  }

  async function ensureDiff(silent) {
    if (!st.job || !adapter || !adapter.fetchDiff) return;
    const jobId = st.job.id;
    const stamp = jobContentStamp(st.job);
    if (st.diffJobId === jobId && st.diff && st.diffStamp === stamp) return;
    if (!silent) {
      st.diffLoading = true;
      render();
    }
    const seq = (st.diffSeq += 1);
    try {
      const res = await adapter.fetchDiff(jobId, { trajectoryId: trajectoryId || undefined });
      if (seq !== st.diffSeq) return;
      if (st.destroyed || !st.job || st.job.id !== jobId) return;
      st.diff = res;
      st.diffJobId = jobId;
      st.diffStamp = stamp;
    } catch (err) {
      if (seq !== st.diffSeq) return;
      st.diff = { ok: false, error: (err && err.message) || 'Diff error' };
    } finally {
      if (seq === st.diffSeq) {
        st.diffLoading = false;
        if (!st.destroyed) render({ deferIfTyping: true });
      }
    }
  }

  function emitCmd(cmdText) {
    const tr = t();
    if (adapter && typeof adapter.prefillInput === 'function') {
      adapter.prefillInput(cmdText);
      showBraidToast(tr.insertedInline, 'ok');
      return;
    }
    void copyTextSafe(cmdText).then((ok) => {
      if (ok) showBraidToast(tr.copiedInline, 'ok');
    });
  }

  async function handleArchiveToggle() {
    if (!st.job || !adapter || !adapter.archiveJobs || st.archiving) return;
    const tr = t();
    const targetJobId = st.job.id;
    const nextArchived = !st.job.archived_at;
    st.archiving = true;
    render();
    try {
      const res = await adapter.archiveJobs({
        ids: [targetJobId],
        trajectoryId: trajectoryId || undefined,
        includeThread: true,
        archived: nextArchived,
      });
      if (res && res.ok) {
        if (!st.destroyed && st.job && st.job.id === targetJobId) {
          st.job = Object.assign({}, st.job, {
            archived_at: nextArchived ? new Date().toISOString() : null,
          });
        }
        showBraidToast(nextArchived ? tr.archivedToast : tr.unarchivedToast, 'ok');
        if (typeof onChanged === 'function') onChanged();
      }
    } catch (err) {
      showBraidToast((err && err.message) || tr.diffReviewErrToast, 'error');
    } finally {
      st.archiving = false;
      if (!st.destroyed && st.job && st.job.id === targetJobId) render();
    }
  }

  async function handleApproveStage(stageKey) {
    if (!st.job || !adapter || !adapter.approveWorkflowStage || st.approving) return;
    const tr = t();
    st.approving = true;
    render();
    try {
      const res = await adapter.approveWorkflowStage({
        flowId: st.job.id,
        stageKey,
        trajectoryId: trajectoryId || undefined,
      });
      if (res && res.ok) {
        showBraidToast(tr.approvedStageToast, 'ok');
        st.detailJobId = null;
        if (typeof onChanged === 'function') onChanged();
        void ensureDetail(false);
      } else {
        showBraidToast((res && res.error) || 'Approval failed', 'error');
      }
    } catch (err) {
      showBraidToast((err && err.message) || 'Approval failed', 'error');
    } finally {
      st.approving = false;
      if (!st.destroyed) render();
    }
  }

  function renderTurnStrip(tr) {
    const turns = st.detail && Array.isArray(st.detail.thread_turns) ? st.detail.thread_turns : [];
    if (turns.length <= 1) return null;
    const bar = el('div', 'braid-turn-strip');
    turns.forEach((turn, idx) => {
      const isActive = turn.id === st.job.id;
      const chip = el('button', `braid-turn-chip${isActive ? ' is-active' : ''}`);
      chip.type = 'button';
      chip.appendChild(
        el('span', `braid-wb-dot is-${turn.status === 'running' ? 'running' : turn.status}`)
      );
      chip.appendChild(el('span', '', tr.insTurnChip(idx + 1, turns.length)));
      if (turn.handed_off_from) {
        const hoTag = el(
          'span',
          'braid-turn-handoff-tag',
          tr.handoffFromShort(turn.handed_off_from_target)
        );
        hoTag.setAttribute('data-turn-handed-off-from', turn.handed_off_from);
        hoTag.title = `${tr.handoffFromBadge(turn.handed_off_from_target)} (${turn.handed_off_from})`;
        chip.appendChild(hoTag);
      }
      chip.title = turn.prompt_preview || turn.id;
      chip.addEventListener('click', () => {
        if (!isActive && typeof onSelectJobId === 'function') onSelectJobId(turn.id);
      });
      bar.appendChild(chip);
    });
    return bar;
  }

  function renderUserPromptBubble(tr) {
    const promptText = (st.detail && st.detail.prompt) || st.job.prompt_preview || '';
    const hasEnv = Boolean(st.detail && st.detail.has_envelope && st.detail.envelope);
    const isLong = Boolean(promptText && isLongBlock(promptText, 7, 360));
    const isCollapsed = isLong && !st.promptExpanded;
    const wrap = el('div', 'braid-msg-user-wrap');

    const bubble = el('div', `braid-msg-user${isCollapsed ? ' is-collapsed' : ''}`);
    const body = el('div', 'braid-msg-user-body');
    if (promptText) {
      body.appendChild(
        renderFormattedMarkdown(promptText, {
          copyLabel: tr.copyText,
          copiedLabel: tr.copiedInline,
        })
      );
    } else {
      body.textContent = tr.loadingDetail;
    }
    bubble.appendChild(body);
    if (isLong) {
      const toggleBtn = el(
        'button',
        'braid-prompt-expand-btn',
        st.promptExpanded ? `${tr.collapseText} ▴` : `${tr.expandPrompt} ▾`
      );
      toggleBtn.type = 'button';
      toggleBtn.setAttribute('aria-expanded', String(st.promptExpanded));
      toggleBtn.addEventListener('click', () => {
        st.promptExpanded = !st.promptExpanded;
        render();
      });
      bubble.appendChild(toggleBtn);
    }
    wrap.appendChild(bubble);

    const meta = el('div', 'braid-msg-user-meta');
    const delegatorLabel = st.job.caller_host
      ? tr.delegatorFrom(String(st.job.caller_host).toUpperCase())
      : tr.delegatorDefault;
    meta.appendChild(el('span', '', delegatorLabel));
    if (st.job.started_at) meta.appendChild(el('span', '', formatTimeTag(st.job.started_at, tr)));
    if (hasEnv) {
      const envBtn = el(
        'button',
        'braid-ghost-btn',
        st.showEnvelope ? tr.envelopeHide : tr.envelopeShow
      );
      envBtn.type = 'button';
      envBtn.addEventListener('click', () => {
        st.showEnvelope = !st.showEnvelope;
        render();
      });
      meta.appendChild(envBtn);
    }
    if (promptText) {
      const cpBtn = el('button', 'braid-ghost-btn', tr.copyText);
      cpBtn.type = 'button';
      cpBtn.addEventListener('click', () => {
        void copyTextSafe(promptText).then((ok) => ok && showBraidToast(tr.copiedInline, 'ok'));
      });
      meta.appendChild(cpBtn);
    }
    wrap.appendChild(meta);

    if (hasEnv && st.showEnvelope) {
      wrap.appendChild(el('pre', 'braid-ins-envelope', st.detail.envelope));
    }
    return wrap;
  }

  function resolveToolCallCount() {
    const tl = st.detail && st.detail.timeline;
    if (tl && Number.isFinite(tl.total_tool_calls)) return tl.total_tool_calls;
    const acts =
      (st.detail && st.detail.progress && st.detail.progress.activities) ||
      (st.job && st.job.recent_activities) ||
      [];
    return acts.length;
  }

  function renderExecutionSummary(tr) {
    const files =
      (st.detail && st.detail.workspace_delta && st.detail.workspace_delta.length) ||
      (st.detail &&
        st.detail.progress &&
        st.detail.progress.touched_files &&
        st.detail.progress.touched_files.length) ||
      0;
    const steps = resolveToolCallCount();
    const dur = formatClockDuration(st.job.elapsed_ms);
    const label = tr.insExecSummary(formatStatusWord(st.job.status, tr), dur, steps, files);

    const wrap = el('div', 'braid-exec-summary');
    const btn = el('button', 'braid-exec-summary-btn');
    btn.type = 'button';
    btn.appendChild(statusIcon(st.job.status));
    btn.appendChild(el('span', '', label));
    btn.appendChild(el('span', '', st.execExpanded ? '▴' : '▾'));
    btn.addEventListener('click', () => {
      st.execExpanded = !st.execExpanded;
      render();
    });
    wrap.appendChild(btn);

    if (st.execExpanded) {
      const box = el('div', 'braid-exec-detail');
      box.appendChild(buildLifecycleStepper(st.job, tr));
      if (steps > 0) {
        const jumpBtn = el('button', 'braid-ins-link-btn', tr.traceSummary(steps, files));
        jumpBtn.type = 'button';
        jumpBtn.addEventListener('click', () => {
          st.activeTab = 'trace';
          render();
        });
        box.appendChild(jumpBtn);
      }
      wrap.appendChild(box);
    }
    return wrap;
  }

  function renderApprovalBanner(tr) {
    const wf = (st.detail && st.detail.workflow) || (st.job && st.job.workflow) || null;
    if (!wf || wf.phase !== 'waiting_approval') return null;
    const waitingStage = (Array.isArray(wf.stages) ? wf.stages : []).find(
      (s) => s.phase === 'waiting_approval'
    );
    const stageKey = (waitingStage && waitingStage.key) || wf.waiting_stage || 'next';
    const bar = el('div', 'braid-approval-bar');
    const head = el('div', 'braid-approval-head');
    const copy = el('div', 'braid-approval-copy');
    copy.appendChild(el('div', 'braid-approval-title', tr.approvalWaitingTitle(stageKey)));
    copy.appendChild(el('div', 'braid-ins-muted', tr.approvalWaitingSub));
    head.appendChild(copy);
    if (adapter && adapter.approveWorkflowStage) {
      const btn = el(
        'button',
        'braid-ins-btn is-primary',
        st.approving ? tr.approvingStageBtn : tr.approveStageBtn
      );
      btn.type = 'button';
      btn.disabled = st.approving;
      btn.setAttribute('data-approve-stage', stageKey);
      btn.addEventListener('click', () => void handleApproveStage(stageKey));
      head.appendChild(btn);
    }
    bar.appendChild(head);

    const ev = st.detail && st.detail.workflow_approval_evidence;
    if (ev) {
      const evBox = el('div', 'braid-approval-evidence');
      evBox.setAttribute('data-approval-evidence', 'true');
      const prev = ev.previous_stage;
      if (prev) {
        evBox.appendChild(
          el('div', 'braid-approval-ev-title', tr.approvalPrevStageLabel(prev.title || prev.key))
        );
        if (Array.isArray(prev.tasks) && prev.tasks.length > 0) {
          const tList = el('div', 'braid-approval-ev-tasks');
          for (const tk of prev.tasks) {
            const tRow = el('div', 'braid-approval-ev-task');
            const tTop = el('div', 'braid-approval-ev-task-top');
            if (tk.target) tTop.appendChild(brandIcon(tk.target, 13));
            const labelBtn = el(
              tk.job_id && typeof onSelectJobId === 'function' ? 'button' : 'span',
              'braid-approval-ev-task-name braid-mono',
              `${tk.task_key}${tk.model ? ` · ${shortModelLabel(tk.model)}` : ''}`
            );
            if (tk.job_id && typeof onSelectJobId === 'function') {
              labelBtn.type = 'button';
              labelBtn.addEventListener('click', () => onSelectJobId(tk.job_id));
            }
            tTop.appendChild(labelBtn);
            tTop.appendChild(el('span', 'braid-pill-tag braid-mono', tk.status || 'done'));
            if (tk.verification) {
              const v = tk.verification;
              const isStale = v.freshness === 'stale';
              const tone = !v.ok ? 'is-fail' : isStale ? 'is-stale' : 'is-pass';
              const vTxt = !v.ok
                ? tr.verifyFailedBadge
                : isStale
                  ? tr.verifyStaleBadge
                  : tr.verifyPassedBadge;
              const vPill = el('span', `braid-verify-badge ${tone}`, vTxt);
              vPill.title = v.command || '';
              tTop.appendChild(vPill);
            }
            tRow.appendChild(tTop);
            if (tk.summary_excerpt) {
              tRow.appendChild(el('div', 'braid-approval-ev-excerpt', tk.summary_excerpt));
            }
            tList.appendChild(tRow);
          }
          evBox.appendChild(tList);
        }
        const files = Array.isArray(ev.changed_files) ? ev.changed_files : [];
        if (files.length > 0) {
          const totalFiles = Number(ev.changed_files_total) || files.length;
          const fRow = el('div', 'braid-approval-ev-files');
          fRow.appendChild(el('span', 'braid-ins-muted', tr.approvalChangedFilesLabel(totalFiles)));
          for (const fp of files.slice(0, 8)) {
            fRow.appendChild(el('span', 'braid-pill-tag braid-mono', fp));
          }
          if (totalFiles > 8) {
            fRow.appendChild(el('span', 'braid-ins-muted', `+${totalFiles - 8}`));
          }
          evBox.appendChild(fRow);
        }
      } else {
        evBox.appendChild(el('div', 'braid-ins-muted', tr.approvalNoPriorStage));
      }
      bar.appendChild(evBox);
    }
    return bar;
  }

  async function triggerHandoffTo(targetId) {
    const tr = t();
    if (!st.job || st.dispatchingAction) return;
    if (!adapter || typeof adapter.handoffJob !== 'function') {
      emitCmd(`braid handoff ${st.job.id} --to ${targetId}`);
      return;
    }
    st.dispatchingAction = true;
    render();
    try {
      const res = await adapter.handoffJob({
        id: st.job.id,
        to: targetId,
        trajectoryId: trajectoryId || undefined,
      });
      if (res && res.ok) {
        st.showRetryMenu = false;
        st.showHandoffMenu = false;
        showBraidToast(tr.handoffSentToast(targetId), 'ok');
        if (typeof onChanged === 'function') onChanged(res.job_id);
      } else {
        showBraidToast((res && res.error) || tr.diffReviewErrToast, 'error');
      }
    } catch (err) {
      showBraidToast((err && err.message) || tr.diffReviewErrToast, 'error');
    } finally {
      st.dispatchingAction = false;
      if (!st.destroyed) render();
    }
  }

  function renderVerificationBanner(tr) {
    const v = (st.detail && st.detail.verification) || (st.job && st.job.verification) || null;
    if (!v) return null;
    const freshness = (st.detail && st.detail.verification_freshness) || null;
    const isStale = freshness === 'stale';
    const tone = !v.ok ? 'is-fail' : isStale ? 'is-stale' : 'is-pass';
    const badgeText = !v.ok
      ? `${tr.verifyFailedBadge} (exit ${v.exit_code})`
      : isStale
        ? tr.verifyStaleBadge
        : tr.verifyPassedBadge;
    const box = el('div', `braid-verify-banner ${tone}`);
    box.setAttribute('data-verify-state', !v.ok ? 'fail' : isStale ? 'stale' : 'pass');
    const row = el('div', 'braid-verify-row');
    row.appendChild(el('span', `braid-verify-badge ${tone}`, badgeText));
    row.appendChild(el('code', 'braid-verify-cmd braid-mono', v.command || ''));
    if (v.duration_ms !== undefined) {
      row.appendChild(el('span', 'braid-ins-muted braid-mono', formatClockDuration(v.duration_ms)));
    }
    box.appendChild(row);
    if (v.stdout_tail) {
      const det = el('details', 'braid-verify-details');
      det.appendChild(el('summary', 'braid-ins-muted', tr.verifyLogsToggle));
      det.appendChild(el('pre', 'braid-ins-raw braid-mono', v.stdout_tail));
      box.appendChild(det);
    }
    return box;
  }

  function renderRecoveryBanner(tr, failure) {
    const status = String((st.job && st.job.status) || '');
    const isErr = status === 'error' || status === 'crashed' || status === 'attention';
    if (!isErr) return null;
    const diag = st.detail && st.detail.diagnostics;
    const rec = (diag && diag.recovery) || (failure && failure.recovery) || null;
    const isFlow = st.job.target === 'flow';
    const copy = describeRecoveryCopy({ job: st.job, rec, failure, tr });
    const box = el(
      'div',
      copy.isAttention ? 'braid-rec-banner is-attention' : 'braid-rec-banner is-error'
    );
    box.setAttribute('data-braid-recovery-tone', copy.isAttention ? 'attention' : 'error');
    const head = el('div', 'braid-rec-head');
    const top = el('div', 'braid-rec-top');
    top.appendChild(el('span', 'braid-rec-dot'));
    top.appendChild(el('strong', 'braid-rec-title', copy.title));
    head.appendChild(top);
    if (copy.desc) head.appendChild(el('div', 'braid-rec-msg', String(copy.desc)));
    box.appendChild(head);

    const actions = el('div', 'braid-rec-actions');
    const suggested = rec && rec.suggested_timeout ? String(rec.suggested_timeout) : '';
    if (isFlow) {
      const wf = (st.detail && st.detail.workflow) || st.job.workflow || null;
      if (wf && wf.phase !== 'done') {
        const resBtn = el('button', 'braid-ins-btn is-primary', tr.recContinue);
        resBtn.type = 'button';
        resBtn.addEventListener('click', () => emitCmd(`braid flow resume ${st.job.id}`));
        actions.appendChild(resBtn);
      }
      const rerunCmd =
        (rec && rec.rerun) ||
        `braid flow ${st.job.flow_specifier || st.job.model || '<flow>'} --prompt "..."`;
      const rerunBtn = el('button', 'braid-ins-btn', tr.recRetrySame);
      rerunBtn.type = 'button';
      rerunBtn.addEventListener('click', () => emitCmd(rerunCmd));
      actions.appendChild(rerunBtn);
      box.appendChild(actions);
      if (failure && !st.rawReply) {
        box.appendChild(
          renderRecoveryDiagnosticsFoot(failure, tr, Boolean(st.rawDiagOpen), () => {
            st.rawDiagOpen = !st.rawDiagOpen;
            render();
          })
        );
      }
      return box;
    }
    if (st.job.conversation_id) {
      const canDirect = Boolean(adapter && typeof adapter.continueJob === 'function');
      const contLabel = suggested ? tr.recContinueWithTimeout(suggested) : tr.recContinue;
      const contBtn = el('button', 'braid-ins-btn is-primary', contLabel);
      contBtn.type = 'button';
      contBtn.disabled = Boolean(st.dispatchingAction);
      contBtn.addEventListener('click', async () => {
        if (!canDirect) {
          emitCmd((rec && rec.continue) || buildContinueCmd(st.job));
          return;
        }
        st.dispatchingAction = true;
        render();
        try {
          const res = await adapter.continueJob({
            id: st.job.id,
            prompt: 'Continue after inspecting partial workspace changes.',
            timeout: (rec && rec.suggested_timeout) || undefined,
            trajectoryId: trajectoryId || undefined,
          });
          if (res && res.ok) {
            showBraidToast(tr.quickFollowupSentToast, 'ok');
            if (typeof onChanged === 'function') onChanged(res.job_id);
          } else {
            showBraidToast((res && res.error) || tr.diffReviewErrToast, 'error');
          }
        } catch (err) {
          showBraidToast((err && err.message) || tr.diffReviewErrToast, 'error');
        } finally {
          st.dispatchingAction = false;
          if (!st.destroyed) render();
        }
      });
      actions.appendChild(contBtn);
    }
    const canRestart = Boolean(adapter && typeof adapter.restartJob === 'function');
    const retryLabel =
      !st.job.conversation_id && suggested ? tr.recRetryWithTimeout(suggested) : tr.recRetrySame;
    const retryBtn = el('button', 'braid-ins-btn', retryLabel);
    retryBtn.type = 'button';
    retryBtn.disabled = Boolean(st.dispatchingAction);
    retryBtn.addEventListener('click', async () => {
      if (!canRestart) {
        emitCmd((rec && rec.restart) || `braid restart ${st.job.id}`);
        return;
      }
      st.dispatchingAction = true;
      render();
      try {
        const res = await adapter.restartJob({
          id: st.job.id,
          timeout: (rec && rec.suggested_timeout) || undefined,
          trajectoryId: trajectoryId || undefined,
        });
        if (res && res.ok) {
          showBraidToast(tr.directRestartSentToast, 'ok');
          if (typeof onChanged === 'function') onChanged(res.job_id);
        } else {
          showBraidToast((res && res.error) || tr.diffReviewErrToast, 'error');
        }
      } catch (err) {
        showBraidToast((err && err.message) || tr.diffReviewErrToast, 'error');
      } finally {
        st.dispatchingAction = false;
        if (!st.destroyed) render();
      }
    });
    actions.appendChild(retryBtn);

    const enabled = getEnabledAgents();
    const alts = ['agy', 'codex', 'claude', 'dsh', 'grok'].filter(
      (id) => id !== st.job.target && enabled[id] !== false
    );
    if (alts.length > 0) {
      const swBtn = el('button', 'braid-ins-btn', tr.recSwitchAgent);
      swBtn.type = 'button';
      swBtn.setAttribute('data-action', 'switch-agent');
      swBtn.addEventListener('click', () => {
        st.showRetryMenu = !st.showRetryMenu;
        render();
      });
      actions.appendChild(swBtn);
    }
    box.appendChild(actions);

    if (st.showRetryMenu && alts.length > 0) {
      const altRow = el('div', 'braid-rec-alts');
      for (const alt of alts) {
        const b = el('button', 'braid-mini-btn', `→ ${alt}`);
        b.type = 'button';
        b.disabled = Boolean(st.dispatchingAction);
        b.setAttribute('data-retry-agent', alt);
        b.addEventListener('click', () => void triggerHandoffTo(alt));
        altRow.appendChild(b);
      }
      box.appendChild(altRow);
    }
    if (failure && !st.rawReply) {
      box.appendChild(
        renderRecoveryDiagnosticsFoot(failure, tr, Boolean(st.rawDiagOpen), () => {
          st.rawDiagOpen = !st.rawDiagOpen;
          render();
        })
      );
    }
    return box;
  }

  function hasLiveStream() {
    const tl = st.detail && st.detail.timeline;
    if (!tl) return false;
    return Boolean(
      (Array.isArray(tl.items) && tl.items.length > 0) ||
      tl.streaming_text ||
      (st.detail.progress && st.detail.progress.latest_text)
    );
  }

  function renderAssistantReply(tr, { absorbedFailure = false } = {}) {
    const replyText = (st.detail && st.detail.result_text) || '';
    const box = el('div', 'braid-msg-assistant');
    const isRunning = st.job.status === 'running' || st.job.status === 'queued';

    if (st.detailLoading && !st.detail) {
      box.appendChild(el('div', 'braid-ins-muted', tr.loadingDetail));
      return box;
    }
    if (!replyText) {
      // A running job with recorded events must never sit on "waiting for output…".
      if (hasLiveStream()) {
        box.appendChild(
          renderLiveStream(st.detail.timeline, tr, isRunning, {
            openKeys: st.liveOpenKeys,
            onToggle: (key, open) => {
              if (open) st.liveOpenKeys.add(key);
              else st.liveOpenKeys.delete(key);
            },
          })
        );
        return box;
      }
      box.appendChild(el('div', 'braid-ins-muted', tr.noReplyYet));
      return box;
    }
    const failure = !st.rawReply ? parseJobFailureReply(replyText) : null;
    if (st.rawReply) {
      box.appendChild(el('pre', 'braid-ins-raw braid-mono', replyText));
    } else if (failure && absorbedFailure) {
      // Diagnostics are already folded into the single recovery banner above — avoid stacked boxes.
    } else if (failure) {
      box.appendChild(
        buildFailureCallout(failure, tr, Boolean(st.rawDiagOpen), () => {
          st.rawDiagOpen = !st.rawDiagOpen;
          render();
        })
      );
    } else {
      const mdWrap = el('div', 'braid-ins-md');
      mdWrap.appendChild(
        renderFormattedMarkdown(replyText, { copyLabel: tr.copyText, copiedLabel: tr.copiedInline })
      );
      box.appendChild(mdWrap);
    }
    if (
      st.detail &&
      (st.detail.result_truncated || st.detail.prompt_truncated) &&
      !st.detail.full
    ) {
      const bar = el('div', 'braid-ins-trunc-bar');
      bar.appendChild(el('span', 'braid-ins-muted', tr.truncatedHint));
      const fullBtn = el(
        'button',
        'braid-mini-btn',
        st.fullLoading ? tr.loadingFull : tr.loadFullBtn
      );
      fullBtn.type = 'button';
      fullBtn.disabled = st.fullLoading;
      fullBtn.addEventListener('click', () => void ensureDetail(true));
      bar.appendChild(fullBtn);
      box.appendChild(bar);
    }

    // Quiet Claude-style bottom action & token footer
    const foot = el('div', 'braid-msg-foot');
    const acts = el('div', 'braid-msg-foot-actions');
    const cpBtn = el('button', 'braid-ghost-btn', tr.copyText);
    cpBtn.type = 'button';
    cpBtn.addEventListener('click', () => {
      void copyTextSafe(replyText).then((ok) => ok && showBraidToast(tr.copiedInline, 'ok'));
    });
    acts.appendChild(cpBtn);

    const modeBtn = el('button', 'braid-ghost-btn', st.rawReply ? tr.modeRendered : tr.modeRaw);
    modeBtn.type = 'button';
    modeBtn.addEventListener('click', () => {
      st.rawReply = !st.rawReply;
      render();
    });
    acts.appendChild(modeBtn);

    const mdBtn = el('button', 'braid-ghost-btn', tr.insExportMd);
    mdBtn.type = 'button';
    mdBtn.disabled = Boolean(st.exportingMd);
    mdBtn.setAttribute('data-action', 'export-markdown');
    mdBtn.addEventListener('click', async () => {
      if (st.exportingMd) return;
      let md = '';
      if (adapter && typeof adapter.exportMarkdown === 'function') {
        st.exportingMd = true;
        render();
        try {
          const res = await adapter.exportMarkdown(st.job.id, {
            trajectoryId: trajectoryId || undefined,
            includeThread: true,
          });
          if (res && res.ok && typeof res.markdown === 'string') md = res.markdown;
        } catch {
          /* fall back to client-side redacted markdown */
        } finally {
          st.exportingMd = false;
          if (!st.destroyed) render();
        }
      }
      if (!md) md = buildJobMarkdownExport(st.job, st.detail);
      const ok = await copyTextSafe(md);
      if (ok) showBraidToast(tr.insExportMdToast || tr.copiedInline, 'ok');
    });
    acts.appendChild(mdBtn);

    if (st.job.status !== 'running') {
      const contBtn = el('button', 'braid-ghost-btn', tr.continueCopy);
      contBtn.type = 'button';
      contBtn.addEventListener('click', () => emitCmd(buildContinueCmd(st.job)));
      acts.appendChild(contBtn);

      if (st.job.target !== 'flow') {
        const enabled = getEnabledAgents();
        const alts = ['agy', 'codex', 'claude', 'dsh', 'grok'].filter(
          (id) => id !== st.job.target && enabled[id] !== false
        );
        if (alts.length > 0) {
          const hoBtn = el('button', 'braid-ghost-btn', `${tr.handoffBtn} ▾`);
          hoBtn.type = 'button';
          hoBtn.setAttribute('data-action', 'toggle-handoff');
          hoBtn.addEventListener('click', () => {
            st.showHandoffMenu = !st.showHandoffMenu;
            render();
          });
          acts.appendChild(hoBtn);
        }
      }
    }
    foot.appendChild(acts);

    const meta = el('div', 'braid-msg-foot-meta braid-mono');
    const usage = extractUsageSummary(st.job);
    if (usage) {
      const total = (Number(usage.input) || 0) + (Number(usage.output) || 0);
      if (total > 0) meta.appendChild(el('span', '', `${formatNumberCompact(total)} tok`));
    }
    if (st.job.finished_at || st.job.started_at) {
      meta.appendChild(el('span', '', formatTimeTag(st.job.finished_at || st.job.started_at, tr)));
    }
    foot.appendChild(meta);
    box.appendChild(foot);

    if (st.showHandoffMenu && st.job.status !== 'running' && st.job.target !== 'flow') {
      const enabled = getEnabledAgents();
      const alts = ['agy', 'codex', 'claude', 'dsh', 'grok'].filter(
        (id) => id !== st.job.target && enabled[id] !== false
      );
      if (alts.length > 0) {
        const hoRow = el('div', 'braid-rec-alts');
        for (const alt of alts) {
          const b = el('button', 'braid-mini-btn', `→ ${alt}`);
          b.type = 'button';
          b.disabled = Boolean(st.dispatchingAction);
          b.setAttribute('data-handoff-agent', alt);
          b.addEventListener('click', () => void triggerHandoffTo(alt));
          hoRow.appendChild(b);
        }
        box.appendChild(hoRow);
      }
    }
    return box;
  }

  function renderSplitView(tr) {
    const split = el('div', 'braid-ins-split');
    const left = el('section', 'braid-ins-split-col');
    const lHdr = el('div', 'braid-ins-sec-hdr');
    lHdr.appendChild(el('span', '', tr.queryLabel));
    left.appendChild(lHdr);
    left.appendChild(renderUserPromptBubble(tr));
    split.appendChild(left);

    const right = el('section', 'braid-ins-split-col');
    const rHdr = el('div', 'braid-ins-sec-hdr');
    rHdr.appendChild(
      el('span', '', `${st.job.target} · ${shortModelLabel(st.job.model, st.job.effort)}`)
    );
    right.appendChild(rHdr);
    right.appendChild(renderAssistantReply(tr));
    split.appendChild(right);
    return split;
  }

  function renderQuickFollowupBar(tr) {
    if (
      !st.job ||
      st.job.target === 'flow' ||
      st.job.status === 'running' ||
      !st.job.conversation_id ||
      !adapter ||
      typeof adapter.continueJob !== 'function'
    ) {
      return null;
    }
    const wrap = el('div', 'braid-followup-wrap');
    const curStamp = jobContentStamp(st.job);
    const followupStale = Boolean(
      String(st.followupDraft || '').trim() &&
      st.followupDraftStamp &&
      curStamp &&
      st.followupDraftStamp !== curStamp
    );
    if (followupStale) {
      const sBar = el('div', 'braid-followup-stale');
      sBar.setAttribute('data-followup-draft-stale', 'true');
      sBar.appendChild(el('span', '', tr.followupDraftStaleNotice));
      const clr = el('button', 'braid-mini-btn', tr.diffClearCommentsBtn);
      clr.type = 'button';
      clr.addEventListener('click', () => {
        st.followupDraft = '';
        st.followupDraftStamp = '';
        if (st.job && st.job.id) {
          saveJobDraft(st.job.id, { followupDraft: '', followupDraftStamp: '' });
        }
        render();
      });
      sBar.appendChild(clr);
      wrap.appendChild(sBar);
    }
    const bar = el('div', 'braid-followup-bar');
    const ta = el('textarea', 'braid-followup-input');
    ta.rows = 1;
    ta.placeholder = tr.quickFollowupPlaceholder;
    ta.value = st.followupDraft || '';
    const sendFollowup = async () => {
      const prompt = String(st.followupDraft || '').trim();
      if (!prompt || st.dispatchingAction) return;
      const targetJobId = st.job.id;
      st.dispatchingAction = true;
      render();
      try {
        const res = await adapter.continueJob({
          id: targetJobId,
          prompt,
          trajectoryId: trajectoryId || undefined,
        });
        if (res && res.ok) {
          saveJobDraft(targetJobId, { followupDraft: '', followupDraftStamp: '' });
          if (!st.destroyed && st.job && st.job.id === targetJobId) {
            st.followupDraft = '';
            st.followupDraftStamp = '';
          }
          showBraidToast(tr.quickFollowupSentToast, 'ok');
          if (typeof onChanged === 'function') onChanged(res.job_id);
        } else {
          showBraidToast((res && res.error) || tr.diffReviewErrToast, 'error');
        }
      } catch (err) {
        showBraidToast((err && err.message) || tr.diffReviewErrToast, 'error');
      } finally {
        st.dispatchingAction = false;
        if (!st.destroyed && st.job && st.job.id === targetJobId) render();
      }
    };
    ta.addEventListener('input', (ev) => {
      st.followupDraft = (ev && ev.target && ev.target.value) || '';
      if (st.followupDraft.trim() && !st.followupDraftStamp) {
        st.followupDraftStamp = curStamp;
      } else if (!st.followupDraft.trim()) {
        st.followupDraftStamp = '';
      }
      if (st.job && st.job.id) {
        saveJobDraft(st.job.id, {
          followupDraft: st.followupDraft,
          followupDraftStamp: st.followupDraftStamp,
        });
      }
    });
    ta.addEventListener('keydown', (ev) => {
      if ((ev.ctrlKey || ev.metaKey) && ev.key === 'Enter') {
        ev.preventDefault?.();
        void sendFollowup();
      }
    });
    const btn = el('button', 'braid-ins-btn is-primary', tr.quickFollowupSendBtn);
    btn.type = 'button';
    btn.disabled = Boolean(st.dispatchingAction);
    btn.setAttribute('data-action', 'quick-followup');
    btn.addEventListener('click', () => void sendFollowup());
    bar.appendChild(ta);
    bar.appendChild(btn);
    wrap.appendChild(bar);
    return wrap;
  }

  function renderDiffTab(tr) {
    return renderInteractiveDiffTab({
      st,
      tr,
      adapter,
      trajectoryId,
      root,
      render,
      emitCmd,
      onContinueLaunched: (newJobId) => {
        if (typeof onChanged === 'function') onChanged(newJobId);
      },
    });
  }

  function renderTraceTab(tr) {
    const wrap = el('div', 'braid-ins-trace');
    const timelineItems = resolveTimelineItems(st.detail);
    if (timelineItems.length > 0) {
      // Full normalized timeline (thinking + intermediate text + all tool calls) beats the
      // 5-activity progress.json cap.
      timelineItems.forEach((item, idx) => {
        if (item.kind === 'thinking') {
          wrap.appendChild(
            renderLiveThinkingBlock(item, tr, `tt${idx}`, st.liveOpenKeys, (key, open) => {
              if (open) st.liveOpenKeys.add(key);
              else st.liveOpenKeys.delete(key);
            })
          );
        } else if (item.kind === 'tool') wrap.appendChild(renderLiveToolRow(item, tr));
        else if (item.kind === 'text') {
          wrap.appendChild(el('div', 'braid-trace-row is-step', item.text || ''));
        } else if (item.kind === 'error') {
          wrap.appendChild(el('div', 'braid-live-error', item.text || ''));
        }
      });
      appendLogTail(wrap, tr);
      return wrap;
    }
    const acts =
      (st.detail && st.detail.progress && st.detail.progress.activities) ||
      (st.job && st.job.recent_activities) ||
      [];
    const entries = groupActivitiesForTimeline(acts);
    if (entries.length === 0) {
      wrap.appendChild(el('div', 'braid-ins-muted', tr.insTraceEmpty));
    } else {
      entries.forEach((entry, idx) => {
        if (entry.kind === 'burst') {
          const open = st.expandedBursts.has(idx);
          const card = el('div', 'braid-trace-burst');
          const hdr = el('button', 'braid-trace-burst-hdr');
          hdr.type = 'button';
          hdr.appendChild(el('span', 'braid-diff-chev', open ? '▾' : '▸'));
          const text = el('div', 'braid-trace-burst-text');
          text.appendChild(el('strong', '', tr.insBurstLabel(entry.items.length)));
          text.appendChild(el('span', 'braid-ins-muted', tr.insBurstSub(entry.items.length)));
          hdr.appendChild(text);
          hdr.addEventListener('click', () => {
            if (st.expandedBursts.has(idx)) st.expandedBursts.delete(idx);
            else st.expandedBursts.add(idx);
            render();
          });
          card.appendChild(hdr);
          if (open) {
            const list = el('div', 'braid-trace-burst-list');
            for (const sub of entry.items) {
              list.appendChild(el('div', 'braid-trace-sub-row braid-mono', sub.label));
            }
            card.appendChild(list);
          }
          wrap.appendChild(card);
        } else {
          const row = el('div', `braid-trace-row is-${entry.category}`);
          row.appendChild(el('span', `braid-trace-tag is-${entry.category}`, entry.category));
          row.appendChild(el('span', 'braid-trace-lbl braid-mono', entry.label));
          wrap.appendChild(row);
        }
      });
    }
    appendLogTail(wrap, tr);
    return wrap;
  }

  function appendLogTail(wrap, tr) {
    if (st.detail && st.detail.log_tail) {
      const det = el('details', 'braid-ins-log-details');
      det.appendChild(el('summary', 'braid-ins-log-summary', tr.insLogTailTitle));
      det.appendChild(el('pre', 'braid-ins-raw braid-mono', st.detail.log_tail));
      wrap.appendChild(det);
    }
  }

  function renderFlowWaterfallTab(tr) {
    const wrap = el('div', 'braid-wf');
    const approval = renderApprovalBanner(tr);
    if (approval) wrap.appendChild(approval);
    const trace = st.detail && st.detail.flow_trace;
    const wf = (st.detail && st.detail.workflow) || (st.job && st.job.workflow) || null;
    if ((!trace || !Array.isArray(trace.steps) || trace.steps.length === 0) && !wf) {
      wrap.appendChild(el('div', 'braid-ins-muted', tr.insTraceEmpty));
      return wrap;
    }
    if (wf && Array.isArray(wf.stages) && wf.stages.length > 0) {
      const stageList = el('div', 'braid-wf-stages');
      const tasksMap = (wf.tasks && typeof wf.tasks === 'object' ? wf.tasks : {}) || {};
      for (const stage of wf.stages) {
        const sCard = el('div', `braid-wf-stage-card is-${stage.phase || 'pending'}`);
        const sHead = el('div', 'braid-wf-stage-head');
        sHead.appendChild(el('strong', '', stage.title || stage.key));
        sHead.appendChild(el('span', 'braid-pill-tag braid-mono', stage.phase || 'pending'));
        if (stage.requires_approval || stage.require_approval) {
          sHead.appendChild(
            el('span', 'braid-pill-tag', stage.approved_at ? '✓ approved' : '⏸ approval gate')
          );
        }
        sCard.appendChild(sHead);
        const taskEntries = Object.entries(tasksMap).filter(
          ([slot]) => slot.startsWith(`${stage.key}/`) || slot.startsWith(`${stage.key}:`)
        );
        if (taskEntries.length > 0) {
          const tList = el('div', 'braid-wf-task-list');
          for (const [slot, tInfo] of taskEntries) {
            const tKey = slot.slice(stage.key.length + 1);
            const tRow = el('div', `braid-wf-task-row${tInfo.job_id ? ' is-clickable' : ''}`);
            if (tInfo.target) tRow.appendChild(brandIcon(tInfo.target, 14));
            tRow.appendChild(el('span', 'braid-wf-stage', tKey));
            tRow.appendChild(el('span', 'braid-pill-tag braid-mono', tInfo.phase || 'pending'));
            if (tInfo.error) tRow.appendChild(el('span', 'braid-ins-muted', String(tInfo.error)));
            if (tInfo.job_id && typeof onSelectJobId === 'function') {
              tRow.addEventListener('click', () => onSelectJobId(tInfo.job_id));
            }
            tList.appendChild(tRow);
          }
          sCard.appendChild(tList);
        }
        stageList.appendChild(sCard);
      }
      wrap.appendChild(stageList);
    }
    if (trace && Array.isArray(trace.steps) && trace.steps.length > 0) {
      const hdr = el('div', 'braid-wf-hdr');
      hdr.appendChild(el('strong', '', `${tr.flowTabWaterfall} · ${trace.flow_name || 'flow'}`));
      hdr.appendChild(
        el(
          'span',
          'braid-ins-muted braid-mono',
          tr.flowTotalTime(formatClockDuration(trace.total_ms))
        )
      );
      wrap.appendChild(hdr);
      const total = Math.max(1, Number(trace.total_ms) || 1);
      for (const step of trace.steps) {
        const row = el('div', `braid-wf-row${step.job_id ? ' is-clickable' : ''}`);
        const meta = el('div', 'braid-wf-meta');
        if (step.target) meta.appendChild(brandIcon(step.target, 14));
        meta.appendChild(el('span', 'braid-wf-stage', step.stage || 'step'));
        if (step.role) meta.appendChild(el('span', 'braid-ins-muted', step.role));
        row.appendChild(meta);

        const track = el('div', 'braid-wf-track');
        const leftPct = Math.min(96, Math.max(0, ((Number(step.offset_ms) || 0) / total) * 100));
        const widthPct = Math.min(
          100 - leftPct,
          Math.max(2, ((Number(step.duration_ms) || 0) / total) * 100)
        );
        const stCls =
          step.status === 'done' ? 'is-ok' : step.status === 'running' ? 'is-run' : 'is-err';
        const bar = el('div', `braid-wf-bar ${stCls}`);
        bar.style.left = `${leftPct.toFixed(1)}%`;
        bar.style.width = `${widthPct.toFixed(1)}%`;
        track.appendChild(bar);
        row.appendChild(track);
        row.appendChild(
          el('span', 'braid-wf-dur braid-mono', formatClockDuration(step.duration_ms))
        );
        if (step.job_id && typeof onSelectJobId === 'function') {
          row.addEventListener('click', () => onSelectJobId(step.job_id));
        }
        wrap.appendChild(row);
      }
    }
    return wrap;
  }

  function renderMetaAside(tr) {
    const aside = el('aside', 'braid-ins-aside');
    aside.hidden = !st.asideOpen;
    const card = el('div', 'braid-ins-meta-card');
    card.appendChild(el('div', 'braid-ins-aside-title', tr.insMetaTitle));
    const table = el('div', 'braid-ins-kv-list');
    const addKv = (k, v, mono, onClick) => {
      if (v === undefined || v === null || v === '') return null;
      const row = el('div', 'braid-ins-kv');
      row.appendChild(el('span', 'braid-ins-k', k));
      const valNode = el(onClick ? 'button' : 'span', `braid-ins-v${mono ? ' braid-mono' : ''}`, v);
      if (mono) valNode.title = String(v);
      if (onClick) {
        valNode.type = 'button';
        valNode.classList.add('is-clickable');
        valNode.addEventListener('click', onClick);
      }
      row.appendChild(valNode);
      table.appendChild(row);
      return valNode;
    };

    const parentName = getParentTitle(st.job);
    if (parentName) addKv(tr.insParentSession, parentName, false);
    addKv(
      tr.insMetaRepo,
      formatWorkspaceLabel(st.job.workspace_root || (st.detail && st.detail.workspace)),
      true
    );
    addKv(tr.insMetaBranch, st.job.branch, true);
    if (st.job.worktree_path) {
      addKv(
        'Worktree',
        st.job.worktree_branch || st.job.worktree_name || st.job.worktree_path,
        true
      );
    }
    addKv(tr.insMetaModel, shortModelLabel(st.job.model, st.job.effort), true);
    addKv(tr.insMetaMode, st.job.readonly ? tr.readOnly : st.job.permissions || 'unrestricted');
    const turns =
      st.detail && Array.isArray(st.detail.thread_job_ids) ? st.detail.thread_job_ids.length : 1;
    if (turns > 1) addKv(tr.insMetaTurns, tr.threadBadge(turns));
    if (st.job.handed_off_from) {
      const hoMeta = st.detail && st.detail.handed_off_from_meta;
      const hoLabel =
        hoMeta && hoMeta.target
          ? `${hoMeta.target} · ${st.job.handed_off_from}`
          : st.job.handed_off_from;
      addKv(
        tr.insMetaHandedOffFrom,
        hoLabel,
        true,
        typeof onSelectJobId === 'function' ? () => onSelectJobId(st.job.handed_off_from) : null
      );
    }
    addKv(tr.insMetaDuration, formatClockDuration(st.job.elapsed_ms), true);
    addKv(tr.insMetaJobId, st.job.id, true, () => {
      void copyTextSafe(st.job.id).then((ok) => ok && showBraidToast(tr.copiedInline, 'ok'));
    });
    if (st.job.conversation_id) {
      const sid = String(st.job.conversation_id);
      const sNode = addKv(tr.insMetaSession, sid, true, () => {
        void copyTextSafe(sid).then((ok) => ok && showBraidToast(tr.copiedInline, 'ok'));
      });
      if (sNode) sNode.setAttribute('data-copy-session', 'true');
    }
    card.appendChild(table);
    if (
      st.job.worktree_path &&
      st.job.status !== 'running' &&
      adapter &&
      typeof adapter.cleanupWorktree === 'function'
    ) {
      const wtBtn = el('button', 'braid-ins-btn', tr.wtCleanupBtn);
      wtBtn.type = 'button';
      wtBtn.setAttribute('data-action', 'cleanup-worktree');
      wtBtn.addEventListener('click', async () => {
        const cleanup = (force) =>
          adapter.cleanupWorktree({
            path: st.job.worktree_path,
            trajectoryId: trajectoryId || undefined,
            force: Boolean(force),
          });
        try {
          let res = await cleanup(false);
          if (res && !res.ok && res.dirty) {
            const count = res.dirty_count || 0;
            const confirmFn =
              typeof globalThis.confirm === 'function' ? globalThis.confirm.bind(globalThis) : null;
            if (!confirmFn || !confirmFn(tr.wtForceConfirm(count))) return;
            res = await cleanup(true);
          }
          if (res && res.ok) {
            showBraidToast(tr.wtCleanedToast, 'ok');
            if (typeof onChanged === 'function') onChanged();
          } else {
            showBraidToast((res && res.error) || tr.diffReviewErrToast, 'error');
          }
        } catch (err) {
          showBraidToast((err && err.message) || tr.diffReviewErrToast, 'error');
        }
      });
      card.appendChild(wtBtn);
    }
    aside.appendChild(card);

    const steps = resolveToolCallCount();
    const usage = extractUsageSummary(st.job);
    if (usage || steps > 0) {
      const uCard = el('div', 'braid-ins-meta-card');
      uCard.appendChild(el('div', 'braid-ins-aside-title', tr.insUsageTitle));
      const uList = el('div', 'braid-ins-kv-list');
      const addU = (k, v) => {
        const r = el('div', 'braid-ins-kv');
        r.appendChild(el('span', 'braid-ins-k', k));
        r.appendChild(el('span', 'braid-ins-v braid-mono', v));
        uList.appendChild(r);
      };
      if (steps > 0) addU(tr.insUsageSteps, String(steps));
      if (usage && usage.input !== null) addU(tr.insUsageIn, formatNumberCompact(usage.input));
      if (usage && usage.output !== null) addU(tr.insUsageOut, formatNumberCompact(usage.output));
      if (usage && usage.cached !== null) addU(tr.insUsageCache, formatNumberCompact(usage.cached));
      uCard.appendChild(uList);
      aside.appendChild(uCard);
    }

    const touched =
      (st.detail && st.detail.workspace_delta && st.detail.workspace_delta.length > 0
        ? st.detail.workspace_delta
        : st.detail && st.detail.progress && st.detail.progress.touched_files) ||
      (st.job && st.job.touched_files) ||
      [];
    if (touched.length > 0) {
      const fCard = el('div', 'braid-ins-meta-card');
      fCard.appendChild(
        el('div', 'braid-ins-aside-title', `${tr.insFilesTitle} (${touched.length})`)
      );
      const fList = el('div', 'braid-ins-touched-list');
      for (const fp of touched.slice(0, 12)) {
        fList.appendChild(el('div', 'braid-ins-touched-item braid-mono', String(fp)));
      }
      fCard.appendChild(fList);
      if (adapter && adapter.fetchDiff) {
        const diffBtn = el('button', 'braid-ins-link-btn', tr.insViewDiffBtn);
        diffBtn.type = 'button';
        diffBtn.addEventListener('click', () => {
          st.activeTab = 'diff';
          void ensureDiff();
          render();
        });
        fCard.appendChild(diffBtn);
      }
      aside.appendChild(fCard);
    }
    return aside;
  }

  function render(opts) {
    if (st.destroyed) return;
    // Only background refreshes may defer: user-initiated renders must land immediately or the
    // diff filter / Ctrl+Enter follow-up would keep showing stale state while focused.
    if (opts && opts.deferIfTyping && hasActiveInput()) {
      renderDeferred = true;
      return;
    }
    renderDeferred = false;
    renderNow();
  }

  function renderNow() {
    if (st.destroyed) return;
    const prevScroll = mainScrollEl ? mainScrollEl.scrollTop : 0;
    const tr = t();
    root.textContent = '';

    if (!st.job) {
      const empty = el('div', 'braid-ins-empty');
      empty.appendChild(svgNode(PIXEL_BRAID_SVG));
      empty.appendChild(el('div', 'braid-ins-muted', tr.wbSelectHint));
      root.appendChild(empty);
      return;
    }

    // Single-line Claude Top Bar
    const topbar = el('header', 'braid-ins-topbar');
    const topLeft = el('div', 'braid-ins-top-left');
    if (typeof onToggleSidebar === 'function' && getSidebarCollapsed()) {
      const reopenBtn = el('button', 'braid-ins-icon-btn');
      reopenBtn.type = 'button';
      reopenBtn.title = tr.wbToggleSidebarTip;
      reopenBtn.appendChild(svgNode(SIDEBAR_LEFT_GLYPH_SVG));
      reopenBtn.addEventListener('click', () => onToggleSidebar());
      topLeft.appendChild(reopenBtn);
    }
    const parentName = getParentTitle(st.job) || st.job.prompt_preview || st.job.id;
    const sessLbl = el('span', 'braid-ins-crumb-session', parentName);
    sessLbl.title = parentName;
    topLeft.appendChild(sessLbl);
    topLeft.appendChild(el('span', 'braid-ins-crumb-sep', '›'));
    const agentCrumb = el('span', 'braid-ins-crumb-agent');
    agentCrumb.appendChild(brandIcon(st.job.target, 14));
    agentCrumb.appendChild(
      el('span', '', `${st.job.target} · ${shortModelLabel(st.job.model, st.job.effort)}`)
    );
    topLeft.appendChild(agentCrumb);
    if (st.job.readonly) topLeft.appendChild(el('span', 'braid-pill-tag', tr.readOnly));
    if (st.job.handed_off_from) {
      const hoMeta = st.detail && st.detail.handed_off_from_meta;
      const hoTag = el(
        typeof onSelectJobId === 'function' ? 'button' : 'span',
        'braid-pill-tag braid-handoff-pill',
        tr.handoffFromBadge(hoMeta && hoMeta.target)
      );
      hoTag.setAttribute('data-handed-off-from', st.job.handed_off_from);
      hoTag.title = st.job.handed_off_from;
      if (typeof onSelectJobId === 'function') {
        hoTag.type = 'button';
        hoTag.addEventListener('click', () => onSelectJobId(st.job.handed_off_from));
      }
      topLeft.appendChild(hoTag);
    }
    if (st.job.archived_at) topLeft.appendChild(el('span', 'braid-pill-tag', tr.archivedBadge));
    topbar.appendChild(topLeft);

    const topRight = el('div', 'braid-ins-top-right');
    const tabs = el('nav', 'braid-ins-tabs');
    const hasFlow = Boolean(
      st.job.target === 'flow' ||
      (st.detail && st.detail.flow_trace) ||
      (st.detail && st.detail.workflow) ||
      st.job.workflow
    );
    const tabDefs = [
      { id: 'conversation', label: tr.insTabConversation },
      { id: 'diff', label: tr.insTabDiff },
      { id: 'trace', label: tr.insTabTrace },
    ];
    if (hasFlow) tabDefs.push({ id: 'flow', label: tr.flowTabWaterfall });
    for (const def of tabDefs) {
      const btn = el(
        'button',
        `braid-ins-tab${st.activeTab === def.id ? ' is-active' : ''}`,
        def.label
      );
      btn.type = 'button';
      btn.setAttribute('data-ins-tab', def.id);
      btn.addEventListener('click', () => {
        st.activeTab = def.id;
        if (def.id === 'diff') void ensureDiff();
        render();
      });
      tabs.appendChild(btn);
    }
    topRight.appendChild(tabs);

    const tools = el('div', 'braid-ins-top-tools');
    const splitBtn = el(
      'button',
      `braid-ins-icon-btn${st.activeTab === 'split' ? ' is-active' : ''}`
    );
    splitBtn.type = 'button';
    splitBtn.title = tr.insSplitToggle;
    splitBtn.setAttribute('data-ins-tab', 'split');
    splitBtn.appendChild(svgNode(SPLIT_GLYPH_SVG));
    splitBtn.addEventListener('click', () => {
      st.activeTab = st.activeTab === 'split' ? 'conversation' : 'split';
      render();
    });
    tools.appendChild(splitBtn);

    if (st.job.status === 'running' && adapter && adapter.cancelJob) {
      const cancelBtn = el(
        'button',
        'braid-ins-btn is-danger',
        st.canceling ? tr.cancelingBtn : tr.cancelBtn
      );
      cancelBtn.type = 'button';
      cancelBtn.disabled = st.canceling;
      cancelBtn.addEventListener('click', async () => {
        st.canceling = true;
        render();
        try {
          await adapter.cancelJob(st.job.id, { trajectoryId: trajectoryId || undefined });
          if (typeof onChanged === 'function') onChanged();
        } catch (err) {
          showBraidToast((err && err.message) || tr.diffReviewErrToast, 'error');
        } finally {
          st.canceling = false;
          if (!st.destroyed) render();
        }
      });
      tools.appendChild(cancelBtn);
    }

    if (adapter && adapter.archiveJobs && st.job.status !== 'running') {
      const archBtn = el('button', `braid-ins-icon-btn${st.job.archived_at ? ' is-active' : ''}`);
      archBtn.type = 'button';
      archBtn.title = st.job.archived_at ? tr.unarchiveBtn : tr.archiveBtn;
      archBtn.setAttribute('data-action', 'archive-job');
      archBtn.appendChild(svgNode(ARCHIVE_GLYPH_SVG));
      archBtn.addEventListener('click', () => void handleArchiveToggle());
      tools.appendChild(archBtn);
    }

    if (adapter && adapter.deleteJobs) {
      const delBtn = el(
        'button',
        st.deleteConfirm ? 'braid-ins-btn is-danger' : 'braid-ins-icon-btn',
        st.deleteConfirm ? tr.deleteConfirmInline : ''
      );
      delBtn.type = 'button';
      delBtn.title = tr.deleteTip;
      if (!st.deleteConfirm) delBtn.appendChild(svgNode(TRASH_GLYPH_SVG));
      delBtn.addEventListener('click', async () => {
        try {
          if (!st.deleteConfirm) {
            st.deleteConfirm = true;
            st.deleteTimer = setTimeout(() => {
              st.deleteConfirm = false;
              st.deleteTimer = null;
              if (!st.destroyed) render();
            }, DELETE_CONFIRM_MS);
            render();
            return;
          }
          clearDelTimer();
          const targetJobId = st.job.id;
          const res = await adapter.deleteJobs({
            ids: [targetJobId],
            trajectoryId: trajectoryId || undefined,
            cancelRunning: st.job.status === 'running',
          });
          if (res && res.ok) {
            showBraidToast(`${tr.deleteBtn} ✓`, 'ok');
            if (typeof onDeleted === 'function') onDeleted(targetJobId);
          }
        } catch (err) {
          showBraidToast((err && err.message) || tr.diffReviewErrToast, 'error');
        }
      });
      tools.appendChild(delBtn);
    }

    const asideBtn = el('button', `braid-ins-icon-btn${st.asideOpen ? ' is-active' : ''}`);
    asideBtn.type = 'button';
    asideBtn.title = tr.insToggleAsideTip;
    asideBtn.setAttribute('data-action', 'toggle-aside');
    asideBtn.appendChild(svgNode(PANEL_RIGHT_GLYPH_SVG));
    asideBtn.addEventListener('click', () => {
      st.asideOpen = !st.asideOpen;
      render();
    });
    tools.appendChild(asideBtn);

    if (typeof onClose === 'function') {
      const closeBtn = el('button', 'braid-ins-icon-btn');
      closeBtn.type = 'button';
      closeBtn.title = 'Close (Esc)';
      closeBtn.appendChild(svgNode(CLOSE_GLYPH_SVG));
      closeBtn.addEventListener('click', () => onClose());
      tools.appendChild(closeBtn);
    }
    topRight.appendChild(tools);
    topbar.appendChild(topRight);
    root.appendChild(topbar);

    const grid = el('div', 'braid-ins-grid');
    const main = el('div', 'braid-ins-main');
    mainScrollEl = main;
    const isWide = st.activeTab === 'split' || st.activeTab === 'diff' || st.activeTab === 'flow';
    const stream = el('div', `braid-ins-stream${isWide ? ' is-wide' : ''}`);

    if (st.activeTab === 'conversation') {
      const turnBar = renderTurnStrip(tr);
      if (turnBar) stream.appendChild(turnBar);
      stream.appendChild(renderUserPromptBubble(tr));
      stream.appendChild(renderExecutionSummary(tr));
      const verBox = renderVerificationBanner(tr);
      if (verBox) stream.appendChild(verBox);
      const approval = renderApprovalBanner(tr);
      if (approval) stream.appendChild(approval);
      const replyText = (st.detail && st.detail.result_text) || '';
      const parsedFailure = !st.rawReply ? parseJobFailureReply(replyText) : null;
      const rec = renderRecoveryBanner(tr, parsedFailure);
      if (rec) stream.appendChild(rec);
      stream.appendChild(
        renderAssistantReply(tr, { absorbedFailure: Boolean(rec && parsedFailure) })
      );
      const followup = renderQuickFollowupBar(tr);
      if (followup) stream.appendChild(followup);
    } else if (st.activeTab === 'split') {
      stream.appendChild(renderSplitView(tr));
    } else if (st.activeTab === 'diff') {
      stream.appendChild(renderDiffTab(tr));
    } else if (st.activeTab === 'flow') {
      stream.appendChild(renderFlowWaterfallTab(tr));
    } else {
      stream.appendChild(renderTraceTab(tr));
    }
    main.appendChild(stream);
    grid.appendChild(main);
    grid.appendChild(renderMetaAside(tr));
    root.appendChild(grid);
    if (prevScroll > 0) main.scrollTop = prevScroll;
  }

  const visibilityMonitor = createVisibilityMonitor(container, onInspectorVis);

  function isDocVisible() {
    if (st.destroyed) return false;
    return visibilityMonitor.isVisible();
  }

  // While a job runs, re-fetch detail so the events.jsonl timeline streams in live. Pause
  // polling while hidden so background tabs stay quiet, and resume immediately on visibility.
  function startLivePoll() {
    stopLivePoll();
    if (!isDocVisible() || !st.job) return;
    const status = String(st.job.status || '');
    if (status !== 'running' && status !== 'queued') return;
    st.liveTimer = setTimeout(() => {
      st.liveTimer = null;
      if (!isDocVisible() || !st.job) return;
      // ensureDetail skips on an unchanged stamp; clear it so the poll really re-fetches.
      st.detailStamp = '';
      void ensureDetail(false, true).finally(() => startLivePoll());
    }, LIVE_DETAIL_POLL_MS);
  }

  function stopLivePoll() {
    if (st.liveTimer) {
      clearTimeout(st.liveTimer);
      st.liveTimer = null;
    }
    if (st.sseDetailTimer) {
      clearTimeout(st.sseDetailTimer);
      st.sseDetailTimer = null;
    }
  }

  function onInspectorVis(visible) {
    if (st.destroyed) return;
    if (visible === false) {
      stopLivePoll();
    } else if (st.job) {
      const status = String(st.job.status || '');
      if (status === 'running' || status === 'queued') {
        st.detailStamp = '';
        void ensureDetail(false, true).finally(() => startLivePoll());
      }
    }
  }

  function hydrateJobDraft(jobId) {
    const saved = jobId ? loadJobDraft(jobId) : null;
    st.diffComments =
      saved && Array.isArray(saved.diffComments) ? saved.diffComments.map((c) => ({ ...c })) : [];
    st.activeCommentKey = (saved && saved.activeCommentKey) || null;
    st.activeCommentDraft = (saved && saved.activeCommentDraft) || '';
    st.diffDraftSignature = (saved && saved.diffDraftSignature) || '';
    st.diffDraftBaseHead = (saved && saved.diffDraftBaseHead) || '';
    st.followupDraft = (saved && saved.followupDraft) || '';
    st.followupDraftStamp = (saved && saved.followupDraftStamp) || '';
  }

  function flushJobDraft(jobId) {
    if (!jobId) return;
    saveJobDraft(
      jobId,
      {
        diffComments: st.diffComments,
        activeCommentKey: st.activeCommentKey,
        activeCommentDraft: st.activeCommentDraft,
        diffDraftSignature: st.diffDraftSignature,
        diffDraftBaseHead: st.diffDraftBaseHead,
        followupDraft: st.followupDraft,
        followupDraftStamp: st.followupDraftStamp,
      },
      true
    );
  }

  function scheduleThrottledSseDetailRefresh() {
    if (!isDocVisible() || !st.job) return;
    const now = Date.now();
    const wait = Math.max(0, SSE_DETAIL_THROTTLE_MS - (now - st.lastSseDetailAt));
    if (st.sseDetailTimer) return;
    st.sseDetailTimer = setTimeout(() => {
      st.sseDetailTimer = null;
      if (!isDocVisible() || !st.job) return;
      st.lastSseDetailAt = Date.now();
      st.detailStamp = '';
      void ensureDetail(false, true);
      if (st.activeTab === 'diff') {
        st.diffStamp = '';
        void ensureDiff(true);
      }
    }, wait);
  }

  return {
    setJob(job, initialTab) {
      const prevId = st.job && st.job.id;
      const nextId = job && job.id;
      const prevStamp = jobContentStamp(st.job);
      if (prevId && prevId !== nextId) flushJobDraft(prevId);
      st.job = job || null;
      const nextStamp = jobContentStamp(st.job);
      if (initialTab) st.activeTab = initialTab;
      if (prevId !== nextId) {
        clearDelTimer();
        mainScrollEl = null;
        if (!initialTab) st.activeTab = 'conversation';
        st.detail = null;
        st.detailJobId = null;
        st.detailStamp = '';
        st.diff = null;
        st.diffJobId = null;
        st.diffStamp = '';
        st.rawReply = false;
        st.rawDiagOpen = false;
        st.showEnvelope = false;
        st.promptExpanded = false;
        st.showRetryMenu = false;
        st.showHandoffMenu = false;
        st.execExpanded = false;
        st.expandedBursts.clear();
        st.collapsedDiffFiles.clear();
        st.diffFilterQuery = '';
        st.liveOpenKeys.clear();
        hydrateJobDraft(nextId);
      }
      // Board refreshes re-send the same job every few hundred ms; only rebuild when it changed.
      const changed = prevId !== nextId || nextStamp !== prevStamp;
      if (changed || initialTab) render({ deferIfTyping: prevId === nextId });
      if (st.job) {
        const silent = prevId === nextId && Boolean(st.detail);
        if (changed || !st.detail) {
          void ensureDetail(false, silent);
          if (st.activeTab === 'diff') void ensureDiff(prevId === nextId && Boolean(st.diff));
        }
        startLivePoll();
      } else {
        stopLivePoll();
      }
    },
    notifyBoardEvent(payload) {
      if (!isDocVisible() || !st.job) return;
      const ids = Array.isArray(payload && payload.jobIds) ? payload.jobIds : [];
      const evJobId = payload && typeof payload.jobId === 'string' ? payload.jobId : '';
      if (ids.length > 0) {
        if (st.job.target !== 'flow' && !ids.includes(st.job.id)) return;
      } else if (evJobId && evJobId !== st.job.id && st.job.target !== 'flow') return;
      scheduleThrottledSseDetailRefresh();
    },
    refresh() {
      if (st.job) {
        // Keep detailJobId: clearing the stamp already forces the refetch, and the id is what lets
        // ensureDetail() keep serving the full reply the user loaded.
        st.detailStamp = '';
        st.diffStamp = '';
        void ensureDetail(false, true);
        if (st.activeTab === 'diff') void ensureDiff(true);
      }
      render({ deferIfTyping: true });
    },
    closeAside() {
      if (st.asideOpen) {
        st.asideOpen = false;
        render();
      }
    },
    destroy() {
      if (st.job && st.job.id) flushJobDraft(st.job.id);
      st.destroyed = true;
      stopLivePoll();
      clearDelTimer();
      visibilityMonitor.destroy();
      container.textContent = '';
    },
  };
}

function openInspector(opts) {
  if (typeof document === 'undefined' || !document.body) return null;
  const host = opts && opts.adapter && opts.adapter.host === 'dsh' ? 'dsh' : 'agy';
  const overlay = el('div', 'braid-modal-overlay');
  overlay.setAttribute('data-braid-host', host);
  overlay.setAttribute('data-braid-palette', readSavedPalette());
  const dialog = el('div', 'braid-modal-dialog');
  overlay.appendChild(dialog);

  let ctrl = null;
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    if (typeof document.removeEventListener === 'function') {
      document.removeEventListener('keydown', onKey);
    }
    if (ctrl) ctrl.destroy();
    if (overlay.parentNode) overlay.parentNode.removeChild(overlay);
  };
  const onKey = (ev) => {
    if (ev && ev.key === 'Escape') close();
  };
  overlay.addEventListener('click', (ev) => {
    if (ev && ev.target === overlay) close();
  });
  if (typeof document.addEventListener === 'function') {
    document.addEventListener('keydown', onKey);
  }
  document.body.appendChild(overlay);
  ctrl = createInspectorController(dialog, {
    adapter: opts.adapter,
    getLang: opts.getLang,
    getEnabledAgents: opts.getEnabledAgents,
    getParentTitle: opts.getParentTitle,
    trajectoryId: opts.trajectoryId,
    onDeleted: (id) => {
      if (typeof opts.onDeleted === 'function') opts.onDeleted(id);
      close();
    },
    onChanged: opts.onChanged,
    onClose: close,
  });
  ctrl.setJob(opts.job, opts.initialTab || 'conversation');
  return { close };
}
