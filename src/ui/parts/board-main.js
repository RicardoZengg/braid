/* Board entry: per-instance state, DOM scaffold, event wiring and the public handle. */
function mount(container, adapter) {
  if (!container) throw new Error('BraidBoard.mount requires a container element');
  const host = adapter?.host || 'agy';
  const initial = (adapter && adapter.getInitialState && adapter.getInitialState()) || {};

  const state = {
    destroyed: false,
    lang: readSavedLang(),
    settingsOpen: false,
    enabledAgents: defaultEnabledAgents(),
    uiPrefs: {
      groupThreads: true,
      notifyOnFinish: false,
      soundOnFinish: 'off',
      showSecondaryAgents: false,
    },
    searchQuery: '',
    expandedThreadRoots: new Set(),
    workspace: initial.workspaceLabel || '',
    callerSessionId: initial.sessionId || null,
    jobs: [],
    notice: '',
    error: '',
    manualRefreshing: false,
    scopeRev: 0,
    boardStale: false,
    inFlight: false,
    boardRemovals: [],
    queuedRefresh: false,
    expanded: new Set(),
    handoffMenuJobId: null,
    lastDispatchedJobId: null,
    followupDrafts: new Map(),
    sendingFollowup: new Set(),
    expandedBlocks: new Set(),
    expandedEnvelopes: new Set(),
    expandedTraces: new Set(),
    collapsedTraces: new Set(),
    expandedFiles: new Set(),
    expandedDiagnostics: new Set(),
    rawReplyMode: new Set(),
    details: new Map(),
    detailLoading: new Set(),
    detailQueued: new Set(),
    fullLoading: new Set(),
    canceling: new Set(),
    archivingIds: new Set(),
    deletingIds: new Set(),
    deleteConfirmId: null,
    deleteConfirmTimer: null,
    cascadeDeleteId: null,
    copiedKeys: new Set(),
    models: null,
    modelsLoading: false,
    modelsError: '',
    modelProbe: {},
    modelsExpanded: false,
    modelsNotice: '',
    modelsNoticeTone: '',
    openMenuKey: null,
    modelsRenderRev: 0,
    lastSavedTarget: '',
    lastSavedSeq: 0,
    sseConnected: false,
    pollTimer: null,
    lastRefreshAt: 0,
    missedWhileHidden: false,
    tickTimer: null,
    agentTogglesSig: '',
    sseReleaseTimer: null,
    manualSpinTimer: null,
    manualSpinResolve: null,
    unsubscribeEvents: null,
  };

  const t = () => I18N[state.lang] || I18N.en;

  container.textContent = '';
  const root = el('div', 'braid-board');
  root.dataset.braidHost = host;
  applyBraidAppearance(readSavedPalette(), readSavedThemeMode(), root);
  const stopTheme = watchBraidTheme(host);
  const scrollEl = el('div', 'braid-scroll');
  root.appendChild(scrollEl);
  container.appendChild(root);

  // Compact Top Card: Brand + Enabled Agent Pills + Language + Quick Settings Drawer
  const capCard = el('div', 'braid-cap-card');
  const capHeader = el('div', 'braid-cap-header');
  const capBrand = el('div', 'braid-cap-brand');
  const capLogo = svgNode(PIXEL_BRAID_SVG);
  const capTitle = el('span', 'braid-cap-title', 'braid');
  const capSub = el('span', 'braid-cap-subtitle');
  capBrand.append(capLogo, capTitle, capSub);

  const langBtn = el('button', 'braid-lang-btn braid-mono');
  langBtn.type = 'button';
  langBtn.title = '切换中英文 (中 / EN)';
  const zhOpt = el('span', 'braid-lang-opt');
  zhOpt.appendChild(svgNode(PIXEL_ZH_SVG));
  const slashOpt = el('span', 'braid-lang-sep');
  slashOpt.appendChild(svgNode(PIXEL_SLASH_SVG));
  const enOpt = el('span', 'braid-lang-opt');
  enOpt.appendChild(svgNode(PIXEL_EN_SVG));
  langBtn.append(zhOpt, slashOpt, enOpt);

  const gearBtn = el('button', 'braid-gear-btn');
  gearBtn.type = 'button';
  gearBtn.appendChild(svgNode(GEAR_GLYPH_SVG));
  const hasQuickSettings = Boolean(
    adapter &&
    (typeof adapter.patchSettings === 'function' || typeof adapter.listModels === 'function')
  );
  gearBtn.hidden = !hasQuickSettings;

  const capActions = el('div', 'braid-cap-header-actions');
  capActions.append(langBtn, gearBtn);
  capHeader.append(capBrand, capActions);

  const drawerCollapse = el('div', 'braid-collapse');
  drawerCollapse.dataset.open = 'false';
  drawerCollapse.setAttribute('aria-hidden', 'true');
  const drawerCollapseInner = el('div', 'braid-collapse-inner');
  const drawerBody = el('div', 'braid-settings-drawer');

  const agentsGroup = el('div', 'braid-drawer-group');
  const agentsHead = el('div', 'braid-drawer-head');
  const agentsTitle = el('span', 'braid-drawer-title');
  const agentsSub = el('span', 'braid-drawer-sub');
  agentsHead.append(agentsTitle, agentsSub);
  const agentsGrid = el('div', 'braid-agent-toggles');
  agentsGroup.append(agentsHead, agentsGrid);

  const modelHost = el('div', '');
  const fullSettingsBtn = el('button', 'braid-drawer-full-btn');
  fullSettingsBtn.type = 'button';
  fullSettingsBtn.addEventListener('click', () => {
    if (adapter && typeof adapter.openSettings === 'function') {
      adapter.openSettings();
      return;
    }
    openSettingsModal(adapter, {
      initialEnabledAgents: state.enabledAgents,
      initialUiPrefs: state.uiPrefs,
      onSettingsChanged: (res) => {
        if (res && res.config && res.config.ui) applyBoardPrefs(state, res.config.ui);
        void ctx.refresh({ force: true });
      },
    });
  });
  drawerBody.append(agentsGroup, modelHost, fullSettingsBtn);
  drawerCollapseInner.appendChild(drawerBody);
  drawerCollapse.appendChild(drawerCollapseInner);
  capCard.append(capHeader, drawerCollapse);

  // Lazy: the picker's DOM tree (and its `models` fetch) is born on first drawer open, so the
  // board's first paint never builds hidden model markup. The wrapper keeps the old call sites.
  let modelPickerInst = null;
  const modelPicker = {
    ensure() {
      if (!modelPickerInst) {
        modelPickerInst = createModelPicker({
          state,
          adapter,
          host,
          root,
          scrollEl,
          mountHost: modelHost,
          t,
          isTargetEnabled: (targetId) => state.enabledAgents[targetId] !== false,
        });
      }
      return modelPickerInst;
    },
    render() {
      modelPicker.ensure().render();
    },
    ensureLoaded(refresh) {
      modelPicker.ensure().ensureLoaded(refresh);
    },
    hasOpenMenu() {
      return Boolean(modelPickerInst && modelPickerInst.hasOpenMenu());
    },
    closeMenu() {
      if (modelPickerInst) modelPickerInst.closeMenu();
    },
    destroy() {
      if (modelPickerInst) modelPickerInst.destroy();
      modelPickerInst = null;
    },
  };

  // Delegated Tasks Section
  const section = el('div', 'braid-section');
  const sectionBar = el('div', 'braid-section-bar');
  const sectionTitle = el('span', 'braid-section-title');
  const sectionGlyph = el('span', 'braid-section-glyph');
  sectionGlyph.appendChild(svgNode(TASKS_GLYPH_SVG));
  const sectionTitleText = el('span');
  sectionTitle.append(sectionGlyph, sectionTitleText);

  const sectionControls = el('div', 'braid-section-controls');
  const dispatchBtn = el('button', 'braid-dispatch-btn braid-btn-primary');
  dispatchBtn.type = 'button';
  dispatchBtn.setAttribute('data-action', 'open-dispatch');
  const dispatchBtnText = el('span', 'braid-dispatch-btn-label');
  dispatchBtn.appendChild(dispatchBtnText);
  dispatchBtn.addEventListener('click', () => ctx.openDispatchModal(dispatchBtn));
  const sessionBadge = el('span', 'braid-session-badge');
  const sessionBadgeText = el('span');
  const sessionCountEl = el('span', 'braid-seg-count braid-mono', '0');
  sessionBadge.append(sessionBadgeText, sessionCountEl);

  const refreshBtn = el('button', 'braid-icon-btn braid-mono');
  refreshBtn.type = 'button';
  refreshBtn.setAttribute('data-action', 'refresh-board');
  const refreshGlyph = el('span', 'braid-refresh-glyph');
  refreshGlyph.appendChild(svgNode(REFRESH_GLYPH_SVG));
  refreshBtn.appendChild(refreshGlyph);

  sectionControls.append(dispatchBtn, sessionBadge, refreshBtn);
  sectionBar.append(sectionTitle, sectionControls);

  const workspaceStrip = el('div', 'braid-workspace-strip braid-mono');
  const filterRow = el('div', 'braid-board-filter');
  filterRow.hidden = true;
  const filterInput = el('input', 'braid-board-filter-input');
  filterInput.type = 'search';
  filterInput.addEventListener('input', (ev) => {
    state.searchQuery = (ev && ev.target && ev.target.value) || '';
    ctx.renderAll();
  });
  filterRow.appendChild(filterInput);
  const errorBanner = el('div', 'braid-error-banner');
  errorBanner.hidden = true;
  const telemetryStrip = el('div', 'braid-board-telemetry');
  telemetryStrip.hidden = true;
  const listEl = el('div', 'braid-task-list');
  section.append(sectionBar, workspaceStrip, filterRow, errorBanner, telemetryStrip, listEl);
  scrollEl.append(capCard, section);

  const cardRecords = new Map();

  const visibilityMonitor = createVisibilityMonitor(container, (visible) =>
    ctx.onVisibilityChange(visible)
  );

  // Late-bound so every board factory shares one instance and may call its siblings.
  const ctx = {
    state,
    t,
    adapter,
    host,
    root,
    scrollEl,
    cardRecords,
    visibilityMonitor,
    hasQuickSettings,
    modelPicker,
    capSub,
    langBtn,
    zhOpt,
    enOpt,
    gearBtn,
    drawerCollapse,
    agentsGroup,
    agentsTitle,
    agentsSub,
    agentsGrid,
    fullSettingsBtn,
    sectionTitleText,
    sessionBadgeText,
    sessionCountEl,
    refreshBtn,
    dispatchBtn,
    dispatchBtnText,
    workspaceStrip,
    filterRow,
    filterInput,
    errorBanner,
    telemetryStrip,
    listEl,
  };

  Object.assign(
    ctx,
    createBoardData(ctx),
    createBoardQa(ctx),
    createBoardDetail(ctx),
    createBoardCards(ctx),
    createBoardList(ctx),
    createBoardHeader(ctx),
    createBoardPoll(ctx)
  );

  // UI prefs (grouping / notifications / sound) load on first Settings open, never on mount.
  let uiPrefsRequested = false;
  function loadUiPrefs() {
    if (uiPrefsRequested || !adapter || typeof adapter.getSettings !== 'function') return;
    uiPrefsRequested = true;
    void adapter
      .getSettings({ includeTargets: false })
      .then((res) => {
        if (!state.destroyed && res && res.ok && res.config && res.config.ui) {
          state.uiPrefs = Object.assign({}, state.uiPrefs, res.config.ui);
          ctx.renderAll();
        }
      })
      .catch(() => {});
  }

  ctx.loadUiPrefs = loadUiPrefs;

  gearBtn.addEventListener('click', () => {
    if (!state.settingsOpen) loadUiPrefs();
    ctx.toggleSettingsDrawer();
  });

  langBtn.addEventListener('click', () => {
    state.lang = writeSavedLang(state.lang === 'zh' ? 'en' : 'zh');
    ctx.renderAll();
  });

  const unsubSharedUi = subscribeSharedUi((next, prev) => {
    if (state.destroyed) return;
    if (next.lang && next.lang !== prev.lang && next.lang !== state.lang) {
      state.lang = next.lang;
      ctx.renderAll();
    }
    if (next.jobsRemoved && next.jobsRemoved !== prev.jobsRemoved) {
      const change = next.jobsRemoved;
      if (state.inFlight) state.boardRemovals.push(change);
      const gone = state.jobs.filter((job) => isRemovedJob(job, change, state.trajectoryId));
      if (gone.length) {
        ctx.removeJobs(new Set(gone.map((job) => job.id)));
        ctx.renderAll();
      }
    }
    if (
      next.lastArchiveAt &&
      (next.archivedIds !== prev.archivedIds || next.restoredIds !== prev.restoredIds)
    ) {
      const archivedIds = Array.isArray(next.archivedIds) ? next.archivedIds : [];
      const restoredIds = Array.isArray(next.restoredIds) ? next.restoredIds : [];
      if (archivedIds.length || restoredIds.length) {
        const archivedSet = new Set(archivedIds);
        const restoredSet = new Set(restoredIds);
        const stamp = new Date().toISOString();
        let changed = false;
        state.jobs = state.jobs.map((job) => {
          const owner = job.trajectory_id || state.trajectoryId;
          if (next.archiveTrajectoryId && owner && owner !== next.archiveTrajectoryId) return job;
          if (archivedSet.has(job.id)) {
            state.expanded.delete(job.id);
            state.details.delete(job.id);
            state.expandedBlocks.delete(`${job.id}:q`);
            state.expandedBlocks.delete(`${job.id}:r`);
            state.expandedEnvelopes.delete(job.id);
            state.expandedTraces.delete(job.id);
            state.rawReplyMode.delete(job.id);
            changed = true;
            return job.archived_at ? job : { ...job, archived_at: stamp };
          }
          if (restoredSet.has(job.id)) {
            changed = true;
            return job.archived_at ? { ...job, archived_at: null } : job;
          }
          return job;
        });
        if (changed) ctx.renderAll();
      }
    }
    if (next.lastDispatchAt && next.lastDispatchAt !== prev.lastDispatchAt) {
      if (ctx.isVisible()) void ctx.refresh();
    }
  });

  refreshBtn.addEventListener('click', () => {
    void ctx.handleManualRefresh();
  });

  const unsubscribe =
    adapter && adapter.subscribe
      ? adapter.subscribe((update) => {
          if (state.destroyed) return;
          const workspace =
            update?.workspaceLabel === undefined ? state.workspace : update.workspaceLabel || '';
          const session =
            update?.sessionId === undefined ? state.callerSessionId : update.sessionId || null;
          if (workspace !== state.workspace || session !== state.callerSessionId) {
            state.workspace = workspace;
            state.callerSessionId = session;
            state.scopeRev++;
            state.boardStale = false;
            state.error = state.notice = '';
            state.queuedRefresh = state.inFlight = false;
            state.boardRemovals.length = 0;
            ctx.removeJobs(new Set(state.jobs.map((job) => job.id)));
            state.detailLoading.clear();
            state.fullLoading.clear();
            state.detailQueued.clear();
            state.details.clear();
            state.followupDrafts.clear();
            ctx.clearInlineDeleteConfirm();
            state.cascadeDeleteId = null;
            ctx.renderAll();
          }
          if (ctx.isVisible()) void ctx.refresh();
        })
      : null;

  state.unsubscribeEvents = ctx.isVisible() ? ctx.attachEvents() : null;

  ctx.renderAll();
  if (ctx.isVisible()) void ctx.refresh();

  return {
    refresh: ctx.refresh,
    openDispatch: ctx.openDispatchModal,
    // The right sidebar is session-only now; the no-op keeps older host callers working.
    setScope() {},
    destroy() {
      if (state.destroyed) return;
      state.destroyed = true;
      ctx.clearInlineDeleteConfirm();
      ctx.clearCopyTimers();
      ctx.closeDispatchPanel();
      ctx.destroyBoardList();
      modelPicker.destroy();
      ctx.destroyTimers();
      visibilityMonitor.destroy();
      stopTheme();
      if (typeof unsubscribe === 'function') unsubscribe();
      if (typeof unsubSharedUi === 'function') unsubSharedUi();
      if (typeof state.unsubscribeEvents === 'function') {
        state.unsubscribeEvents();
        state.unsubscribeEvents = null;
      }
      state.jobs = [];
      state.details.clear();
      state.detailLoading.clear();
      state.detailQueued.clear();
      state.fullLoading.clear();
      state.expanded.clear();
      state.expandedBlocks.clear();
      state.expandedEnvelopes.clear();
      state.expandedTraces.clear();
      state.collapsedTraces.clear();
      state.expandedFiles.clear();
      state.expandedDiagnostics.clear();
      state.rawReplyMode.clear();
      state.expandedThreadRoots.clear();
      state.canceling.clear();
      state.archivingIds.clear();
      state.deletingIds.clear();
      state.copiedKeys.clear();
      state.followupDrafts.clear();
      state.sendingFollowup.clear();
      container.textContent = '';
    },
  };
}
