/* Board polling: visibility-gated refresh loop, SSE wiring and the running-task ticker. */
function createBoardPoll(ctx) {
  const { state, t, adapter, listEl, visibilityMonitor } = ctx;
  const lastDeliveryStamps = new Map();
  const sseRefreshThrottler = createRefreshThrottler(
    () => {
      if (!state.destroyed && isVisible()) return refresh();
      return undefined;
    },
    { minIntervalMs: 150, leadingDelayMs: 150 }
  );

  function isVisible() {
    if (state.destroyed) return false;
    return visibilityMonitor.isVisible();
  }

  // A healthy SSE stream drives refreshes itself; the fallback poll only covers a dropped stream.
  function isSseLive() {
    return !state.destroyed && Boolean(state.sseConnected);
  }

  function pollPeriodMs() {
    const hasRunning = state.jobs.some((j) => j.status === 'running');
    if (isSseLive()) return hasRunning ? SSE_RUNNING_POLL_MS : SSE_IDLE_POLL_MS;
    return hasRunning ? RUNNING_POLL_MS : IDLE_POLL_MS;
  }

  function shouldCatchUp() {
    if (state.missedWhileHidden) return true;
    if (!state.lastRefreshAt) return true;
    return Date.now() - state.lastRefreshAt >= pollPeriodMs();
  }

  function stopTimers() {
    if (state.pollTimer) {
      clearTimeout(state.pollTimer);
      state.pollTimer = null;
    }
    sseRefreshThrottler.clear();
    if (state.tickTimer) {
      clearInterval(state.tickTimer);
      state.tickTimer = null;
    }
  }

  function destroyTimers() {
    stopTimers();
    sseRefreshThrottler.cancel();
    if (state.sseReleaseTimer) {
      clearTimeout(state.sseReleaseTimer);
      state.sseReleaseTimer = null;
    }
    if (state.manualSpinTimer) {
      clearTimeout(state.manualSpinTimer);
      state.manualSpinTimer = null;
    }
    if (typeof state.manualSpinResolve === 'function') {
      const resolve = state.manualSpinResolve;
      state.manualSpinResolve = null;
      resolve();
    }
    if (typeof state.unsubscribeEvents === 'function') {
      state.unsubscribeEvents();
      state.unsubscribeEvents = null;
    }
    lastDeliveryStamps.clear();
    state.manualRefreshing = false;
  }

  function scheduleNextPoll() {
    if (state.pollTimer) {
      clearTimeout(state.pollTimer);
      state.pollTimer = null;
    }
    if (!isVisible()) {
      stopTimers();
      return;
    }
    const hasRunning = state.jobs.some((j) => j.status === 'running');
    const delay = pollPeriodMs();
    state.pollTimer = setTimeout(() => {
      state.pollTimer = null;
      void refresh();
    }, delay);

    if (hasRunning && !state.tickTimer) {
      state.tickTimer = setInterval(() => {
        const nodes = listEl.querySelectorAll('[data-running-start]');
        for (const node of nodes) {
          const started = Date.parse(node.dataset.runningStart || '');
          if (Number.isFinite(started)) {
            node.textContent = formatClockDuration(Date.now() - started);
          }
        }
      }, TICK_MS);
    } else if (!hasRunning && state.tickTimer) {
      clearInterval(state.tickTimer);
      state.tickTimer = null;
    }
  }

  async function refresh(refreshOpts) {
    if (state.destroyed || !adapter || !adapter.fetchBoard) return;
    if (!(refreshOpts && refreshOpts.force) && !isVisible()) {
      stopTimers();
      return;
    }
    if (state.inFlight) {
      state.queuedRefresh = true;
      return;
    }
    if (state.pollTimer) {
      clearTimeout(state.pollTimer);
      state.pollTimer = null;
    }
    state.inFlight = true;
    try {
      const board = await adapter.fetchBoard({});
      if (state.destroyed) return;
      state.lastRefreshAt = Date.now();
      const prevStatuses = new Map(state.jobs.map((j) => [j.id, j.status]));
      state.jobs = Array.isArray(board && board.jobs) ? board.jobs : [];
      state.sessionTree = resolveSessionTree(board, state.jobs);
      applyBoardPrefs(state, board?.ui);
      if (board && typeof board.workspace === 'string') state.workspace = board.workspace;
      state.callerSessionId = (board && board.caller_session_id) || state.callerSessionId || null;
      if (board && board.enabled_agents && typeof board.enabled_agents === 'object') {
        state.enabledAgents = { ...defaultEnabledAgents(), ...board.enabled_agents };
      }
      const trNow = t();
      for (const job of state.jobs) {
        if (prevStatuses.get(job.id) === 'running' && job.status !== 'running') {
          if (typeof notifyBraidJobFinished === 'function') {
            notifyBraidJobFinished(job, state.uiPrefs, trNow);
          }
        }
      }
      state.notice = (board && board.notice) || '';
      state.error = '';

      ctx.renderAll();

      for (const id of state.expanded) {
        const job = state.jobs.find((j) => j.id === id);
        if (!job) {
          state.detailQueued.delete(id);
          continue;
        }
        const prev = prevStatuses.get(id);
        const nextDelivery = deliveryStamp(job);
        const prevDelivery = lastDeliveryStamps.get(id);
        if (
          !state.details.has(id) ||
          job.status === 'running' ||
          prev !== job.status ||
          (prevDelivery !== undefined && prevDelivery !== nextDelivery) ||
          state.detailQueued.has(id)
        ) {
          state.detailQueued.delete(id);
          void ctx.loadDetail(id, true);
        }
      }
      lastDeliveryStamps.clear();
      for (const job of state.jobs) {
        lastDeliveryStamps.set(job.id, deliveryStamp(job));
      }
    } catch (err) {
      if (!state.destroyed) {
        state.error = (err && err.message) || 'Unable to load workspace tasks.';
        ctx.renderHeaderAndCaps();
      }
    } finally {
      state.inFlight = false;
      if (!state.destroyed) {
        if (state.queuedRefresh && isVisible()) {
          state.queuedRefresh = false;
          void refresh();
        } else {
          state.queuedRefresh = false;
          ctx.renderHeaderAndCaps();
          scheduleNextPoll();
        }
      }
    }
  }

  async function handleManualRefresh() {
    if (state.destroyed || state.manualRefreshing) return;
    state.manualRefreshing = true;
    ctx.renderHeaderAndCaps();
    const minSpin = new Promise((resolve) => {
      state.manualSpinResolve = resolve;
      state.manualSpinTimer = setTimeout(() => {
        state.manualSpinTimer = null;
        state.manualSpinResolve = null;
        resolve();
      }, 560);
    });
    try {
      await Promise.all([refresh({ force: true }), minSpin]);
    } finally {
      if (state.manualSpinTimer) {
        clearTimeout(state.manualSpinTimer);
        state.manualSpinTimer = null;
      }
      if (!state.destroyed) {
        state.manualRefreshing = false;
        ctx.renderHeaderAndCaps();
      }
    }
  }

  function onVisibilityChange(visible) {
    if (state.destroyed) return;
    if (visible === false) {
      stopTimers();
      state.missedWhileHidden = true;
      // Only boards with a live SSE stream owe the server a disconnect.
      if (state.unsubscribeEvents && !state.sseReleaseTimer) {
        state.sseReleaseTimer = setTimeout(() => {
          state.sseReleaseTimer = null;
          if (state.unsubscribeEvents) {
            state.unsubscribeEvents();
            state.unsubscribeEvents = null;
          }
        }, SSE_RELEASE_GRACE_MS);
      }
      return;
    }
    if (state.sseReleaseTimer) {
      clearTimeout(state.sseReleaseTimer);
      state.sseReleaseTimer = null;
    }
    if (!state.unsubscribeEvents) state.unsubscribeEvents = attachEvents();
    // Reveal: one catch-up refresh when the paused window may have missed events.
    const catchUp = shouldCatchUp();
    state.missedWhileHidden = false;
    if (catchUp && !state.inFlight) void refresh();
    else if (!state.pollTimer) scheduleNextPoll();
  }

  function attachEvents() {
    if (!adapter || typeof adapter.subscribeEvents !== 'function') return null;
    return adapter.subscribeEvents(
      () => {
        if (state.destroyed || !isVisible()) return;
        sseRefreshThrottler.trigger();
      },
      (connected) => {
        state.sseConnected = Boolean(connected);
        if (!state.destroyed && isVisible()) scheduleNextPoll();
      }
    );
  }

  return {
    isVisible,
    isSseLive,
    stopTimers,
    destroyTimers,
    scheduleNextPoll,
    refresh,
    handleManualRefresh,
    onVisibilityChange,
    attachEvents,
  };
}
