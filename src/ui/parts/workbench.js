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
    userPickedNav: false,
    sidebarCollapsed: false,
    workspace: initial.workspaceLabel || '',
    projectName: '',
    jobs: [],
    workspaceBoards: [],
    sessionTree: { sessions: [], stats: {}, byTurn: new Map() },
    selectedTurns: new Map(),
    collapsedSessions: new Set(),
    collapsedWorkspaces: new Set(),
    enabledAgents: defaultEnabledAgents(),
    uiPrefs: { groupThreads: true, notifyOnFinish: false, soundOnFinish: 'off' },
    selectedId: null,
    selectMode: false,
    selectedThreadIds: new Set(),
    batchArchiving: false,
    batchDeleting: false,
    batchDeleteArmed: false,
    batchDeleteArmedFor: '',
    filter: 'all',
    query: '',
    sseConnected: false,
    sseRefreshTimer: null,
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

  const sidebar = el('aside', 'braid-wb-sidebar');
  const stage = el('main', 'braid-wb-stage');
  root.appendChild(sidebar);
  root.appendChild(stage);

  container.textContent = '';
  container.appendChild(root);

  let inspectorCtrl = null;
  let settingsCtrl = null;
  let sseReleaseTimer = null;
  let missedEvents = false;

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
    if (st.sseRefreshTimer) {
      clearTimeout(st.sseRefreshTimer);
      st.sseRefreshTimer = null;
    }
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
    st.sidebarCollapsed = !st.sidebarCollapsed;
    if (st.sidebarCollapsed) sidebar.classList.add('is-collapsed');
    else sidebar.classList.remove('is-collapsed');
    renderSidebarExpandAffordance();
    if (inspectorCtrl) inspectorCtrl.refresh();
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
    st.query = '';
    st.filter = 'all';
    renderSidebar();
    sidebar.querySelector('.braid-wb-card.is-selected')?.scrollIntoView?.({ block: 'nearest' });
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
    locateTask,
    selectJob,
    switchNav,
    runBatchArchive: workspaces.runBatchArchive,
    runBatchDelete: workspaces.runBatchDelete,
    refreshBoard,
    collectVisibleThreads: workspaces.collectVisibleThreads,
    collectVisibleWorkspaces: workspaces.collectVisibleWorkspaces,
    renderSidebarExpandAffordance,
    onLangPicked: () => {
      writeSavedLang(st.lang);
      if (inspectorCtrl) inspectorCtrl.refresh();
      if (settingsCtrl) switchNav('settings');
    },
  });

  function renderSidebar() {
    sidebarUi.render();
  }

  function switchNav(next) {
    st.selectMode = false;
    st.selectedThreadIds.clear();
    st.batchDeleteArmed = false;
    st.batchDeleteArmedFor = '';
    st.nav = ['settings', 'ledger', 'needs_you', 'completed'].includes(next) ? next : 'tasks';
    if (inspectorCtrl) {
      inspectorCtrl.destroy();
      inspectorCtrl = null;
    }
    if (settingsCtrl) {
      settingsCtrl.destroy();
      settingsCtrl = null;
    }
    stage.textContent = '';
    if (st.nav === 'settings') stage.classList.add('is-scroll');
    else stage.classList.remove('is-scroll');
    if (st.nav !== 'settings') {
      inspectorCtrl = createInspectorController(stage, {
        adapter,
        isSseLive: () => !st.destroyed && st.sseConnected,
        getLang: () => st.lang,
        getEnabledAgents: () => st.enabledAgents,
        getParentTitle: (job) => findParentSessionTitleForJob(st.sessionTree, job, t()),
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
    } else {
      renderSidebar();
      loadUiPrefsOnce(st, adapter, (ui) => {
        if (ui.palette) st.palette = ui.palette;
        if (ui.theme) st.themeMode = ui.theme;
        applyBraidAppearance(st.palette, st.themeMode, root);
      });
      settingsCtrl = mountSettings(stage, adapter, {
        initialEnabledAgents: st.enabledAgents,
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
    }
    renderSidebarExpandAffordance();
  }

  function applyBoard(merged) {
    const prev = new Map(st.jobs.map((j) => [j.id, j.status]));
    Object.assign(st, merged);
    // 全局入口可能在首个任务出现前打开，此时只有后续加载的工作区有名称。
    if (st.workspaceBoards.length === 1) st.projectName = st.workspaceBoards[0].label;
    st.lastRefreshAt = Date.now();
    for (const job of st.jobs) {
      if (prev.get(job.id) === 'running' && !isLiveRunning(job.status)) {
        notifyBraidJobFinished(job, st.uiPrefs, t());
      }
    }
    const { stats, byTurn } = st.sessionTree;
    if (!st.userPickedNav && st.nav !== 'settings') {
      st.nav = stats.tasks
        ? 'tasks'
        : stats.needs_you
          ? 'needs_you'
          : stats.completed
            ? 'completed'
            : 'tasks';
    }
    if (!byTurn.has(st.selectedId)) chooseVisibleJob();
    renderSidebar();
    inspectorCtrl?.setJob(st.jobs.find((j) => j.id === st.selectedId));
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
      if (st.destroyed || !board) return;
      st.projectName = board.project?.name || '';
      if (typeof board.workspace === 'string') {
        st.workspace = board.workspace;
        patchSharedUi({ workspace: st.workspace });
      }
      applyBoardPrefs(st, board.ui);
      if (board.enabled_agents)
        st.enabledAgents = Object.assign(defaultEnabledAgents(), board.enabled_agents);
      await workspaces.loadBoard(board, applyBoard, prefetchedTraj);
    } catch {
      if (!st.destroyed) renderSidebar();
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

  function onKeyDown(ev) {
    if (st.destroyed || !ev) return;
    if (ev.key === 'Escape' && inspectorCtrl) {
      inspectorCtrl.closeAside();
      return;
    }
    if (st.nav === 'settings') return;
    const tag = ev.target && ev.target.tagName ? String(ev.target.tagName).toLowerCase() : '';
    const typing = tag === 'input' || tag === 'textarea';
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
        const target = waiting[(curIdx + 1) % waiting.length];
        if (st.nav !== 'needs_you') switchNav('needs_you');
        selectJob(target.head_job_id);
      }
      return;
    }
    if (
      (ev.key === 'ArrowDown' || ev.key === 'ArrowUp' || ev.key === 'j' || ev.key === 'k') &&
      !typing
    ) {
      const flat = [];
      for (const g of workspaces.collectVisibleThreads())
        for (const th of g.threads) flat.push(th.head_job_id);
      if (flat.length === 0) return;
      const idx = flat.indexOf(st.selectedId);
      const isDown = ev.key === 'ArrowDown' || ev.key === 'j';
      const nextIdx = isDown
        ? Math.min(flat.length - 1, idx + 1)
        : Math.max(0, idx <= 0 ? 0 : idx - 1);
      selectJob(flat[nextIdx]);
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
        if (!st.sseRefreshTimer) {
          st.sseRefreshTimer = setTimeout(() => {
            st.sseRefreshTimer = null;
            if (!st.destroyed && isVisible()) void refreshBoard();
          }, 150);
        }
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
    if (next.lang && next.lang !== prev.lang && next.lang !== st.lang) {
      st.lang = next.lang;
      renderSidebar();
      if (inspectorCtrl) inspectorCtrl.refresh();
    }
  });

  let unsubEvents = isVisible() ? attachEvents() : null;

  switchNav('tasks');
  // Mounted hidden: the visibilitychange handler performs the first refresh on reveal.
  if (isVisible()) void refreshBoard();

  return {
    refresh: () => void refreshBoard(),
    setNav: (navName) => {
      st.userPickedNav = true;
      switchNav(navName);
    },
    destroy() {
      st.destroyed = true;
      stopPoll();
      visibilityMonitor.destroy();
      stopTheme();
      if (sseReleaseTimer) {
        clearTimeout(sseReleaseTimer);
        sseReleaseTimer = null;
      }
      if (unsub) unsub();
      if (unsubSharedUi) unsubSharedUi();
      if (unsubEvents) unsubEvents();
      if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
        document.removeEventListener('keydown', onKeyDown);
      }
      if (inspectorCtrl) inspectorCtrl.destroy();
      if (settingsCtrl) settingsCtrl.destroy();
      container.textContent = '';
    },
  };
}
