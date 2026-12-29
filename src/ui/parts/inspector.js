/* Inspector controller: state, detail/diff fetches, live polling, drafts and public API. */
const LIVE_TIMELINE_MAX_ITEMS = 400;
const INSPECTOR_DIFF_CACHE_MAX = 24;

function createInspectorController(container, opts) {
  const diffCache = opts.diffCache instanceof Map ? opts.diffCache : new Map();
  const t = () => I18N[getLang()] || I18N.en;

  function clearDelTimer() {
    if (st.deleteTimer) {
      clearTimeout(st.deleteTimer);
      st.deleteTimer = null;
    }
    st.deleteConfirm = false;
  }

  const adapter = opts.adapter;
  const getLang = opts.getLang || (() => readSavedLang());
  const getEnabledAgents = opts.getEnabledAgents || (() => defaultEnabledAgents());
  const getUiPrefs = opts.getUiPrefs || (() => ({}));
  const getParentTitle = opts.getParentTitle || (() => '');
  const getSidebarCollapsed = opts.getSidebarCollapsed || (() => false);
  const isSseLive = typeof opts.isSseLive === 'function' ? opts.isSseLive : () => false;
  const onToggleSidebar = opts.onToggleSidebar || null;
  const onSelectJobId = opts.onSelectJobId || null;
  const onDeleted = opts.onDeleted;
  const onChanged = opts.onChanged;
  const onClose = opts.onClose;
  const trajectoryId = opts.trajectoryId || null;
  // A job picked from any workspace's block must be read and mutated in the trajectory that owns
  // it, never in the workspace this controller was mounted for.
  function activeTrajectoryId() {
    return st.job?._trajectory_id || st.job?.trajectory_id || trajectoryId || undefined;
  }

  const st = {
    destroyed: false,
    job: null,
    activeTab: 'conversation',
    asideOpen: false,
    execExpanded: false,
    detail: null,
    detailJobId: null,
    detailStamp: '',
    detailRev: 0,
    detailLoading: false,
    detailError: '',
    detailSeq: 0,
    fullLoading: false,
    diff: null,
    diffJobId: null,
    diffMode: 'workspace',
    diffStamp: '',
    diffRev: 0,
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
    expandedDiffFiles: new Set(),
    hideGeneratedDiff: true,
    diffFilterQuery: '',
    diffFocusFile: '',
    diffComments: [],
    activeCommentKey: null,
    activeCommentDraft: '',
    diffDraftSignature: '',
    diffDraftBaseHead: '',
    sendingReview: false,
    followupDraft: '',
    followupDraftStamp: '',
    retryingCallback: null,
    autoDiffKey: '',
    diffInFlightKey: '',
    exportingMd: false,
    copyingHandoff: false,
    dispatchingAction: null,
    deleteConfirm: false,
    deleteTimer: null,
    canceling: false,
    archiving: false,
    liveTimer: null,
    tickTimer: null,
    lastSseDetailAt: 0,
    lastRefreshAt: 0,
    missedWhileHidden: false,
    liveOpenKeys: new Set(),
    liveProcOpen: null,
    renderDeferred: false,
    mainScrollEl: null,
    timelineScrollEl: null,
    restoreTimelineScroll: 0,
    stickScroll: true,
    resumeTimer: null,
    metricDismissCleanup: null,
  };

  const sseDetailThrottler = createRefreshThrottler(
    () => {
      if (!isDocVisible() || !st.job) return undefined;
      st.lastSseDetailAt = Date.now();
      const pending = refreshLiveDetail();
      if (st.activeTab === 'diff') {
        st.diffStamp = '';
        void ensureDiff(true);
      }
      return pending;
    },
    { minIntervalMs: SSE_DETAIL_THROTTLE_MS }
  );

  const root = el('div', 'braid-ins');
  container.textContent = '';
  container.appendChild(root);

  root.addEventListener('focusin', (ev) => {
    if (ev.target?.classList?.contains('braid-followup-input')) st.readingFocus = 'composer';
    else if (ev.target?.dataset?.insTab) st.readingFocus = 'tab';
    else st.readingFocus = null;
  });

  // Late-bound so every renderer factory can be created in any order.
  const ctx = {
    st,
    t,
    adapter,
    root,
    trajectoryId,
    activeTrajectoryId,
    getEnabledAgents,
    getUiPrefs,
    getParentTitle,
    getSidebarCollapsed,
    onToggleSidebar,
    onSelectJobId,
    onDeleted,
    deleteSessionJob: opts.deleteSessionJob,
    onChanged,
    onClose,
    onNewDelegation: opts.onNewDelegation || null,
    getNav: opts.getNav || (() => 'tasks'),
    getBoardError: opts.getBoardError,
    onShowArchived: opts.onShowArchived || null,
    onShowTasks: opts.onShowTasks || null,
    onSwitchWorkspace: opts.onSwitchWorkspace || null,
    render: (opts) => render(opts),
    ensureDetail: (full, silent) => ensureDetail(full, silent),
    isDocVisible,
    detailBlocked: () => Boolean(!st.job || st.detailError || st.job._board_stale),
    recoveryBlocked: (action) => recoveryBlock(st.job, st.detail, action, ctx.detailBlocked()),
    // 只允许当前轮次的回包改变选中项或解除忙碌状态。
    beginAction() {
      const action = {};
      st.dispatchingAction = action;
      return () => !st.destroyed && st.dispatchingAction === action;
    },
    retryDetail() {
      if (st.job?._board_stale) onChanged?.();
      st.recoveryPreview = null;
      st.diffSeq++;
      st.diffInFlightKey = '';
      st.diffLoading = false;
      st.diffStamp = '';
      for (const key of diffCache.keys()) {
        if (key.startsWith(`${activeTrajectoryId()}::${st.job?.id}:`)) diffCache.delete(key);
      }
      st.detailStamp = '';
      void ensureDetail(false, false);
    },
    ensureDiff: (silent) => ensureDiff(silent),
    emitCmd: (cmd) => emitCmd(cmd),
    clearDelTimer: () => clearDelTimer(),
  };

  function render(opts) {
    ctx.steer.refresh();
    ctx.renderView(opts);
    if (st.restoreFocusFrom && !st.detailLoading) restoreReadingFocus();
  }

  ctx.steer = createInspectorSteer(ctx);
  Object.assign(
    ctx,
    createInspectorActions(ctx),
    createInspectorConversation(ctx),
    createInspectorBanners(ctx),
    createInspectorTrace(ctx),
    createInspectorAside(ctx)
  );
  ctx.renderView = createInspectorRender(ctx).render;

  // A live refresh may append only the events recorded since the snapshot we already hold.
  function canMergeIncremental(jobId) {
    if (!st.detail || st.detailJobId !== jobId) return false;
    const tl = st.detail.timeline;
    if (!tl || !(Number(tl.byte_offset) > 0)) return false;
    const status = String((st.job && st.job.status) || '');
    return status === 'running' || status === 'queued';
  }

  function mergeIncrementalDetail(res, jobId) {
    const base = st.detail;
    const timeline = mergeIncrementalTimeline(base.timeline, res.timeline, LIVE_TIMELINE_MAX_ITEMS);
    // 增量只携带列表摘要。资格变化时保留旧证据时间，但不复用旧动作。
    const before = base.job;
    const after = res.job;
    const changed =
      after &&
      (before?.recovery?.revision !== after.recovery?.revision ||
        before?.recovery?.blocked !== after.recovery?.blocked ||
        before?.worker_state !== after.worker_state ||
        before?.recovery?.reasons.join() !== after.recovery?.reasons.join());
    st.detail = { ...base, timeline };
    if (changed || res.full_refresh_required) {
      st.recoveryPreview = null;
      st.detail.recovery = { checked_at: base.recovery?.checked_at, blocked: 'stale_snapshot' };
    } else if (after) {
      st.detail.job = { ...before, ...after, recovery: before?.recovery };
    }
    if (res.progress) st.detail.progress = res.progress;
    if (res.job) st.job = Object.assign({}, st.job, res.job);
    st.detailJobId = jobId;
    st.detailRev += 1;
    st.detailStamp = jobContentStamp(st.job);
    return changed || res.full_refresh_required;
  }

  function diffCacheKey(jobId, stamp) {
    const scope =
      activeTrajectoryId() ||
      (st.job && (st.job.workspace_root || st.job._workspace_root || st.job.cwd)) ||
      '';
    const mode = st.diffMode;
    return `${scope}::${jobId}:${st.job?.execution_id || ''}:${mode}:${stamp}`;
  }

  function rememberDiff(cacheKey, res) {
    if (!cacheKey || !res) return;
    diffCache.delete(cacheKey);
    diffCache.set(cacheKey, res);
    while (diffCache.size > INSPECTOR_DIFF_CACHE_MAX) {
      diffCache.delete(diffCache.keys().next().value);
    }
  }

  function maybePrefetchDiff() {
    if (!st.job || !adapter || typeof adapter.fetchDiff !== 'function') return;
    if (isLiveRunning(st.job.status) || st.job.readonly) return;
    const jobId = st.job.id;
    const stamp = jobContentStamp(st.job);
    if (st.diffJobId === jobId && st.diff && st.diffStamp === stamp) return;
    const key = diffCacheKey(jobId, stamp);
    if (st.autoDiffKey === key || st.diffInFlightKey === key) return;
    st.autoDiffKey = key;
    void ensureDiff(true);
  }

  async function ensureDetail(full, silent, live) {
    if (!st.job || !adapter || !adapter.fetchDetail) return;
    const jobId = st.job.id;
    const stamp = jobContentStamp(st.job);
    // Never let a background refresh downgrade an already-full reply back to the truncated one.
    const useFull =
      Boolean(full) || (st.detailJobId === jobId && Boolean(st.detail && st.detail.full));
    const incremental = Boolean(live) && !useFull && canMergeIncremental(jobId);
    if (
      !incremental &&
      !useFull &&
      st.detailJobId === jobId &&
      st.detail &&
      st.detailStamp === stamp
    )
      return;
    if (full) st.fullLoading = true;
    else if (!silent) st.detailLoading = true;
    if (!silent) render();
    const seq = (st.detailSeq += 1);
    const trajId = activeTrajectoryId();
    const reqOpts = { full: useFull, trajectoryId: trajId, executionId: st.job.execution_id };
    if (incremental) {
      reqOpts.sinceOffset = Number(st.detail.timeline.byte_offset);
      reqOpts.timelineOnly = true;
    }
    try {
      const res = await adapter.fetchDetail(jobId, reqOpts);
      if (seq !== st.detailSeq || st.destroyed) return;
      if (st.job?.id !== jobId || activeTrajectoryId() !== trajId) return;
      if (!res?.ok) throw res || new Error();
      if (res.job?.trajectory_id && trajId && res.job.trajectory_id !== trajId)
        throw new Error('Trajectory changed');
      if (
        (res.job_id && res.job_id !== jobId) ||
        (res.job?.id && res.job.id !== jobId) ||
        (res.job?.execution_seq && res.job.execution_seq < st.job.execution_seq) ||
        (st.job.recovery &&
          (!res.job?.recovery || !res.job.execution_id || res.job.trajectory_id !== trajId))
      )
        throw new Error('Evidence changed');
      if (
        res.job?.execution_id &&
        st.job.execution_id &&
        res.job.execution_id !== st.job.execution_id
      )
        throw new Error('Execution changed');
      if (res.job?.execution_id) {
        const merged = { ...st.job, ...res.job };
        const key = draftKeyForJob(st.job, trajId);
        if (draftKeyForJob(merged, trajId) !== key) {
          if (st.job.execution_id) throw new Error('Owner changed');
          // 由后继链接打开的占位行在详情返回后才有执行身份。
          flushJobDraft(jobId);
          st.job = merged;
          hydrateJobDraft(jobId);
        }
      }
      st.detailError = '';
      if (incremental && res.incremental) {
        if (mergeIncrementalDetail(res, jobId)) {
          st.detailStamp = '';
          render({ deferIfTyping: true });
          return ensureDetail(Boolean(res.full_refresh_required), true);
        }
      } else {
        st.detail = res;
        st.detailJobId = jobId;
        st.detailRev += 1;
        if (res.job) st.job = Object.assign({}, st.job, res.job);
        st.detailStamp = jobContentStamp(st.job);
      }
      if (!res.incremental && res.job?.recovery) opts.onRecoveryEvidence?.(res.job);
      if (!st.job.recovery?.reasons.length) maybePrefetchDiff();
      st.lastRefreshAt = Date.now();
    } catch (err) {
      if (seq !== st.detailSeq || st.destroyed) return;
      clearDelTimer();
      // 不展示宿主原始异常（可能包含绝对路径、令牌或正文）。
      const status = Number(err?.status);
      st.detailError =
        status === 404 || err?.not_found
          ? t().insMissing
          : t().insReadFailed +
            (Number.isInteger(status) && status >= 400 && status < 600 ? ` HTTP ${status}` : '');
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
    const cacheKey = diffCacheKey(jobId, stamp);
    const cached = diffCache.get(cacheKey);
    if (cached) {
      st.diff = cached;
      st.diffJobId = jobId;
      st.diffRev += 1;
      st.diffStamp = stamp;
      st.diffLoading = false;
      if (!st.destroyed) render({ deferIfTyping: true });
      return;
    }
    if (st.diffInFlightKey === cacheKey) return;
    if (!silent) {
      st.diffLoading = true;
      render();
    }
    st.diffInFlightKey = cacheKey;
    const seq = (st.diffSeq += 1);
    try {
      const res = await adapter.fetchDiff(jobId, {
        trajectoryId: activeTrajectoryId(),
        executionId: st.job.execution_id,
        mode: st.diffMode,
      });
      if (seq !== st.diffSeq) return;
      if (st.destroyed || !st.job || st.job.id !== jobId) return;
      st.diff = res;
      st.diffJobId = jobId;
      st.diffRev += 1;
      st.diffStamp = stamp;
      if (res && res.ok !== false) rememberDiff(cacheKey, res);
    } catch (err) {
      if (seq !== st.diffSeq) return;
      st.diff = { ok: false, error: (err && err.message) || 'Diff error' };
    } finally {
      if (st.diffInFlightKey === cacheKey) st.diffInFlightKey = '';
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

  const visibilityMonitor = createVisibilityMonitor(container, onInspectorVis);

  function isDocVisible() {
    if (st.destroyed) return false;
    return visibilityMonitor.isVisible();
  }

  // While a job runs, re-fetch detail so the events.jsonl timeline streams in live. A healthy SSE
  // stream already pushes board_changed events, so the fallback timer only runs without SSE.
  function startLivePoll() {
    stopLiveTimer();
    if (!isDocVisible() || !st.job) return;
    const status = String(st.job.status || '');
    if (status !== 'running' && status !== 'queued') return;
    if (isSseLive()) return;
    st.liveTimer = setTimeout(() => {
      st.liveTimer = null;
      if (!isDocVisible() || !st.job) return;
      // ensureDetail skips on an unchanged stamp; clear it so the poll really re-fetches.
      st.detailStamp = '';
      void ensureDetail(false, true, true).finally(() => startLivePoll());
    }, LIVE_DETAIL_POLL_MS);
  }

  function stopLiveTimer() {
    if (st.liveTimer) {
      clearTimeout(st.liveTimer);
      st.liveTimer = null;
    }
  }

  function stopLivePoll() {
    stopLiveTimer();
    sseDetailThrottler.clear();
  }

  function stopTickTimer() {
    if (st.tickTimer) {
      clearInterval(st.tickTimer);
      st.tickTimer = null;
    }
  }

  // One local 1s tick: text-only, no fetch, and it dies the moment the tab hides or the job settles.
  function startTickTimer() {
    stopTickTimer();
    if (!isDocVisible() || !st.job) return;
    const status = String(st.job.status || '');
    if (status !== 'running' && status !== 'queued') return;
    st.tickTimer = setInterval(() => {
      if (!isDocVisible() || !st.job) {
        stopTickTimer();
        return;
      }
      // `ensureDetail` can settle the job in place, so the tick must not outlive that transition.
      const curStatus = String(st.job.status || '');
      if (curStatus !== 'running' && curStatus !== 'queued') {
        stopTickTimer();
        return;
      }
      tickInspectorLiveClock(root, st.job, st.detail, t());
    }, TICK_MS);
  }

  function refreshLiveDetail() {
    if (!isDocVisible() || !st.job) return Promise.resolve();
    st.detailStamp = '';
    return ensureDetail(false, true, true);
  }

  function onInspectorVis(visible) {
    if (st.destroyed) return;
    if (visible === false) {
      stopLivePoll();
      stopTickTimer();
      ctx.steer.pause();
      if (st.job) flushJobDraft(st.job.id);
      st.missedWhileHidden = true;
      return;
    }
    // Reveal: refresh once right away when the paused period may have missed events.
    const stale =
      st.missedWhileHidden ||
      !st.lastRefreshAt ||
      Date.now() - st.lastRefreshAt >= LIVE_DETAIL_POLL_MS;
    st.missedWhileHidden = false;
    void ctx.steer.check();
    if (!st.job) return;
    const status = String(st.job.status || '');
    const live = status === 'running' || status === 'queued';
    if (live && stale) void refreshLiveDetail().finally(() => startLivePoll());
    else {
      render({ deferIfTyping: true });
      startLivePoll();
    }
    startTickTimer();
  }

  function restoreReadingFocus() {
    // 等详情节点挂载；用户已移到别处时不再抢焦点。
    const from = st.restoreFocusFrom;
    st.restoreFocusFrom = null;
    if (!from || from !== document.activeElement || !st.readingFocus || !st.detail) return;
    const selector =
      st.readingFocus === 'composer' ? '.braid-followup-input' : '.braid-ins-tab.is-active';
    root.querySelector(selector)?.focus?.({ preventScroll: true });
  }

  function hydrateJobDraft(jobId) {
    const draftKey = jobId ? draftKeyForJob(st.job || { id: jobId }, activeTrajectoryId()) : '';
    const legacyKey =
      jobId && (st.job.execution_seq ?? 1) === 1
        ? draftKeyForJob(st.job, activeTrajectoryId(), true)
        : null;
    if (draftKey && !loadJobDraft(draftKey)) {
      const previous = draftKeyForJob(st.job, activeTrajectoryId(), false, false);
      if (previous !== draftKey && loadJobDraft(previous)) loadJobDraft(draftKey, previous);
    }
    if (draftKey && st.job.execution_id && !loadJobDraft(draftKey)) {
      const oldKey = draftKeyForJob({ ...st.job, execution_id: null }, activeTrajectoryId());
      if (loadJobDraft(oldKey)) loadJobDraft(draftKey, oldKey);
    }
    const saved = draftKey ? loadJobDraft(draftKey, legacyKey) : null;
    const reading = saved?.reading;
    st.readingFocus = reading?.focus;
    st.restoreFocusFrom = null;
    st.activeTab = reading?.tab || 'conversation';
    st.diffFilterQuery = reading?.query || '';
    st.hideGeneratedDiff = reading?.hideGenerated !== false;
    st.restoreScroll = reading?.scroll || 0;
    st.stickScroll = reading?.stick !== false;
    st.restoreTimelineScroll = reading?.timelineScroll || 0;
    st.execExpanded = Boolean(reading?.execExpanded);
    st.expandedBursts = new Set(
      Array.isArray(reading?.expandedBursts) ? reading.expandedBursts : []
    );
    st.liveOpenKeys = new Set(Array.isArray(reading?.liveOpenKeys) ? reading.liveOpenKeys : []);
    st.liveProcOpen = typeof reading?.liveProcOpen === 'boolean' ? reading.liveProcOpen : null;
    st.diffFocusFile = reading?.diffFocusFile || '';
    st.collapsedDiffFiles = new Set(
      Array.isArray(reading?.collapsedDiffFiles) ? reading.collapsedDiffFiles : []
    );
    st.diffComments =
      saved && Array.isArray(saved.diffComments) ? saved.diffComments.map((c) => ({ ...c })) : [];
    st.activeCommentKey = (saved && saved.activeCommentKey) || null;
    st.activeCommentDraft = (saved && saved.activeCommentDraft) || '';
    st.diffDraftSignature = (saved && saved.diffDraftSignature) || '';
    st.diffDraftBaseHead = (saved && saved.diffDraftBaseHead) || '';
    st.followupDraft = (saved && saved.followupDraft) || '';
    st.followupDraftStamp = (saved && saved.followupDraftStamp) || '';
    ctx.steer.reset(draftKey, saved);
  }

  function flushJobDraft(jobId) {
    if (!jobId) return;
    const draftKey = draftKeyForJob(st.job || { id: jobId }, activeTrajectoryId());
    if (!draftKey) return;
    saveJobDraft(
      draftKey,
      {
        reading: inspectorReadingPosition(st),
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
    sseDetailThrottler.trigger();
  }

  return {
    setJob(job, initialTab, reason) {
      if (st.destroyed) return;
      const prevId = st.job && st.job.id;
      const nextId = job && job.id;
      const prevTraj = (st.job && st.job._trajectory_id) || null;
      const nextTraj = (job && job._trajectory_id) || null;
      const sameJob =
        prevId === nextId &&
        prevTraj === nextTraj &&
        st.job?.trajectory_id === job?.trajectory_id &&
        st.job?.execution_id === job?.execution_id &&
        (st.job?.root_caller?.host || st.job?.caller_host) ===
          (job?.root_caller?.host || job?.caller_host) &&
        st.job?.root_caller?.session_id === job?.root_caller?.session_id &&
        (st.job?.caller_session_id || null) === (job?.caller_session_id || null) &&
        (st.job?.execution_seq ?? 1) === (job?.execution_seq ?? 1);
      const staleChanged = Boolean(st.job?._board_stale) !== Boolean(job?._board_stale);
      const prevStamp = jobContentStamp(st.job);
      if (prevId && !sameJob) flushJobDraft(prevId);
      if (!sameJob || reason || job?.recovery?.revision !== st.job?.recovery?.revision) {
        st.recoveryReason = reason || null;
        st.recoveryPreview = null;
      }
      st.job = job || null;
      const nextStamp = jobContentStamp(st.job);
      if (!sameJob) {
        st.selectionEpoch = (st.selectionEpoch || 0) + 1;
        st.canceling = st.archiving = st.sendingReview = st.cleaningWorktree = false;
        st.deletingId = st.cleanupConfirm = null;
        clearDelTimer();
        stopLivePoll();
        st.detailSeq++;
        st.dispatchingAction = null;
        st.retryingCallback = null;
        st.flowActionPending = '';
        st.detailLoading = st.fullLoading = false;
        st.detailError = '';
        st.lastRefreshAt = 0;
        st.mainScrollEl = null;
        st.diffSeq += 1;
        st.diffInFlightKey = '';
        st.diffLoading = false;
        st.detail = null;
        st.detailJobId = null;
        st.detailStamp = '';
        st.diff = null;
        st.diffJobId = null;
        st.diffMode = 'workspace';
        st.diffStamp = '';
        st.rawReply = false;
        st.rawDiagOpen = false;
        st.showEnvelope = false;
        st.promptExpanded = false;
        st.showRetryMenu = false;
        st.showHandoffMenu = false;
        st.copyingHandoff = false;
        st.execExpanded = false;
        st.expandedBursts.clear();
        st.collapsedDiffFiles.clear();
        st.expandedDiffFiles.clear();
        st.liveOpenKeys.clear();
        st.liveProcOpen = null;
        st.diffFocusFile = '';
        st.restoreTimelineScroll = 0;
        st.timelineScrollEl = null;
        st.autoDiffKey = '';
        hydrateJobDraft(nextId);
      }
      if (initialTab && initialTab !== st.activeTab) {
        st.activeTab = initialTab;
        st.restoreScroll = 0;
        st.restoreTimelineScroll = 0;
      }
      // Board refreshes re-send the same job every few hundred ms; only rebuild when it changed.
      const changed = !sameJob || nextStamp !== prevStamp;
      if (sameJob && !changed) ctx.steer.refresh();
      if (staleChanged) {
        st.cleanupConfirm = null;
        clearDelTimer();
      }
      if (changed || initialTab || staleChanged || reason)
        render({ deferIfTyping: sameJob, force: !sameJob || Boolean(reason) });
      if (st.job) {
        const silent = sameJob && Boolean(st.detail);
        if (reason) st.detailStamp = '';
        if (changed || reason || (!st.detail && !st.detailLoading && !st.detailError)) {
          void ensureDetail(false, silent);
          if (st.activeTab === 'diff') void ensureDiff(sameJob && Boolean(st.diff));
        }
        startLivePoll();
        startTickTimer();
      } else {
        stopLivePoll();
        stopTickTimer();
      }
    },
    focusReading() {
      if (!st.readingFocus) return;
      st.restoreFocusFrom = document.activeElement;
      if (!st.detailLoading) restoreReadingFocus();
    },
    notifyBoardEvent(payload) {
      if (!isDocVisible() || !st.job) return;
      if (payload?.timelineOnly && st.activeTab === 'diff') return;
      const ids = Array.isArray(payload && payload.jobIds) ? payload.jobIds : [];
      const evJobId = payload && typeof payload.jobId === 'string' ? payload.jobId : '';
      if (ids.length > 0) {
        if (st.job.target !== 'flow' && !ids.includes(st.job.id)) return;
      } else if (evJobId && evJobId !== st.job.id && st.job.target !== 'flow') return;
      if (!payload?.timelineOnly) void ctx.steer.check();
      scheduleThrottledSseDetailRefresh();
    },
    refresh() {
      if (st.destroyed) return;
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
    // The host board tells us when the SSE stream is healthy: its events replace the fallback poll.
    setSseLive(connected, missedEvents) {
      if (st.destroyed) return;
      if (!connected) return startLivePoll();
      stopLiveTimer();
      // 断线期间可能仅追加了事件，列表版本不变也要按原偏移补读。
      if (missedEvents) void ctx.steer.check();
      if (missedEvents && isLiveRunning(st.job?.status)) void refreshLiveDetail();
    },
    closeAside() {
      if (st.destroyed) return;
      if (st.asideOpen) {
        st.asideOpen = false;
        render();
      }
    },
    destroy() {
      if (st.destroyed) return;
      if (st.job && st.job.id) flushJobDraft(st.job.id);
      ctx.steer.pause();
      st.destroyed = true;
      st.detailSeq += 1;
      st.diffSeq += 1;
      sseDetailThrottler.cancel();
      if (typeof ctx.releaseSelection === 'function') ctx.releaseSelection();
      stopLivePoll();
      stopTickTimer();
      clearDelTimer();
      visibilityMonitor.destroy();
      if (st.resumeTimer) {
        clearTimeout(st.resumeTimer);
        st.resumeTimer = null;
      }
      if (typeof st.metricDismissCleanup === 'function') {
        st.metricDismissCleanup();
        st.metricDismissCleanup = null;
      }
      st.detail = null;
      st.job = null;
      st.diff = null;
      st.diffComments = [];
      st.activeCommentDraft = '';
      st.followupDraft = '';
      st.liveOpenKeys.clear();
      st.expandedBursts.clear();
      st.collapsedDiffFiles.clear();
      st.expandedDiffFiles.clear();
      st.mainScrollEl = null;
      st.timelineScrollEl = null;
      container.textContent = '';
    },
  };
}
