function mountWorkbench(container, adapter) {
  if (!container) throw new Error('BraidBoard.mountWorkbench requires a container element');
  const host = adapter && adapter.host === 'dsh' ? 'dsh' : 'agy';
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
    sessionTree: {
      sessions: [],
      stats: { total: 0, active: 0, archived: 0, running: 0, attention: 0 },
    },
    collapsedSessions: new Set(),
    enabledAgents: defaultEnabledAgents(),
    uiPrefs: { groupThreads: true, notifyOnFinish: false, soundOnFinish: 'off' },
    selectedId: null,
    selectMode: false,
    selectedThreadIds: new Set(),
    batchArchiving: false,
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

  const sidebar = el('aside', 'braid-wb-sidebar');
  const stage = el('main', 'braid-wb-stage');
  root.appendChild(sidebar);
  root.appendChild(stage);

  container.textContent = '';
  container.appendChild(root);

  let inspectorCtrl = null;
  let settingsCtrl = null;
  let sseReleaseTimer = null;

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

  async function runBatchArchive(ids, archived) {
    if (!adapter || typeof adapter.archiveJobs !== 'function' || st.batchArchiving) return;
    const cleanIds = [...new Set((ids || []).filter(Boolean))];
    if (cleanIds.length === 0) return;
    const tr = t();
    st.batchArchiving = true;
    renderSidebar();
    try {
      const res = await adapter.archiveJobs({
        ids: cleanIds,
        includeThread: true,
        archived: Boolean(archived),
      });
      if (res && res.ok) {
        const count = Array.isArray(res.updated) ? res.updated.length : cleanIds.length;
        st.selectMode = false;
        st.selectedThreadIds.clear();
        showBraidToast(
          archived ? tr.batchArchivedToast(count) : tr.batchUnarchivedToast(count),
          'ok'
        );
        void refreshBoard();
      } else {
        showBraidToast((res && res.error) || tr.diffReviewErrToast, 'error');
      }
    } catch (err) {
      showBraidToast((err && err.message) || tr.diffReviewErrToast, 'error');
    } finally {
      st.batchArchiving = false;
      if (!st.destroyed) renderSidebar();
    }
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
    const next = st.themeMode === 'dark' ? 'light' : 'dark';
    st.themeMode = next;
    applyBraidAppearance(st.palette, st.themeMode, root);
    if (adapter && adapter.patchSettings) void adapter.patchSettings({ ui: { theme: next } });
    renderSidebar();
  }

  function selectJob(jobId) {
    st.selectedId = jobId || null;
    if (st.nav === 'settings') {
      switchNav('tasks');
      return;
    }
    renderSidebar();
    if (inspectorCtrl) {
      const job = st.jobs.find((j) => j.id === st.selectedId) || null;
      inspectorCtrl.setJob(job);
    }
  }

  function collectBucketThreads(predicate) {
    const out = [];
    for (const sess of (st.sessionTree && st.sessionTree.sessions) || []) {
      for (const th of sess.threads || []) {
        if (predicate(th)) out.push(th);
      }
    }
    out.sort((a, b) => String(b.latest_at || '').localeCompare(String(a.latest_at || '')));
    return out;
  }

  function collectNeedsYouThreads() {
    return collectBucketThreads(isNeedsYouThread);
  }

  function collectVisibleThreads() {
    const isLedger = st.nav === 'ledger';
    const isNeedsYou = st.nav === 'needs_you';
    const isCompleted = st.nav === 'completed';
    const tr = t();
    const groups = [];
    for (const sess of (st.sessionTree && st.sessionTree.sessions) || []) {
      const sTitle = formatParentSessionTitle(sess, tr);
      const threads = (sess.threads || []).filter((th) => {
        if (isLedger) {
          if (!th.archived) return false;
          return threadMatchesFilter(th, st.filter, st.query, sTitle);
        }
        if (isNeedsYou) {
          if (!isNeedsYouThread(th)) return false;
          return threadMatchesFilter(th, 'all', st.query, sTitle);
        }
        if (isCompleted) {
          if (!isCompletedThread(th)) return false;
          return threadMatchesFilter(th, 'all', st.query, sTitle);
        }
        if (!isRunningThread(th)) return false;
        return threadMatchesFilter(th, 'all', st.query, sTitle);
      });
      if (threads.length > 0) groups.push({ sess, title: sTitle, threads });
    }
    return groups;
  }

  // The sidebar owns its own DOM skeleton and reconciles it in place on every refresh.
  const sidebarUi = createWorkbenchSidebar({
    st,
    t,
    sidebar,
    adapter,
    toggleSidebar,
    toggleQuickTheme,
    selectJob,
    switchNav,
    runBatchArchive,
    refreshBoard,
    collectVisibleThreads,
    collectBucketThreads,
    collectNeedsYouThreads,
    renderSidebarExpandAffordance,
    onLangPicked: () => {
      if (inspectorCtrl) inspectorCtrl.refresh();
      if (settingsCtrl) switchNav('settings');
    },
  });

  function renderSidebar() {
    sidebarUi.render();
  }

  // UI prefs (grouping / notifications / palette) load when Settings is first opened, so the
  // workbench's first paint never fires a settings:get on its own.
  function switchNav(next) {
    st.selectMode = false;
    st.selectedThreadIds.clear();
    st.nav =
      next === 'settings'
        ? 'settings'
        : next === 'ledger'
          ? 'ledger'
          : next === 'needs_you'
            ? 'needs_you'
            : next === 'completed'
              ? 'completed'
              : 'tasks';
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
    renderSidebar();
    if (st.nav !== 'settings') {
      inspectorCtrl = createInspectorController(stage, {
        adapter,
        isSseLive: () => !st.destroyed && st.sseConnected,
        getLang: () => st.lang,
        getEnabledAgents: () => st.enabledAgents,
        getParentTitle: (job) => findParentSessionTitleForJob(st.sessionTree, job, t()),
        onSelectJobId: (id) => selectJob(id),
        onDeleted: () => {
          st.selectedId = null;
          void refreshBoard();
        },
        onChanged: (nextJobId) => {
          if (typeof nextJobId === 'string' && nextJobId) st.selectedId = nextJobId;
          void refreshBoard();
        },
      });
      const visible = collectVisibleThreads();
      const firstId =
        visible[0] && visible[0].threads[0] ? visible[0].threads[0].head_job_id : null;
      const visibleIds = new Set();
      for (const g of visible) {
        for (const th of g.threads) {
          visibleIds.add(th.head_job_id);
          for (const turnId of th.turn_ids || []) visibleIds.add(turnId);
        }
      }
      const selectedJob =
        (visibleIds.has(st.selectedId) ? st.jobs.find((j) => j.id === st.selectedId) : null) ||
        (firstId ? st.jobs.find((j) => j.id === firstId) : null) ||
        null;
      st.selectedId = selectedJob ? selectedJob.id : null;
      renderSidebar();
      inspectorCtrl.setJob(selectedJob);
    } else {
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

  async function refreshBoard(opts) {
    if (st.destroyed || !adapter || !adapter.fetchBoard) return;
    if (!(opts && opts.force) && !isVisible()) return;
    if (st.inFlight) {
      st.queuedRefresh = true;
      return;
    }
    st.inFlight = true;
    try {
      const prevStatuses = new Map(st.jobs.map((j) => [j.id, j.status]));
      const board = await adapter.fetchBoard({ scope: 'workspace' });
      if (st.destroyed) return;
      st.lastRefreshAt = Date.now();
      st.jobs = Array.isArray(board && board.jobs) ? board.jobs : [];
      if (board && typeof board.workspace === 'string') st.workspace = board.workspace;
      st.projectName = (board && board.project && board.project.name) || '';
      st.sessionTree = resolveSessionTree(board, st.jobs);
      if (board && board.enabled_agents && typeof board.enabled_agents === 'object') {
        st.enabledAgents = Object.assign(defaultEnabledAgents(), board.enabled_agents);
      }
      const trNow = t();
      for (const job of st.jobs) {
        if (prevStatuses.get(job.id) === 'running' && job.status !== 'running') {
          notifyBraidJobFinished(job, st.uiPrefs, trNow);
        }
      }
      // Smart initial landing: if the user hasn't picked a nav tab yet and nothing is running,
      // land on the first non-empty bucket (needs_you -> completed) so the stage isn't blank.
      if (!st.userPickedNav && st.nav !== 'settings') {
        const runningCnt = collectBucketThreads(isRunningThread).length;
        const needsCnt = collectNeedsYouThreads().length;
        const completedCnt = collectBucketThreads(isCompletedThread).length;
        const autoNav =
          runningCnt > 0
            ? 'tasks'
            : needsCnt > 0
              ? 'needs_you'
              : completedCnt > 0
                ? 'completed'
                : 'tasks';
        if (autoNav !== st.nav) st.nav = autoNav;
      }
      if (!st.selectedId || !st.jobs.some((j) => j.id === st.selectedId)) {
        const vis = collectVisibleThreads();
        st.selectedId = vis[0] && vis[0].threads[0] ? vis[0].threads[0].head_job_id : null;
      }
      renderSidebar();
      if (st.nav !== 'settings' && inspectorCtrl) {
        const cur = st.jobs.find((j) => j.id === st.selectedId) || null;
        inspectorCtrl.setJob(cur);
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
      const waiting = collectNeedsYouThreads();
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
      for (const g of collectVisibleThreads())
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
        if (inspectorCtrl && typeof inspectorCtrl.notifyBoardEvent === 'function') {
          inspectorCtrl.notifyBoardEvent(payload);
        }
        if (!st.sseRefreshTimer) {
          st.sseRefreshTimer = setTimeout(() => {
            st.sseRefreshTimer = null;
            if (!st.destroyed && isVisible()) void refreshBoard();
          }, 150);
        }
      },
      (connected) => {
        st.sseConnected = Boolean(connected);
        if (!st.destroyed) {
          if (inspectorCtrl && typeof inspectorCtrl.setSseLive === 'function') {
            inspectorCtrl.setSseLive(st.sseConnected);
          }
          schedulePoll();
        }
      }
    );
  }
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
      if (sseReleaseTimer) {
        clearTimeout(sseReleaseTimer);
        sseReleaseTimer = null;
      }
      if (unsub) unsub();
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
