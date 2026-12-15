/* Inspector controller: state, detail/diff fetches, live polling, drafts and public API. */
const LIVE_TIMELINE_MAX_ITEMS = 400;

function createInspectorController(container, opts) {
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
    return (st.job && st.job._trajectory_id) || trajectoryId || undefined;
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
    detailSeq: 0,
    fullLoading: false,
    diff: null,
    diffJobId: null,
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
    tickTimer: null,
    sseDetailTimer: null,
    lastSseDetailAt: 0,
    lastRefreshAt: 0,
    missedWhileHidden: false,
    liveOpenKeys: new Set(),
    liveProcOpen: null,
    renderDeferred: false,
    mainScrollEl: null,
    stickScroll: true,
  };

  const root = el('div', 'braid-ins');
  container.textContent = '';
  container.appendChild(root);

  // Late-bound so every renderer factory can be created in any order.
  const ctx = {
    st,
    t,
    adapter,
    root,
    trajectoryId,
    activeTrajectoryId,
    getEnabledAgents,
    getParentTitle,
    getSidebarCollapsed,
    onToggleSidebar,
    onSelectJobId,
    onDeleted,
    onChanged,
    onClose,
    render: (opts) => render(opts),
    ensureDetail: (full, silent) => ensureDetail(full, silent),
    ensureDiff: (silent) => ensureDiff(silent),
    emitCmd: (cmd) => emitCmd(cmd),
    clearDelTimer: () => clearDelTimer(),
  };

  function render(opts) {
    return ctx.renderView(opts);
  }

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
    st.detail = Object.assign({}, base, { timeline });
    if (res.progress) st.detail.progress = res.progress;
    if (res.job) st.job = Object.assign({}, st.job, res.job);
    st.detailJobId = jobId;
    st.detailRev += 1;
    st.detailStamp = jobContentStamp(st.job);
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
    const reqOpts = { full: useFull, trajectoryId: trajId };
    if (incremental) {
      reqOpts.sinceOffset = Number(st.detail.timeline.byte_offset);
      reqOpts.timelineOnly = true;
    }
    try {
      const res = await adapter.fetchDetail(jobId, reqOpts);
      if (seq !== st.detailSeq || st.destroyed) return;
      if (st.job?.id !== jobId || activeTrajectoryId() !== trajId) return;
      if (res && res.ok) {
        if (incremental && res.incremental) {
          mergeIncrementalDetail(res, jobId);
          // The events file rotated or the job settled: follow up with one authoritative snapshot.
          if (res.full_refresh_required) void ensureDetail(true, true);
        } else {
          st.detail = res;
          st.detailJobId = jobId;
          st.detailRev += 1;
          if (res.job) st.job = Object.assign({}, st.job, res.job);
          st.detailStamp = jobContentStamp(st.job);
        }
        st.lastRefreshAt = Date.now();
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
      const res = await adapter.fetchDiff(jobId, { trajectoryId: activeTrajectoryId() });
      if (seq !== st.diffSeq) return;
      if (st.destroyed || !st.job || st.job.id !== jobId) return;
      st.diff = res;
      st.diffJobId = jobId;
      st.diffRev += 1;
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
    if (st.sseDetailTimer) {
      clearTimeout(st.sseDetailTimer);
      st.sseDetailTimer = null;
    }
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
      st.missedWhileHidden = true;
      return;
    }
    // Reveal: refresh once right away when the paused period may have missed events.
    const stale =
      st.missedWhileHidden ||
      !st.lastRefreshAt ||
      Date.now() - st.lastRefreshAt >= LIVE_DETAIL_POLL_MS;
    st.missedWhileHidden = false;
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

  function hydrateJobDraft(jobId) {
    const saved = jobId ? loadJobDraft(jobId) : null;
    const reading = saved?.reading;
    st.activeTab = reading?.tab || 'conversation';
    st.diffFilterQuery = reading?.query || '';
    st.hideGeneratedDiff = reading?.hideGenerated !== false;
    st.restoreScroll = reading?.scroll || 0;
    st.stickScroll = reading?.stick !== false;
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
    const now = Date.now();
    const wait = Math.max(0, SSE_DETAIL_THROTTLE_MS - (now - st.lastSseDetailAt));
    if (st.sseDetailTimer) return;
    st.sseDetailTimer = setTimeout(() => {
      st.sseDetailTimer = null;
      if (!isDocVisible() || !st.job) return;
      st.lastSseDetailAt = Date.now();
      void refreshLiveDetail();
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
      const prevTraj = (st.job && st.job._trajectory_id) || null;
      const nextTraj = (job && job._trajectory_id) || null;
      const sameJob = prevId === nextId && prevTraj === nextTraj;
      const prevStamp = jobContentStamp(st.job);
      if (prevId && !sameJob) flushJobDraft(prevId);
      st.job = job || null;
      const nextStamp = jobContentStamp(st.job);
      if (!sameJob) {
        clearDelTimer();
        st.mainScrollEl = null;
        st.diffSeq += 1;
        st.diffLoading = false;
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
        st.liveOpenKeys.clear();
        st.liveProcOpen = null;
        hydrateJobDraft(nextId);
      }
      if (initialTab && initialTab !== st.activeTab) {
        st.activeTab = initialTab;
        st.restoreScroll = 0;
      }
      // Board refreshes re-send the same job every few hundred ms; only rebuild when it changed.
      const changed = !sameJob || nextStamp !== prevStamp;
      if (changed || initialTab) render({ deferIfTyping: sameJob });
      if (st.job) {
        const silent = sameJob && Boolean(st.detail);
        if (changed || (!st.detail && !st.detailLoading)) {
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
    notifyBoardEvent(payload) {
      if (!isDocVisible() || !st.job) return;
      if (payload?.timelineOnly && st.activeTab === 'diff') return;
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
    // The host board tells us when the SSE stream is healthy: its events replace the fallback poll.
    setSseLive(connected) {
      if (st.destroyed) return;
      if (connected) stopLiveTimer();
      else startLivePoll();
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
      ctx.releaseSelection();
      stopLivePoll();
      stopTickTimer();
      clearDelTimer();
      visibilityMonitor.destroy();
      container.textContent = '';
    },
  };
}
