function mountWorkbench(container, adapter) {
  if (!container) throw new Error('BraidBoard.mountWorkbench requires a container element');
  const host = adapter?.host || 'agy';
  const initial = (adapter && adapter.getInitialState && adapter.getInitialState()) || {};

  const st = {
    destroyed: false,
    lang: readSavedLang(),
    palette: readSavedPalette(),
    themeMode: readSavedThemeMode(),
    nav: 'tasks',
    lastTaskNav: 'tasks',
    userPickedNav: false,
    sidebarCollapsed: false,
    workspace: initial.workspaceLabel || '',
    settingsTab: 'agents',
    projectName: '',
    jobs: [],
    workspaceBoards: [],
    sessionTree: { sessions: [], stats: {}, byTurn: new Map() },
    selectedTurns: new Map(),
    expandedTurns: new Set(),
    collapsedSessions: new Set(),
    collapsedWorkspaces: new Set(),
    enabledAgents: defaultEnabledAgents(),
    uiPrefs: {
      groupThreads: true,
      notifyOnFinish: false,
      soundOnFinish: 'off',
      showSecondaryAgents: false,
    },
    selectedId: null,
    pendingSelectJobId: null,
    selectMode: false,
    selectedThreadIds: new Set(),
    diffCache: new Map(),
    batchArchiving: false,
    batchDeleting: false,
    batchDeleteArmed: false,
    batchDeleteArmedFor: '',
    filter: 'all',
    searchQuery: '',
    sseConnected: false,
    boardError: '',
    updateAvailable: false,
    pollTimer: null,
    lastRefreshAt: 0,
    missedWhileHidden: false,
    inFlight: false,
    queuedRefresh: false,
  };

  const t = () => I18N[st.lang] || I18N.en;

  const root = el('div', 'braid-wb');
  root.setAttribute('data-braid-host', host);
  applyBraidAppearance(st.palette, st.themeMode, root);
  const stopTheme = watchBraidTheme(host, () => {
    if (!st.destroyed) renderSidebar();
  });

  const SIDEBAR_WIDTH_KEY = 'braid.wb.sidebarWidth';
  const SIDEBAR_MIN_W = 180;
  const SIDEBAR_MAX_W = 420;
  const SIDEBAR_SNAP_COLLAPSE_W = 130;
  const DRAWER_BREAKPOINT_W = 680;

  function readSavedSidebarWidth() {
    try {
      const raw = Number(globalThis.localStorage?.getItem?.(SIDEBAR_WIDTH_KEY));
      if (Number.isFinite(raw) && raw >= SIDEBAR_MIN_W && raw <= SIDEBAR_MAX_W) return raw;
    } catch {}
    return null;
  }

  function applySidebarWidth(px) {
    if (!root.style || typeof root.style.setProperty !== 'function') return;
    if (px == null) {
      root.style.removeProperty('--braid-wb-sidebar-w');
      return;
    }
    root.style.setProperty('--braid-wb-sidebar-w', `${Math.round(px)}px`);
  }

  const sidebar = el('aside', 'braid-wb-sidebar');
  const resizer = el('div', 'braid-wb-resizer');
  resizer.setAttribute('role', 'separator');
  resizer.setAttribute('aria-orientation', 'vertical');
  resizer.setAttribute('data-action', 'resize-sidebar');
  resizer.tabIndex = 0;
  const backdrop = el('div', 'braid-wb-backdrop');
  backdrop.hidden = true;
  const stage = el('main', 'braid-wb-stage');
  root.appendChild(sidebar);
  root.appendChild(resizer);
  root.appendChild(backdrop);
  root.appendChild(stage);

  const savedSidebarWidth = readSavedSidebarWidth();
  if (savedSidebarWidth != null) applySidebarWidth(savedSidebarWidth);

  let drawerMode = false;
  let autoCollapsedByDrawer = false;
  let activeDragCleanup = null;

  function syncBackdrop() {
    backdrop.hidden = !(drawerMode && !st.sidebarCollapsed);
  }

  function setSidebarCollapsed(nextCollapsed, { fromDrawerAuto = false } = {}) {
    st.sidebarCollapsed = Boolean(nextCollapsed);
    if (st.sidebarCollapsed) sidebar.classList.add('is-collapsed');
    else sidebar.classList.remove('is-collapsed');
    if (!fromDrawerAuto) autoCollapsedByDrawer = false;
    syncBackdrop();
    renderSidebarExpandAffordance();
    if (inspectorCtrl) inspectorCtrl.refresh();
  }

  backdrop.addEventListener('click', () => {
    if (drawerMode && !st.sidebarCollapsed) setSidebarCollapsed(true);
  });

  function syncContainerLayout(width) {
    if (!Number.isFinite(width) || width <= 0) return;
    const nextDrawer = width <= DRAWER_BREAKPOINT_W;
    if (nextDrawer === drawerMode) return;
    drawerMode = nextDrawer;
    if (root.dataset) root.dataset.wbDrawer = nextDrawer ? 'true' : 'false';
    if (nextDrawer) {
      if (!st.sidebarCollapsed) {
        autoCollapsedByDrawer = true;
        setSidebarCollapsed(true, { fromDrawerAuto: true });
      } else {
        syncBackdrop();
      }
    } else if (autoCollapsedByDrawer && st.sidebarCollapsed) {
      autoCollapsedByDrawer = false;
      setSidebarCollapsed(false, { fromDrawerAuto: true });
    } else {
      syncBackdrop();
    }
  }

  let layoutObserver = null;
  const ResizeObs = globalThis.ResizeObserver;
  if (typeof ResizeObs === 'function') {
    layoutObserver = new ResizeObs((entries) => {
      const w = entries?.[0]?.contentRect?.width;
      if (w) syncContainerLayout(w);
    });
    layoutObserver.observe(root);
  }

  function startSidebarResize(ev) {
    if (drawerMode || st.sidebarCollapsed) return;
    if (ev && typeof ev.button === 'number' && ev.button !== 0) return;
    if (ev && typeof ev.preventDefault === 'function') ev.preventDefault();
    if (activeDragCleanup) activeDragCleanup();
    root.classList.add('is-resizing');
    resizer.classList.add('is-dragging');
    let lastWidth = null;
    let shouldCollapse = false;

    const computeWidth = (moveEv) => {
      const rect =
        typeof root.getBoundingClientRect === 'function' ? root.getBoundingClientRect() : null;
      const rootLeft = rect ? rect.left : 0;
      const rootW = rect && rect.width > 0 ? rect.width : 1200;
      const maxW = Math.max(SIDEBAR_MIN_W, Math.min(SIDEBAR_MAX_W, Math.floor(rootW * 0.42)));
      const raw = (moveEv?.clientX ?? 0) - rootLeft;
      if (raw < SIDEBAR_SNAP_COLLAPSE_W) return { collapse: true, width: SIDEBAR_MIN_W };
      return { collapse: false, width: Math.max(SIDEBAR_MIN_W, Math.min(maxW, raw)) };
    };

    const onMove = (moveEv) => {
      const res = computeWidth(moveEv);
      shouldCollapse = res.collapse;
      if (resizer.dataset) resizer.dataset.snap = res.collapse ? 'collapse' : '';
      if (!res.collapse) {
        lastWidth = res.width;
        applySidebarWidth(res.width);
      }
    };

    const finish = () => {
      if (activeDragCleanup) activeDragCleanup();
      if (shouldCollapse) {
        setSidebarCollapsed(true);
      } else if (lastWidth != null) {
        try {
          globalThis.localStorage?.setItem?.(SIDEBAR_WIDTH_KEY, String(Math.round(lastWidth)));
        } catch {}
      }
    };

    const doc = typeof document !== 'undefined' ? document : null;
    if (doc && typeof doc.addEventListener === 'function') {
      doc.addEventListener('pointermove', onMove);
      doc.addEventListener('pointerup', finish);
      doc.addEventListener('pointercancel', finish);
    }
    activeDragCleanup = () => {
      activeDragCleanup = null;
      root.classList.remove('is-resizing');
      resizer.classList.remove('is-dragging');
      if (resizer.dataset) resizer.dataset.snap = '';
      if (doc && typeof doc.removeEventListener === 'function') {
        doc.removeEventListener('pointermove', onMove);
        doc.removeEventListener('pointerup', finish);
        doc.removeEventListener('pointercancel', finish);
      }
    };
  }

  resizer.addEventListener('pointerdown', startSidebarResize);
  resizer.addEventListener('dblclick', () => {
    try {
      globalThis.localStorage?.removeItem?.(SIDEBAR_WIDTH_KEY);
    } catch {}
    applySidebarWidth(null);
    if (st.sidebarCollapsed) setSidebarCollapsed(false);
  });

  container.textContent = '';
  container.appendChild(root);

  let inspectorCtrl = null;
  let settingsCtrl = null;
  let routingCtrl = null;
  let openDispatchHandle = null;
  let sseReleaseTimer = null;
  let missedEvents = false;
  let pendingFocusJob = null;
  const sseRefreshThrottler = createRefreshThrottler(
    () => {
      if (!st.destroyed && isVisible()) void refreshBoard();
    },
    { minIntervalMs: 150, leadingDelayMs: 180 }
  );

  const visibilityMonitor = createVisibilityMonitor(container, onVis);

  function isVisible() {
    if (st.destroyed) return false;
    return visibilityMonitor.isVisible();
  }

  function stopPoll() {
    if (st.pollTimer) {
      clearTimeout(st.pollTimer);
      st.pollTimer = null;
    }
    sseRefreshThrottler.clear();
  }

  function pollPeriodMs() {
    const hasRunning = st.jobs.some((j) => j.status === 'running');
    if (st.sseConnected) return hasRunning ? SSE_RUNNING_POLL_MS : SSE_IDLE_POLL_MS;
    return hasRunning ? RUNNING_POLL_MS : IDLE_POLL_MS;
  }

  function shouldCatchUp() {
    if (st.missedWhileHidden) return true;
    if (!st.lastRefreshAt) return true;
    return Date.now() - st.lastRefreshAt >= pollPeriodMs();
  }

  function schedulePoll() {
    if (st.pollTimer) {
      clearTimeout(st.pollTimer);
      st.pollTimer = null;
    }
    if (!isVisible()) return;
    st.pollTimer = setTimeout(() => void refreshBoard(), pollPeriodMs());
  }

  function toggleSidebar() {
    setSidebarCollapsed(!st.sidebarCollapsed);
  }

  // Always-recoverable: whenever the sidebar is collapsed, every view (tasks / needs_you /
  // ledger / settings) shows a floating expand button in the stage.
  function renderSidebarExpandAffordance() {
    const existing = stage.querySelector('[data-action="expand-sidebar"]');
    if (!st.sidebarCollapsed) {
      if (existing) existing.remove();
      return;
    }
    if (existing) return;
    const expandBtn = el('button', 'braid-wb-expand-sidebar');
    expandBtn.type = 'button';
    expandBtn.setAttribute('data-action', 'expand-sidebar');
    expandBtn.title = t().wbToggleSidebarTip;
    expandBtn.setAttribute('aria-label', t().wbToggleSidebarTip);
    expandBtn.appendChild(svgNode(SIDEBAR_LEFT_GLYPH_SVG));
    expandBtn.addEventListener('click', toggleSidebar);
    stage.appendChild(expandBtn);
  }

  function toggleQuickTheme() {
    const next = document.documentElement?.dataset?.braidTheme === 'dark' ? 'light' : 'dark';
    st.themeMode = next;
    st.uiPrefs.theme = next;
    applyBraidAppearance(st.palette, st.themeMode, root);
    if (adapter && adapter.patchSettings) void adapter.patchSettings({ ui: { theme: next } });
    renderSidebar();
  }

  function handleDispatched(res) {
    if (st.destroyed || !res || !res.job_id) return;
    st.pendingSelectJobId = res.job_id;
    st.userPickedNav = true;
    if (st.nav !== 'tasks') switchNav('tasks');
    void refreshBoard({ force: true });
  }

  // One entry point for the sidebar action: host overrides win, otherwise mount the shared
  // lightweight dispatch panel when the adapter exposes `sendJob`.
  function openDispatchModal(triggerEl) {
    if (st.destroyed) return false;
    const payload = {
      workspace: st.workspace,
      projectName: st.projectName,
      source: 'workbench',
    };
    const hasPanelHook = Boolean(
      adapter &&
      (typeof adapter.openDispatch === 'function' ||
        typeof adapter.openDispatchModal === 'function')
    );
    const handler =
      (adapter &&
        (hasPanelHook
          ? adapter.openDispatch || adapter.openDispatchModal
          : adapter.onOpenDispatch)) ||
      null;
    if (typeof handler === 'function') {
      try {
        const announce = (res) => {
          if (res && res.job_id) {
            patchSharedUi({ lastDispatchAt: Date.now(), lastDispatchJobId: res.job_id });
          }
        };
        const res = handler(payload);
        if (res === false) {
          showBraidToast(t().wbDispatchNotReady, 'info');
          return false;
        }
        if (!hasPanelHook && res !== true) {
          showBraidToast(t().wbDispatchNotReady, 'info');
        }
        if (res && typeof res.then === 'function') {
          res.then(announce).catch(() => {
            if (!st.destroyed) showBraidToast(t().wbDispatchNotReady, 'error');
          });
        } else announce(res);
        return true;
      } catch {
        showBraidToast(t().wbDispatchNotReady, 'error');
        return false;
      }
    }
    if (adapter && typeof adapter.sendJob === 'function') {
      const trigger =
        triggerEl ||
        (typeof document !== 'undefined' && document.activeElement ? document.activeElement : null);
      if (openDispatchHandle && typeof openDispatchHandle.close === 'function') {
        openDispatchHandle.close();
        openDispatchHandle = null;
      }
      let panel = null;
      panel = openDispatchPanel({
        adapter,
        host,
        source: 'workbench',
        workspace: st.workspace,
        projectName: st.projectName,
        sessionId: null,
        enabledAgents: st.enabledAgents,
        uiPrefs: st.uiPrefs,
        lang: st.lang,
        trigger,
        onDispatched: handleDispatched,
        onClose: () => {
          if (openDispatchHandle === panel) openDispatchHandle = null;
        },
      });
      openDispatchHandle = panel && panel !== false ? panel : null;
      return panel !== false;
    }
    showBraidToast(t().wbDispatchNotReady, 'info');
    return false;
  }

  function selectJob(jobId, exactTurn = false) {
    const entry = st.sessionTree.byTurn.get(jobId);
    const head = entry?.thread.head_job_id;
    if (head && exactTurn) st.selectedTurns.set(head, jobId);
    const saved = st.selectedTurns.get(jobId);
    st.selectedId = saved && st.sessionTree.byTurn.get(saved) === entry ? saved : jobId;
    st.userPickedNav = true;
    patchSharedUi({ selectedJobId: st.selectedId });
    renderSidebar();
    inspectorCtrl?.setJob(st.jobs.find((j) => j.id === st.selectedId));
  }

  function chooseVisibleJob() {
    const groups = workspaces.collectVisibleThreads();
    const current = st.sessionTree.byTurn.get(st.selectedId)?.thread;
    if (!current || !groups.some((g) => g.threads.includes(current))) {
      const first = groups[0]?.threads[0].head_job_id;
      const saved = st.selectedTurns.get(first);
      st.selectedId = saved && st.sessionTree.byTurn.has(saved) ? saved : first || null;
    }
  }

  function locateTask() {
    const selected = st.sessionTree.byTurn.get(st.selectedId);
    if (!selected) return;
    st.collapsedWorkspaces.delete(selected.sess.ws_key);
    st.collapsedSessions.delete(selected.sess.key);
    st.userPickedNav = true;
    st.nav = selected.nav;
    st.lastTaskNav = st.nav;
    st.searchQuery = '';
    st.filter = 'all';
    renderSidebar();
    sidebar.querySelector('.braid-wb-card.is-selected')?.scrollIntoView?.({ block: 'nearest' });
  }

  // A notification click (or any shared focus request) lands the sidebar on the exact card:
  // switch the tab, unfold whatever hides it, select the turn and scroll it into view.
  function focusJobTarget(req) {
    if (!req || !req.jobId) return false;
    const entry = st.sessionTree.byTurn.get(req.jobId);
    if (!entry) {
      // The board has not loaded this job yet. While the tab is hidden we must do ZERO fetching;
      // the request is resolved after the reveal refresh lands the job in `byTurn`.
      pendingFocusJob = req;
      if (isVisible()) void refreshBoard();
      return false;
    }
    pendingFocusJob = null;
    if (st.searchQuery) {
      const filter = st.nav === 'ledger' ? st.filter : 'all';
      const title = formatParentSessionTitle(entry.sess, t());
      if (!threadMatchesFilter(entry.thread, filter, st.searchQuery, title)) {
        if (sidebarUi && typeof sidebarUi.clearSearch === 'function') sidebarUi.clearSearch();
        else st.searchQuery = '';
      }
    }
    const targetNav = entry.nav || req.nav || 'tasks';
    st.userPickedNav = true;
    if (st.nav !== targetNav) switchNav(targetNav);
    if (entry.sess?.ws_key) st.collapsedWorkspaces.delete(entry.sess.ws_key);
    if (entry.sess?.key) st.collapsedSessions.delete(entry.sess.key);
    st.sidebarCollapsed = false;
    if (req.jobId !== entry.thread.head_job_id) st.expandedTurns.add(entry.thread.head_job_id);
    selectJob(req.jobId, true);
    renderSidebar();
    sidebarUi?.scrollCardIntoView?.(entry.thread.head_job_id || req.jobId);
    return true;
  }

  // Multi-workspace aggregation owns the visible-thread tree and the per-trajectory batch routing.
  const workspaces = createWorkbenchWorkspaces({
    st,
    t,
    adapter,
    onRerender: () => renderSidebar(),
    onRefresh: () => void refreshBoard(),
  });

  // The sidebar owns its own DOM skeleton and reconciles it in place on every refresh.
  const sidebarUi = createWorkbenchSidebar({
    st,
    t,
    sidebar,
    adapter,
    toggleSidebar,
    toggleQuickTheme,
    openDispatchModal,
    locateTask,
    selectJob,
    switchNav,
    runBatchArchive: workspaces.runBatchArchive,
    runBatchDelete: workspaces.runBatchDelete,
    refreshBoard,
    collectVisibleThreads: workspaces.collectVisibleThreads,
    collectVisibleWorkspaces: workspaces.collectVisibleWorkspaces,
    renderSidebarExpandAffordance,
    onSearchKeyDown: (ev, input) => handleSearchKeyDown(ev, input),
    onActivateThread: () => focusInspectorEntry(),
    onShowArchived: () => {
      st.userPickedNav = true;
      switchNav('ledger');
    },
    onShowTasks: () => {
      st.userPickedNav = true;
      switchNav('tasks');
    },
    onSwitchWorkspace: () => {
      if (adapter && typeof adapter.openWorkspacePicker === 'function') {
        adapter.openWorkspacePicker({ workspace: st.workspace });
        return;
      }
      st.userPickedNav = true;
      st.settingsTab = 'sessions';
      switchNav('settings');
    },
    onLangPicked: () => {
      writeSavedLang(st.lang);
      if (inspectorCtrl) inspectorCtrl.refresh();
      if (settingsCtrl) switchNav('settings');
      if (routingCtrl) routingCtrl.setLang(st.lang);
    },
  });

  function renderSidebar() {
    if (st.destroyed) return;
    sidebarUi.render();
  }

  function switchNav(next) {
    st.selectMode = false;
    st.selectedThreadIds.clear();
    st.batchDeleteArmed = false;
    st.batchDeleteArmedFor = '';
    const nextNav = ['settings', 'routing', 'ledger', 'needs_you', 'completed'].includes(next)
      ? next
      : 'tasks';
    const isSystemNav = nextNav === 'settings' || nextNav === 'routing';
    if (!isSystemNav) st.lastTaskNav = nextNav;
    st.nav = nextNav;
    if (sidebarUi && typeof sidebarUi.resetScroll === 'function') sidebarUi.resetScroll();
    if (inspectorCtrl) {
      inspectorCtrl.destroy();
      inspectorCtrl = null;
    }
    if (settingsCtrl) {
      settingsCtrl.destroy();
      settingsCtrl = null;
    }
    if (routingCtrl) {
      routingCtrl.destroy();
      routingCtrl = null;
    }
    stage.textContent = '';
    if (isSystemNav) stage.classList.add('is-scroll');
    else stage.classList.remove('is-scroll');
    if (!isSystemNav) {
      inspectorCtrl = createInspectorController(stage, {
        adapter,
        diffCache: st.diffCache,
        isSseLive: () => !st.destroyed && st.sseConnected,
        getLang: () => st.lang,
        getEnabledAgents: () => st.enabledAgents,
        getUiPrefs: () => st.uiPrefs,
        getParentTitle: (job) => findParentSessionTitleForJob(st.sessionTree, job, t()),
        onNewDelegation: openDispatchModal,
        getNav: () => st.nav,
        onShowArchived: () => {
          st.userPickedNav = true;
          switchNav('ledger');
        },
        onShowTasks: () => {
          st.userPickedNav = true;
          switchNav('tasks');
        },
        onSwitchWorkspace: () => {
          if (adapter && typeof adapter.openWorkspacePicker === 'function') {
            adapter.openWorkspacePicker({ workspace: st.workspace });
            return;
          }
          st.userPickedNav = true;
          st.settingsTab = 'sessions';
          switchNav('settings');
        },
        onSelectJobId: (id) => selectJob(id, true),
        onDeleted: () => {
          st.selectedId = null;
          void refreshBoard();
        },
        onChanged: (nextJobId) => {
          if (typeof nextJobId === 'string' && nextJobId) st.selectedId = nextJobId;
          void refreshBoard();
        },
      });
      chooseVisibleJob();
      renderSidebar();
      inspectorCtrl.setJob(st.jobs.find((j) => j.id === st.selectedId));
    } else if (st.nav === 'routing') {
      renderSidebar();
      loadUiPrefsOnce(st, adapter, (ui) => {
        if (ui.palette) st.palette = ui.palette;
        if (ui.theme) st.themeMode = ui.theme;
        applyBraidAppearance(st.palette, st.themeMode, root);
      });
      routingCtrl = mountRoutingPanel(stage, adapter, {
        embedded: true,
        initialEnabledAgents: st.enabledAgents,
        initialUiPrefs: st.uiPrefs,
        onSettingsChanged: (res) => {
          if (res && res.enabled_agents) {
            st.enabledAgents = Object.assign(defaultEnabledAgents(), res.enabled_agents);
          }
          void refreshBoard();
        },
      });
    } else {
      renderSidebar();
      loadUiPrefsOnce(st, adapter, (ui) => {
        if (ui.palette) st.palette = ui.palette;
        if (ui.theme) st.themeMode = ui.theme;
        applyBraidAppearance(st.palette, st.themeMode, root);
      });
      settingsCtrl = mountSettings(stage, adapter, {
        embedded: true,
        initialTab: st.settingsTab || 'agents',
        initialEnabledAgents: st.enabledAgents,
        initialUiPrefs: st.uiPrefs,
        onSettingsChanged: (res) => {
          if (res && res.enabled_agents) {
            st.enabledAgents = Object.assign(defaultEnabledAgents(), res.enabled_agents);
          }
          if (res && res.config && res.config.ui) {
            st.uiPrefs = Object.assign({}, st.uiPrefs, res.config.ui);
            if (res.config.ui.palette) st.palette = res.config.ui.palette;
            if (res.config.ui.theme) st.themeMode = res.config.ui.theme;
            applyBraidAppearance(st.palette, st.themeMode, root);
          }
          void refreshBoard();
        },
      });
      st.settingsTab = 'agents';
    }
    renderSidebarExpandAffordance();
  }

  function applyBoard(merged, opts) {
    const partial = Boolean(opts && opts.partial);
    const prev = (opts && opts.prevStatuses) || new Map(st.jobs.map((j) => [j.id, j.status]));
    const notified = opts && opts.notified;
    Object.assign(st, merged);
    // 全局入口可能在首个任务出现前打开，此时只有后续加载的工作区有名称。
    if (st.workspaceBoards.length === 1) st.projectName = st.workspaceBoards[0].label;
    st.lastRefreshAt = Date.now();
    for (const job of st.jobs) {
      if (prev.get(job.id) === 'running' && !isLiveRunning(job.status)) {
        if (notified) {
          if (notified.has(job.id)) continue;
          notified.add(job.id);
        }
        notifyBraidJobFinished(job, st.uiPrefs, t());
      }
    }
    const { stats, byTurn } = st.sessionTree;
    if (!st.userPickedNav && st.nav !== 'settings' && st.nav !== 'routing') {
      st.nav = stats.tasks
        ? 'tasks'
        : stats.needs_you
          ? 'needs_you'
          : stats.completed
            ? 'completed'
            : 'tasks';
      st.lastTaskNav = st.nav;
    }
    // While secondary workspaces catch up, keep the reader's selection, tab and scroll intact.
    const keepSelection = partial && Boolean(st.selectedId) && !byTurn.has(st.selectedId);
    if (!keepSelection) {
      if (!byTurn.has(st.selectedId)) chooseVisibleJob();
      if (st.pendingSelectJobId && byTurn.has(st.pendingSelectJobId)) {
        const pendingId = st.pendingSelectJobId;
        st.pendingSelectJobId = null;
        const entry = byTurn.get(pendingId);
        st.selectedId = pendingId;
        st.userPickedNav = true;
        st.nav = entry.nav;
        patchSharedUi({ selectedJobId: pendingId });
      }
    }
    renderSidebar();
    if (!keepSelection) {
      const selectedJob = st.jobs.find((j) => j.id === st.selectedId);
      if (selectedJob) inspectorCtrl?.setJob(selectedJob);
    }
    if (pendingFocusJob && byTurn.has(pendingFocusJob.jobId)) {
      const req = pendingFocusJob;
      pendingFocusJob = null;
      focusJobTarget(req);
    }
  }

  function sanitizeBoardError(err) {
    const raw =
      (err && typeof err === 'object' && (err.message || err.error || err.reason)) ||
      (typeof err === 'string' ? err : '');
    return String(raw || '')
      .replace(/[\r\n\t]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 180);
  }

  async function refreshBoard(opts) {
    if (st.destroyed || !adapter?.fetchBoard || (!opts?.force && !isVisible())) return;
    if (st.inFlight) {
      st.queuedRefresh = true;
      return;
    }
    st.inFlight = true;
    try {
      const prefetchedTraj = workspaces.prefetchTrajectories();
      const board = await adapter.fetchBoard({ scope: 'workspace' });
      if (st.destroyed) return;
      if (!board || board.ok === false) {
        st.boardError = sanitizeBoardError(board) || t().wbBoardLoadFailed;
        renderSidebar();
        return;
      }
      st.boardError = '';
      st.projectName = board.project?.name || '';
      if (typeof board.workspace === 'string') {
        st.workspace = board.workspace;
        patchSharedUi({ workspace: st.workspace });
      }
      applyBoardPrefs(st, board.ui);
      if (board.enabled_agents)
        st.enabledAgents = Object.assign(defaultEnabledAgents(), board.enabled_agents);
      await workspaces.loadBoard(board, applyBoard, prefetchedTraj);
    } catch (err) {
      if (!st.destroyed) {
        st.boardError = sanitizeBoardError(err) || t().wbBoardLoadFailed;
        renderSidebar();
      }
    } finally {
      st.inFlight = false;
      if (!st.destroyed && st.queuedRefresh) {
        st.queuedRefresh = false;
        void refreshBoard();
      } else {
        st.queuedRefresh = false;
        schedulePoll();
      }
    }
  }

  function hasOpenOverlay() {
    if (openDispatchHandle) return true;
    if (typeof document === 'undefined') return false;
    if (
      typeof document.querySelector === 'function' &&
      document.querySelector('.braid-modal-overlay, .braid-dispatch-overlay, [role="dialog"]')
    ) {
      return true;
    }
    const body = document.body;
    if (body && typeof body.querySelector === 'function') {
      if (
        body.querySelector('.braid-modal-overlay') ||
        body.querySelector('.braid-dispatch-overlay')
      ) {
        return true;
      }
    }
    for (const hostNode of [container, root]) {
      if (!hostNode || typeof hostNode.querySelector !== 'function') continue;
      if (
        hostNode.querySelector('.braid-modal-overlay') ||
        hostNode.querySelector('.braid-dispatch-overlay')
      ) {
        return true;
      }
    }
    return false;
  }

  function hasOpenModelMenu() {
    if (
      typeof document !== 'undefined' &&
      typeof document.querySelector === 'function' &&
      document.querySelector('.braid-model-popover')
    ) {
      return true;
    }
    const body = typeof document !== 'undefined' ? document.body : null;
    if (
      body &&
      typeof body.querySelector === 'function' &&
      body.querySelector('.braid-model-popover')
    ) {
      return true;
    }
    for (const hostNode of [container, root]) {
      if (
        hostNode &&
        typeof hostNode.querySelector === 'function' &&
        hostNode.querySelector('.braid-model-popover')
      ) {
        return true;
      }
    }
    return false;
  }

  function focusInspectorEntry() {
    if (!stage) return false;
    const followup =
      typeof stage.querySelector === 'function'
        ? stage.querySelector('.braid-followup-input')
        : null;
    if (followup && typeof followup.focus === 'function') {
      followup.focus();
      return true;
    }
    const main =
      typeof stage.querySelector === 'function' ? stage.querySelector('.braid-ins-main') : null;
    const fallback = main || stage;
    if (fallback && typeof fallback.focus === 'function') {
      if (typeof fallback.tabIndex !== 'number' || fallback.tabIndex < 0) fallback.tabIndex = -1;
      fallback.focus();
      return true;
    }
    return false;
  }

  function visibleHeadJobIds() {
    const flat = [];
    for (const g of workspaces.collectVisibleThreads()) {
      for (const th of g.threads) flat.push(th.head_job_id);
    }
    return flat;
  }

  function handleSearchKeyDown(ev, input) {
    if (!ev || (ev.key !== 'Escape' && ev.key !== 'Enter')) return false;
    if (ev.__braidSearchKeyHandled) return true;
    ev.__braidSearchKeyHandled = true;
    if (ev.key === 'Escape') {
      ev.preventDefault?.();
      ev.stopPropagation?.();
      const value = String((input && input.value) || st.searchQuery || '');
      if (value.trim()) {
        if (sidebarUi && typeof sidebarUi.clearSearch === 'function') sidebarUi.clearSearch();
        else {
          st.searchQuery = '';
          if (input) input.value = '';
          renderSidebar();
          focusSafe(input);
        }
      } else if (input && typeof input.blur === 'function') {
        input.blur();
      }
      return true;
    }
    if (ev.isComposing) return true;
    ev.preventDefault?.();
    ev.stopPropagation?.();
    const flat = visibleHeadJobIds();
    if (flat.length > 0) {
      const entry = st.sessionTree.byTurn.get(st.selectedId);
      const currentHead = entry?.thread?.head_job_id;
      if (!currentHead || !flat.includes(currentHead)) selectJob(flat[0]);
      focusInspectorEntry();
    }
    return true;
  }

  function onKeyDown(ev) {
    if (st.destroyed || !ev) return;
    if (hasOpenOverlay()) return;
    const target =
      ev.target ||
      (typeof document !== 'undefined' && document.activeElement ? document.activeElement : null);
    const tag = target && target.tagName ? String(target.tagName).toLowerCase() : '';
    const typing =
      tag === 'input' ||
      tag === 'textarea' ||
      tag === 'select' ||
      Boolean(target && target.isContentEditable);
    const isSearchInput = Boolean(
      target &&
      target.classList &&
      typeof target.classList.contains === 'function' &&
      target.classList.contains('braid-wb-search')
    );
    if (st.nav === 'settings' || st.nav === 'routing') {
      if (ev.key === 'Escape' && !typing && !hasOpenModelMenu()) {
        ev.preventDefault?.();
        switchNav(st.lastTaskNav || 'tasks');
      }
      return;
    }
    if (isSearchInput && handleSearchKeyDown(ev, target)) return;
    if (ev.key === 'Escape') {
      if (inspectorCtrl) inspectorCtrl.closeAside();
      if (typing && target && typeof target.blur === 'function') {
        ev.preventDefault?.();
        target.blur();
      }
      return;
    }
    if (ev.key === '/' && !typing) {
      ev.preventDefault?.();
      sidebarUi.focusSearch();
      return;
    }
    if (ev.key === 'a' && !typing && !ev.ctrlKey && !ev.metaKey) {
      const waiting = workspaces.collectNeedsYouThreads();
      if (waiting.length > 0) {
        ev.preventDefault?.();
        const curIdx = waiting.findIndex((th) => th.head_job_id === st.selectedId);
        const targetThread = waiting[(curIdx + 1) % waiting.length];
        if (st.nav !== 'needs_you') switchNav('needs_you');
        selectJob(targetThread.head_job_id);
      }
      return;
    }
    if (
      (ev.key === 'ArrowDown' || ev.key === 'ArrowUp' || ev.key === 'j' || ev.key === 'k') &&
      !typing
    ) {
      const flat = visibleHeadJobIds();
      if (flat.length === 0) return;
      if (ev.key === 'ArrowDown' || ev.key === 'ArrowUp') ev.preventDefault?.();
      const idx = flat.indexOf(st.selectedId);
      const isDown = ev.key === 'ArrowDown' || ev.key === 'j';
      const nextIdx = isDown
        ? Math.min(flat.length - 1, idx + 1)
        : Math.max(0, idx <= 0 ? 0 : idx - 1);
      selectJob(flat[nextIdx]);
      return;
    }
    if (
      ev.key === 'Enter' &&
      !typing &&
      !ev.ctrlKey &&
      !ev.metaKey &&
      tag !== 'button' &&
      tag !== 'a' &&
      tag !== 'summary'
    ) {
      ev.preventDefault?.();
      focusInspectorEntry();
    }
  }

  function onVis(visible) {
    if (st.destroyed) return;
    if (visible === false) {
      stopPoll();
      st.missedWhileHidden = true;
      if (!sseReleaseTimer) {
        sseReleaseTimer = setTimeout(() => {
          sseReleaseTimer = null;
          if (unsubEvents) {
            unsubEvents();
            unsubEvents = null;
          }
        }, SSE_RELEASE_GRACE_MS);
      }
      return;
    }
    if (sseReleaseTimer) {
      clearTimeout(sseReleaseTimer);
      sseReleaseTimer = null;
    }
    if (!unsubEvents) unsubEvents = attachEvents();
    // Reveal: one catch-up refresh when the paused window may have missed events.
    const catchUp = shouldCatchUp();
    st.missedWhileHidden = false;
    if (catchUp) void refreshBoard();
    else schedulePoll();
  }

  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    document.addEventListener('keydown', onKeyDown);
  }

  const unsub =
    adapter && typeof adapter.subscribe === 'function'
      ? adapter.subscribe((patch) => {
          if (st.destroyed) return;
          if (patch && patch.workspaceLabel) st.workspace = patch.workspaceLabel;
          if (isVisible()) void refreshBoard();
        })
      : null;

  function attachEvents() {
    if (!adapter || typeof adapter.subscribeEvents !== 'function') return null;
    return adapter.subscribeEvents(
      (payload) => {
        if (st.destroyed || !isVisible()) return;
        inspectorCtrl?.notifyBoardEvent(payload);
        if (
          payload?.timelineOnly &&
          payload.jobIds?.length &&
          payload.jobIds.every((id) => st.sessionTree.byTurn.has(id))
        )
          return;
        sseRefreshThrottler.trigger();
      },
      (connected) => {
        if (!connected && st.sseConnected) missedEvents = true;
        st.sseConnected = Boolean(connected);
        if (!st.destroyed) {
          if (inspectorCtrl && typeof inspectorCtrl.setSseLive === 'function') {
            inspectorCtrl.setSseLive(st.sseConnected);
          }
          if (connected && missedEvents) {
            missedEvents = false;
            void refreshBoard();
          } else schedulePoll();
        }
      }
    );
  }
  const unsubSharedUi = subscribeSharedUi((next, prev) => {
    if (st.destroyed) return;
    if (Boolean(next.updateAvailable) !== Boolean(prev.updateAvailable)) {
      st.updateAvailable = Boolean(next.updateAvailable);
      renderSidebar();
    }
    if (next.lang && next.lang !== prev.lang && next.lang !== st.lang) {
      st.lang = next.lang;
      renderSidebar();
      if (inspectorCtrl) inspectorCtrl.refresh();
    }
    if (
      next.lastArchiveAt &&
      next.lastArchiveAt !== prev.lastArchiveAt &&
      next.archiveOrigin !== 'workbench'
    ) {
      if (isVisible()) void refreshBoard();
      else renderSidebar();
    }
    if (next.lastDispatchAt && next.lastDispatchAt !== prev.lastDispatchAt) {
      if (isVisible()) void refreshBoard();
    }
    if (next.focusJob && next.focusJob !== prev.focusJob) {
      focusJobTarget(next.focusJob);
    }
  });

  let unsubEvents = isVisible() ? attachEvents() : null;

  switchNav('tasks');
  // Mounted hidden: the visibilitychange handler performs the first refresh on reveal.
  if (isVisible()) void refreshBoard();

  return {
    refresh: () => void refreshBoard(),
    openDispatch: openDispatchModal,
    setNav: (navName) => {
      st.userPickedNav = true;
      switchNav(navName);
    },
    destroy() {
      if (st.destroyed) return;
      st.destroyed = true;
      pendingFocusJob = null;
      sseRefreshThrottler.cancel();
      stopPoll();
      visibilityMonitor.destroy();
      stopTheme();
      if (sseReleaseTimer) {
        clearTimeout(sseReleaseTimer);
        sseReleaseTimer = null;
      }
      if (unsub) unsub();
      if (unsubSharedUi) unsubSharedUi();
      if (unsubEvents) {
        unsubEvents();
        unsubEvents = null;
      }
      if (activeDragCleanup) activeDragCleanup();
      if (layoutObserver) {
        layoutObserver.disconnect();
        layoutObserver = null;
      }
      if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
        document.removeEventListener('keydown', onKeyDown);
      }
      if (inspectorCtrl) {
        inspectorCtrl.destroy();
        inspectorCtrl = null;
      }
      if (settingsCtrl) {
        settingsCtrl.destroy();
        settingsCtrl = null;
      }
      if (routingCtrl) {
        routingCtrl.destroy();
        routingCtrl = null;
      }
      if (openDispatchHandle && typeof openDispatchHandle.close === 'function') {
        openDispatchHandle.close();
        openDispatchHandle = null;
      }
      if (sidebarUi && typeof sidebarUi.destroy === 'function') sidebarUi.destroy();
      if (workspaces && typeof workspaces.destroy === 'function') workspaces.destroy();
      st.jobs = [];
      st.workspaceBoards = [];
      st.sessionTree = { sessions: [], stats: {}, byTurn: new Map() };
      st.selectedTurns.clear();
      st.expandedTurns.clear();
      st.collapsedSessions.clear();
      st.collapsedWorkspaces.clear();
      st.selectedThreadIds.clear();
      st.diffCache.clear();
      container.textContent = '';
    },
  };
}
