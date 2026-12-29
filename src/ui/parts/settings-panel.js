/* Settings panel: mounts the shell, owns ctx, and renders the active tab. */
let settingsPanelId = 0;

function mountSettings(container, adapter, opts) {
  if (!container) throw new Error('BraidBoard.mountSettings requires a container element');
  const host = adapter?.host || 'agy';
  const embedded = Boolean(opts && opts.embedded);
  const onClose = opts && opts.onClose;
  const onSettingsChanged = opts && opts.onSettingsChanged;
  const initialTab =
    opts && opts.initialTab === 'models'
      ? 'agents'
      : opts && (opts.initialTab === 'security' || opts.initialTab === 'general')
        ? 'runtime'
        : (opts && opts.initialTab) || 'agents';

  const st = {
    destroyed: false,
    lang: readSavedLang(),
    palette: readSavedPalette(),
    themeMode: readSavedThemeMode(),
    activeTab: initialTab,
    loading: true,
    loadError: '',
    scanning: false,
    saving: false,
    config: null,
    configPath: '',
    runtimeDrafts: new Map(),
    enabledAgents: Object.assign(
      defaultEnabledAgents(),
      opts && opts.initialEnabledAgents && typeof opts.initialEnabledAgents === 'object'
        ? opts.initialEnabledAgents
        : null
    ),
    uiPrefs: Object.assign(
      { showSecondaryAgents: false },
      opts && opts.initialUiPrefs && typeof opts.initialUiPrefs === 'object'
        ? opts.initialUiPrefs
        : null
    ),
    targets: null,
    contracts: null,
    trajectories: null,
    worktrees: null,
    worktreesLoading: null,
    worktreesFailed: false,
    worktreeForceConfirm: null,
    worktreePreflight: {},
    worktreePreflightLoading: null,
    sessionTitles: {},
    currentSessionId:
      (adapter && adapter.getInitialState && adapter.getInitialState()?.sessionId) || null,
    expandedProjs: new Set(),
    expandedSessions: new Set(),
    showDisabledAgents: false,
    trajJobs: new Map(),
    trajTrees: new Map(),
    trajLoading: new Map(),
    readErrors: new Map(),
    deletingJobs: new Set(),
    checkingJobs: new Map(),
    removedJobs: new Map(),
    deleteReasons: new Map(),
    selectedJobs: new Map(),
    sessionSearch: '',
    deleteConfirmKey: null,
    deleteConfirmTimer: null,
    showConfigJson: false,
    usageLedger: null,
    usageLoading: false,
    pendingRender: false,
    searchIndex: null,
    updateInfo: null,
    updateChecking: false,
    updateApplying: false,
    updateApplyResult: null,
  };

  const mpState = {
    destroyed: false,
    lang: st.lang,
    models: null,
    modelsLoading: false,
    modelsRefreshing: false,
    modelsError: '',
    modelProbe: {},
    modelsExpanded: true,
    modelsNotice: '',
    modelsNoticeTone: '',
    openMenuKey: null,
    modelsRenderRev: 0,
    lastSavedTarget: '',
    lastSavedSeq: 0,
  };

  const t = () => I18N[st.lang] || I18N.en;

  const root = el('div', 'braid-settings-root');
  root.id = `braid-settings-${++settingsPanelId}`;
  root.setAttribute('data-braid-host', host);
  container.textContent = '';
  container.appendChild(root);

  // Late-bound so the data factory and tab renderers act on one panel instance.
  const ctx = {
    st,
    mpState,
    adapter,
    host,
    root,
    t,
    onClose,
    onSettingsChanged,
    refModelsBtnRef: null,
    sessionSearchRef: null,
    render: () => render(),
  };

  Object.assign(ctx, createSettingsData(ctx));

  function render() {
    if (st.destroyed || ctx.order.deferRender()) return;
    ctx.order.rememberFocus();
    const activeEl = typeof document !== 'undefined' ? document.activeElement : null;
    const focusedTab = root.contains(activeEl) && activeEl?.dataset?.settingsTab;
    const focusedInput = activeEl?.id?.startsWith(`${root.id}-`) && activeEl.dataset.settingInput;
    const restoreSessions = st.activeTab === 'sessions' && rememberSessionPosition(root, activeEl);
    const keepSearchFocus = Boolean(ctx.sessionSearchRef && activeEl === ctx.sessionSearchRef);
    const prevSelStart =
      keepSearchFocus && typeof ctx.sessionSearchRef.selectionStart === 'number'
        ? ctx.sessionSearchRef.selectionStart
        : null;
    const prevSelEnd =
      keepSearchFocus && typeof ctx.sessionSearchRef.selectionEnd === 'number'
        ? ctx.sessionSearchRef.selectionEnd
        : null;
    ctx.sessionSearchRef = null;
    ctx.refModelsBtnRef = null;

    const tr = t();
    // Removing a focused input can fire change/blur before its replacement is mounted.
    ctx.replacingFields = true;
    root.textContent = '';
    ctx.replacingFields = false;

    const hdr = el('header', `braid-set-hdr${embedded ? ' is-embedded' : ''}`);
    const brand = el('div', 'braid-set-brand');
    if (!embedded) brand.appendChild(svgNode(PIXEL_BRAID_SVG));
    const titleWrap = el('div', '');
    titleWrap.appendChild(
      el('h1', 'braid-set-title', embedded ? tr.wbNavSettings || tr.setTitle : tr.setTitle)
    );
    titleWrap.appendChild(el('div', 'braid-set-sub', tr.setSub));
    brand.appendChild(titleWrap);
    hdr.appendChild(brand);

    const hdrActions = el('div', 'braid-set-hdr-actions');

    if (adapter && adapter.runDoctor) {
      const scanBtn = el('button', 'braid-set-cta');
      scanBtn.type = 'button';
      scanBtn.disabled = st.scanning;
      scanBtn.appendChild(svgNode(BOLT_GLYPH_SVG));
      scanBtn.appendChild(el('span', '', st.scanning ? tr.setScanningBtn : tr.setScanBtn));
      scanBtn.addEventListener('click', () => void ctx.runDoctorScan());
      hdrActions.appendChild(scanBtn);
    }
    if (typeof onClose === 'function') {
      const closeBtn = el('button', 'braid-ins-icon-btn');
      closeBtn.type = 'button';
      closeBtn.title = 'Close (Esc)';
      closeBtn.appendChild(svgNode(CLOSE_GLYPH_SVG));
      closeBtn.addEventListener('click', () => onClose());
      hdrActions.appendChild(closeBtn);
    }
    hdr.appendChild(hdrActions);
    root.appendChild(hdr);

    // A failed settings read keeps the shell usable and offers one restrained way back in.
    if (st.loadError) {
      const warn = el('div', 'braid-set-warnbar');
      warn.setAttribute('data-settings-load-error', 'true');
      warn.setAttribute('role', 'status');
      warn.appendChild(
        el('span', 'braid-set-warnbar-text', `${tr.setLoadFailed}: ${st.loadError}`)
      );
      const retryLoad = el('button', 'braid-mini-btn braid-set-warnbar-retry', tr.setLoadRetry);
      retryLoad.type = 'button';
      retryLoad.setAttribute('data-action', 'settings-retry-load');
      retryLoad.addEventListener('click', () => {
        retryLoad.disabled = true;
        void ctx.loadSettings(true);
      });
      warn.appendChild(retryLoad);
      root.appendChild(warn);
    }

    const tabs = el('nav', 'braid-set-tabs');
    const tabDefs = [
      { id: 'agents', label: tr.setTabAgents },
      { id: 'sessions', label: tr.setTabSessions },
      { id: 'runtime', label: tr.setTabRuntime },
    ];
    for (const def of tabDefs) {
      const btn = el(
        'button',
        `braid-set-tab${st.activeTab === def.id ? ' is-active' : ''}`,
        def.label
      );
      btn.type = 'button';
      btn.setAttribute('data-settings-tab', def.id);
      btn.setAttribute('aria-pressed', String(st.activeTab === def.id));
      btn.addEventListener('click', () => {
        focusSafe(btn);
        if (st.activeTab !== def.id && ctx.isModelMenuOpen()) {
          ctx.closeModelMenu();
        }
        st.activeTab = def.id;
        if (def.id === 'sessions') {
          void ctx.loadTrajectories({
            silent: Boolean(st.trajectories),
            refreshExpanded: Boolean(st.trajectories),
          });
          void ctx.loadWorktrees();
        }
        if (
          def.id === 'runtime' &&
          !st.usageLedger &&
          !st.usageLoading &&
          adapter &&
          adapter.fetchUsage
        ) {
          st.usageLoading = true;
          void adapter
            .fetchUsage({ days: 30, all: true })
            .then((res) => {
              if (!st.destroyed && res && res.ok) st.usageLedger = res;
            })
            .catch(() => {})
            .finally(() => {
              st.usageLoading = false;
              if (!st.destroyed) render();
            });
        }
        render();
      });
      tabs.appendChild(btn);
    }
    root.appendChild(tabs);

    const body = el('div', 'braid-set-body');
    if (st.activeTab === 'agents') body.appendChild(renderSettingsAgentsTab(ctx, tr));
    else if (st.activeTab === 'sessions') body.appendChild(renderSettingsSessionsTab(ctx, tr));
    else body.appendChild(renderSettingsRuntimeTab(ctx, tr));
    root.appendChild(body);
    ctx.order.restoreFocus();

    if (focusedTab) focusSafe(tabs.querySelector(`[data-settings-tab="${focusedTab}"]`));
    if (focusedInput && st.activeTab === 'runtime') {
      const next = body.querySelector(`[data-setting-input="${focusedInput}"]`);
      if (next) {
        next.value = activeEl.value;
        next.focus?.({ preventScroll: true });
        if (activeEl.selectionStart != null) {
          next.setSelectionRange?.(activeEl.selectionStart, activeEl.selectionEnd);
        }
      }
    }
    if (restoreSessions) restoreSessions(body);
    if (keepSearchFocus && ctx.sessionSearchRef) {
      focusSafe(ctx.sessionSearchRef);
      if (
        prevSelStart !== null &&
        prevSelEnd !== null &&
        typeof ctx.sessionSearchRef.setSelectionRange === 'function'
      ) {
        try {
          ctx.sessionSearchRef.setSelectionRange(prevSelStart, prevSelEnd);
        } catch {
          /* ignore unsupported input types */
        }
      }
    }
  }

  applyBraidAppearance(st.palette, st.themeMode, root);
  const stopTheme = watchBraidTheme(host, () => {
    if (!st.destroyed && st.activeTab === 'runtime') render();
  });
  render();
  if (st.activeTab === 'sessions') {
    void ctx.loadTrajectories();
    void ctx.loadWorktrees();
  }
  void ctx.loadSettings(false).then((res) => {
    if (!st.destroyed && !(res && res.targets)) void ctx.loadSettings(true);
  });

  return {
    refresh() {
      void ctx.loadSettings(true);
    },
    setTab(tabId) {
      const nextTab =
        tabId === 'models'
          ? 'agents'
          : tabId === 'security' || tabId === 'general'
            ? 'runtime'
            : tabId;
      if (st.activeTab !== nextTab && ctx.isModelMenuOpen()) {
        ctx.closeModelMenu();
      }
      st.activeTab = nextTab;
      if (st.activeTab === 'sessions') {
        void ctx.loadTrajectories({
          silent: Boolean(st.trajectories),
          refreshExpanded: Boolean(st.trajectories),
        });
        void ctx.loadWorktrees();
      }
      render();
    },
    destroy() {
      if (st.destroyed) return;
      st.destroyed = true;
      mpState.destroyed = true;
      ctx.order.cancel();
      stopTheme();
      ctx.clearDelConfirm();
      ctx.destroyModelPicker();
      ctx.sessionInspector?.close();
      if (st.searchIndex) {
        st.searchIndex.clear();
        st.searchIndex = null;
      }
      ctx.sessionSearchRef = null;
      ctx.refModelsBtnRef = null;
      st.config = null;
      st.targets = null;
      st.contracts = null;
      st.trajectories = null;
      st.worktrees = null;
      st.worktreeForceConfirm = null;
      st.trajJobs.clear();
      st.trajTrees.clear();
      st.trajLoading.clear();
      st.selectedJobs.clear();
      st.expandedProjs.clear();
      st.expandedSessions.clear();
      container.textContent = '';
    },
  };
}

function openSettingsModal(adapter, opts) {
  if (typeof document === 'undefined' || !document.body) return null;
  const host = adapter?.host || 'agy';
  const trigger = document.activeElement;
  const overlay = el('div', 'braid-modal-overlay');
  overlay.setAttribute('data-braid-host', host);
  overlay.setAttribute('data-braid-palette', readSavedPalette());
  const dialog = el('div', 'braid-modal-dialog braid-modal-settings');
  dialog.tabIndex = -1;
  dialog.setAttribute('role', 'dialog');
  dialog.setAttribute('aria-modal', 'true');
  dialog.setAttribute('aria-label', (I18N[readSavedLang()] || I18N.en).setTitle);
  overlay.appendChild(dialog);
  let inst = null;
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    unbindKeys();
    if (inst) inst.destroy();
    if (overlay.parentNode) overlay.parentNode.removeChild(overlay);
    trigger?.focus?.();
  };
  const unbindKeys = bindModalKeys(dialog, close);
  overlay.addEventListener('click', (ev) => {
    if (ev && ev.target === overlay) close();
  });
  document.body.appendChild(overlay);
  inst = mountSettings(dialog, adapter, Object.assign({}, opts, { onClose: close }));
  dialog.focus?.();
  return { close };
}
