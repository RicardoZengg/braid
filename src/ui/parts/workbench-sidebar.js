/* Workbench sidebar: keyed in-place reconciliation of nav, session tree and thread cards. */
function createWorkbenchSidebar(ctx) {
  const {
    st,
    t,
    sidebar,
    adapter,
    toggleSidebar,
    toggleQuickTheme,
    openDispatchModal,
    openCommandPalette,
    isWorkspacePinned,
    toggleWorkspacePinned,
    locateTask,
    selectJob,
    switchNav,
    runBatchArchive,
    runBatchDelete,
    retryBatchResult,
    recheckBatchResult,
    refreshBoard,
    collectVisibleThreads,
    collectVisibleWorkspaces,
    renderSidebarExpandAffordance,
    onSearchKeyDown,
    onActivateThread,
    onShowArchived,
    onShowTasks,
    onSwitchWorkspace,
    onLangPicked,
  } = ctx;

  let searchInputRef = null;
  let searchComposing = false;
  let sidebarRenderPending = false;

  // --- Sidebar ---------------------------------------------------------------
  // Every refresh patches mounted nodes in place: the sidebar keeps its scrollTop, the search
  // caret, the text selection and every card node instead of being torn down and rebuilt.
  let sidebarSkeleton = null;
  let batchBar = null;
  let batchLeft = null;
  let batchRight = null;
  let batchResultPanel = null;
  const navRefs = new Map();

  function ensureSkeleton() {
    if (sidebarSkeleton) return sidebarSkeleton;
    const tr = t();
    const head = el('div', 'braid-wb-sb-head');
    const brand = el('div', 'braid-wb-brand');
    brand.appendChild(svgNode(PIXEL_BRAID_SVG));
    brand.appendChild(el('span', 'braid-wb-brand-word', 'Braid'));
    head.appendChild(brand);
    const colBtn = el('button', 'braid-ins-icon-btn');
    colBtn.type = 'button';
    colBtn.title = tr.wbToggleSidebarTip;
    colBtn.setAttribute('data-action', 'toggle-sidebar');
    colBtn.setAttribute('aria-label', tr.wbToggleSidebarTip);
    colBtn.appendChild(svgNode(SIDEBAR_LEFT_GLYPH_SVG));
    colBtn.addEventListener('click', toggleSidebar);
    head.appendChild(colBtn);

    const newBtn = el('button', 'braid-wb-new-btn braid-btn-primary');
    newBtn.type = 'button';
    newBtn.setAttribute('data-action', 'new-delegation');
    newBtn.title = tr.wbNewDelegationTip;
    const newPlus = el('span', 'braid-wb-new-plus', '+');
    newPlus.setAttribute('aria-hidden', 'true');
    const newLabel = el('span', 'braid-wb-new-label', tr.wbNewDelegation);
    newBtn.append(newPlus, newLabel);
    newBtn.addEventListener('click', () => openDispatchModal(newBtn));

    const commandBtn = el('button', 'braid-wb-command-btn');
    commandBtn.type = 'button';
    commandBtn.setAttribute('data-action', 'open-command-palette');
    commandBtn.addEventListener('click', () => openCommandPalette(commandBtn));
    const commandLabel = el('span', 'braid-wb-command-label', tr.wbCommandPalette);
    const commandKey = el('kbd', 'braid-wb-command-key', 'Ctrl K');
    commandBtn.append(commandLabel, commandKey);

    const nav = el('nav', 'braid-wb-sb-nav');
    const navGroupTasks = el('div', 'braid-wb-nav-group');
    navGroupTasks.setAttribute('data-wb-nav-group', 'tasks');
    const navGroupTasksLabel = el('div', 'braid-wb-nav-group-label', tr.wbNavGroupTasks);
    const navMain = el('div', 'braid-wb-nav-list');
    navGroupTasks.append(navGroupTasksLabel, navMain);
    const navGroupSystem = el('div', 'braid-wb-nav-group');
    navGroupSystem.setAttribute('data-wb-nav-group', 'system');
    const navGroupSystemLabel = el('div', 'braid-wb-nav-group-label', tr.wbNavGroupSystem);
    const navSystem = el('div', 'braid-wb-nav-list');
    navGroupSystem.append(navGroupSystemLabel, navSystem);
    nav.append(navGroupTasks, navGroupSystem);

    const searchWrap = el('div', 'braid-wb-search-wrap');
    searchWrap.appendChild(svgNode(SEARCH_GLYPH_SVG));
    const searchInput = el('input', 'braid-wb-search');
    searchInput.type = 'search';
    bindImeInput(searchInput, (ev) => {
      ctx.onViewChange();
      st.searchQuery = (ev && ev.target && ev.target.value) || '';
      renderSidebar();
    });
    searchInput.addEventListener('keydown', (ev) => {
      if (typeof onSearchKeyDown === 'function') onSearchKeyDown(ev, searchInput);
    });
    searchInput.addEventListener('compositionstart', () => {
      searchComposing = true;
    });
    const endComposition = () => {
      searchComposing = false;
      if (!sidebarRenderPending) return;
      sidebarRenderPending = false;
      renderSidebar();
    };
    searchInput.addEventListener('compositionend', endComposition);
    // A composition can end without `compositionend` (e.g. the pane is hidden): never wedge.
    searchInput.addEventListener('blur', endComposition);
    searchInputRef = searchInput;
    searchWrap.appendChild(searchInput);

    const searchMeta = el('div', 'braid-wb-search-meta');
    searchMeta.hidden = true;
    const searchCount = el('span', 'braid-wb-search-count');
    const searchClear = el('button', 'braid-mini-btn braid-wb-search-clear', tr.wbClearSearch);
    searchClear.type = 'button';
    searchClear.addEventListener('click', () => clearSearch());
    searchMeta.append(searchCount, searchClear);

    const errorBanner = el('div', 'braid-wb-error-banner');
    errorBanner.setAttribute('data-wb-error', 'true');
    errorBanner.setAttribute('role', 'status');
    errorBanner.hidden = true;
    const errorText = el('span', 'braid-wb-error-text', '');
    const errorRetry = el('button', 'braid-mini-btn braid-wb-error-retry', tr.wbRetry);
    errorRetry.type = 'button';
    errorRetry.setAttribute('data-action', 'retry-board');
    errorRetry.addEventListener('click', () => void refreshBoard());
    errorBanner.append(errorText, errorRetry);

    const filters = el('div', 'braid-wb-filters');
    const treeHdr = el('div', 'braid-wb-tree-hdr');
    const treeWs = el('span', 'braid-wb-tree-ws');
    const treeActs = el('div', 'braid-wb-tree-acts');
    treeHdr.append(treeWs, treeActs);
    const scroll = el('div', 'braid-wb-list-scroll');

    // Quiet footer: Theme quick toggle + Language toggle
    const foot = el('div', 'braid-wb-sb-foot');
    const footGroup = el('div', 'braid-wb-foot-group');
    const themeBtn = el('button', 'braid-ins-icon-btn');
    themeBtn.type = 'button';
    themeBtn.setAttribute('data-action', 'toggle-theme');
    themeBtn.addEventListener('click', toggleQuickTheme);
    footGroup.appendChild(themeBtn);
    foot.appendChild(footGroup);
    const langBtn = el('button', 'braid-wb-lang-btn');
    langBtn.type = 'button';
    langBtn.addEventListener('click', () => {
      st.lang = st.lang === 'zh' ? 'en' : 'zh';
      try {
        localStorage.setItem(LANG_STORAGE_KEY, st.lang);
      } catch {}
      threads.reset();
      renderSidebar();
      onLangPicked();
    });
    foot.appendChild(langBtn);

    const telemetry = el('div', 'braid-wb-telemetry');
    sidebar.append(
      head,
      newBtn,
      commandBtn,
      telemetry,
      nav,
      searchWrap,
      searchMeta,
      errorBanner,
      filters,
      treeHdr,
      scroll,
      foot
    );
    sidebarSkeleton = {
      nav,
      navMain,
      navSystem,
      navGroupTasksLabel,
      navGroupSystemLabel,
      telemetry,
      newBtn,
      newLabel,
      commandBtn,
      commandLabel,
      colBtn,
      searchWrap,
      searchInput,
      searchMeta,
      searchCount,
      searchClear,
      errorBanner,
      errorText,
      errorRetry,
      filters,
      treeHdr,
      treeWs,
      treeActs,
      scroll,
      themeBtn,
      langBtn,
    };
    return sidebarSkeleton;
  }

  const threads = createWorkbenchThreads({
    st,
    t,
    adapter,
    onRefresh: () => void refreshBoard(),
    selectJob,
    onRerender: () => renderSidebar(),
    onNewDelegation: openDispatchModal,
    onShowArchived,
    onShowTasks,
    onSwitchWorkspace,
    clearSearch,
    isWorkspacePinned,
    toggleWorkspacePinned,
    onActivateThread,
  });

  function clearSearch() {
    st.searchQuery = '';
    if (searchInputRef) searchInputRef.value = '';
    renderSidebar();
    focusSafe(searchInputRef);
  }

  function forgetSidebarRefs() {
    navRefs.clear();
    threads.reset();
  }

  let visibleHeadIds = [];

  function navItemDefs(tr) {
    const stats = st.sessionTree.stats;
    return [
      {
        id: 'tasks',
        label: tr.wbNavActive,
        icon: WB_TASKS_GLYPH_SVG,
        count: stats.tasks,
      },
      {
        id: 'needs_you',
        label: tr.wbNavNeedsYou,
        icon: WB_TASKS_GLYPH_SVG,
        count: stats.needs_you,
        urgent: stats.needs_you > 0,
        title: tr.wbNavNeedsYouTip,
      },
      {
        id: 'completed',
        label: tr.wbNavCompleted,
        icon: CHECK_INLINE_SVG,
        count: stats.completed,
      },
      { id: 'ledger', label: tr.wbNavLedger, icon: ARCHIVE_GLYPH_SVG, count: stats.ledger },
    ];
  }

  function systemNavItemDefs(tr) {
    return [
      {
        id: 'routing',
        label: tr.wbNavRouting,
        icon: ROUTE_GLYPH_SVG,
        count: null,
      },
      {
        id: 'settings',
        label: tr.wbNavSettings,
        icon: SLIDERS_GLYPH_SVG,
        count: null,
        updateBadge: Boolean(st.updateAvailable),
      },
    ];
  }

  function paintNavItem(node, item) {
    const refs = navRefs.get(item.id) || {};
    const urgent = Boolean(item.urgent);
    node.className = `braid-wb-nav-item${st.nav === item.id ? ' is-active' : ''}${
      urgent ? ' is-urgent' : ''
    }`;
    node.setAttribute('aria-selected', String(st.nav === item.id));
    if (st.nav === item.id) node.setAttribute('aria-current', 'page');
    else node.removeAttribute?.('aria-current');
    node.dataset.navCount = item.count === null ? '' : String(item.count);
    if (item.title && node.title !== item.title) node.title = item.title;
    if (refs.label && refs.label.textContent !== item.label) refs.label.textContent = item.label;
    const showBadge = item.count !== null && item.count > 0;
    if (!showBadge) {
      if (refs.badge) {
        node.removeChild(refs.badge);
        refs.badge = null;
      }
    } else {
      if (!refs.badge) {
        refs.badge = el('span', 'braid-wb-nav-badge');
        node.appendChild(refs.badge);
      }
      refs.badge.className = `braid-wb-nav-badge${urgent ? ' is-urgent' : ''}`;
      const text = String(item.count);
      if (refs.badge.textContent !== text) refs.badge.textContent = text;
    }
    if (item.updateBadge) {
      if (!refs.updateBadge) {
        refs.updateBadge = el('span', 'braid-wb-nav-update-dot');
        refs.updateBadge.setAttribute('data-update-badge', 'true');
        node.appendChild(refs.updateBadge);
      }
    } else if (refs.updateBadge) {
      node.removeChild(refs.updateBadge);
      refs.updateBadge = null;
    }
  }

  function buildNavItem(tr, item) {
    const btn = el('button', 'braid-wb-nav-item');
    btn.type = 'button';
    btn.setAttribute('data-wb-nav', item.id);
    const left = el('span', 'braid-wb-nav-left');
    left.appendChild(svgNode(item.icon));
    const label = el('span', '', item.label);
    left.appendChild(label);
    btn.appendChild(left);
    btn.addEventListener('click', () => {
      ctx.onViewChange();
      st.userPickedNav = true;
      switchNav(item.id);
    });
    navRefs.set(item.id, { label, badge: null, updateBadge: null });
    paintNavItem(btn, item);
    return btn;
  }

  function paintFilters(tr) {
    const sb = sidebarSkeleton;
    const defs = [
      { id: 'all', label: tr.wbFilterAll },
      { id: 'attention', label: tr.wbFilterAttention },
      { id: 'done', label: tr.wbFilterDone },
    ];
    patchKeyedChildren(sb.filters, defs, {
      getKey: (def) => def.id,
      create: (def) => {
        const b = el('button', 'braid-wb-filter-pill', def.label);
        b.type = 'button';
        b.setAttribute('data-wb-filter', def.id);
        b.addEventListener('click', () => {
          ctx.onViewChange();
          st.filter = def.id;
          renderSidebar();
        });
        return b;
      },
      update: (node, def) => {
        node.className = `braid-wb-filter-pill${st.filter === def.id ? ' is-active' : ''}`;
      },
    });
  }

  function buildTreeAct(tr, id) {
    if (id === 'locate-task') {
      const btn = el('button', 'braid-mini-btn', tr.wbLocateTask);
      btn.type = 'button';
      btn.setAttribute('data-action', id);
      btn.addEventListener('click', locateTask);
      return btn;
    }
    if (id === 'archive-all') {
      const btn = el('button', 'braid-mini-btn', tr.wbArchiveAllDoneBtn);
      btn.type = 'button';
      btn.setAttribute('data-action', 'archive-all-completed');
      btn.addEventListener('click', () => void runBatchArchive(visibleHeadIds, true));
      return btn;
    }
    if (id === 'select') {
      const btn = el('button', 'braid-mini-btn');
      btn.type = 'button';
      btn.setAttribute('data-action', 'toggle-batch-select');
      btn.addEventListener('click', () => {
        st.selectMode = !st.selectMode;
        if (!st.selectMode) st.selectedThreadIds.clear();
        renderSidebar();
      });
      paintTreeAct(btn, tr, id);
      return btn;
    }
    const refBtn = el('button', 'braid-ins-icon-btn', '↻');
    refBtn.type = 'button';
    refBtn.title = tr.refreshTip;
    refBtn.addEventListener('click', () => void refreshBoard());
    return refBtn;
  }

  function paintTreeAct(node, tr, id) {
    if (id === 'locate-task') {
      node.textContent = tr.wbLocateTask;
      return;
    }
    if (id === 'archive-all') {
      node.disabled = Boolean(st.batchArchiving);
      if (node.textContent !== tr.wbArchiveAllDoneBtn) node.textContent = tr.wbArchiveAllDoneBtn;
      return;
    }
    if (id === 'select') {
      node.className = `braid-mini-btn${st.selectMode ? ' is-active' : ''}`;
      const label = st.selectMode ? tr.wbBatchCancelBtn : tr.wbBatchSelectBtn;
      if (node.textContent !== label) node.textContent = label;
      return;
    }
    if (node.title !== tr.refreshTip) node.title = tr.refreshTip;
  }

  function paintTreeHeader(tr, canBatchArchive) {
    const sb = sidebarSkeleton;
    const multiWs = st.workspaceBoards.length > 1;
    const projLabel = st.projectName || projectShortName(st.workspace, tr.setProjShortFallback);
    const wsText = multiWs
      ? `${tr.scopeWorkspace} · ${st.workspaceBoards.length}`
      : `${tr.scopeWorkspace} · ${projLabel}`;
    if (sb.treeWs.textContent !== wsText) sb.treeWs.textContent = wsText;
    const acts = [];
    const selected = st.sessionTree.byTurn.get(st.selectedId);
    if (selected && selected.nav !== st.nav && !st.selectMode) acts.push({ id: 'locate-task' });
    if (canBatchArchive && st.nav === 'completed' && !st.selectMode)
      acts.push({ id: 'archive-all' });
    if (canBatchArchive) acts.push({ id: 'select' });
    acts.push({ id: 'refresh' });
    patchKeyedChildren(sb.treeActs, acts, {
      getKey: (act) => act.id,
      create: (act) => buildTreeAct(tr, act.id),
      update: (node, act) => paintTreeAct(node, tr, act.id),
    });
  }

  function selectedVisibleIds() {
    return visibleHeadIds.filter((id) => st.selectedThreadIds.has(id));
  }

  function toggleSelectAll() {
    const all = visibleHeadIds;
    const allSelected = all.length > 0 && all.every((id) => st.selectedThreadIds.has(id));
    for (const id of all) {
      if (allSelected) st.selectedThreadIds.delete(id);
      else st.selectedThreadIds.add(id);
    }
    st.batchDeleteArmed = false;
    st.batchDeleteArmedFor = '';
    renderSidebar();
  }

  function blockedSelection() {
    return st.jobs.some(
      (job) =>
        (job._board_stale || job.recovery?.blocked) && st.selectedThreadIds.has(boardJobKey(job))
    );
  }

  function runBatchAction(id) {
    if (id === 'select-all') {
      toggleSelectAll();
      return;
    }
    const selected = selectedVisibleIds();
    if (selected.length === 0 || blockedSelection()) return;
    if (id === 'archive') {
      st.batchDeleteArmed = false;
      st.batchDeleteArmedFor = '';
      void runBatchArchive(selected, st.nav !== 'ledger');
      return;
    }
    if (!st.batchDeleteArmed) {
      st.batchDeleteArmed = true;
      st.batchDeleteArmedFor = selected.join(',');
      renderSidebar();
      return;
    }
    void runBatchDelete(selected);
  }

  // Every button paints its label and disabled state on creation: patchKeyedChildren only calls
  // update() on reused nodes, so a create-time placeholder would flash an empty black button.
  function paintBatchBtn(node, tr, id) {
    const selected = selectedVisibleIds();
    const count = selected.length;
    const blocked = blockedSelection();
    node.className = 'braid-wb-batch-btn';
    if (id === 'select-all') {
      const total = visibleHeadIds.length;
      const allSelected = total > 0 && count === total;
      if (allSelected) node.classList.add('is-active');
      node.textContent = `${allSelected ? tr.wbBatchCancelBtn : tr.setSessionsSelectAll} ${count}/${total}`;
      return;
    }
    if (id === 'archive') {
      node.textContent =
        st.nav === 'ledger' ? tr.wbBatchUnarchiveBtn(count) : tr.wbBatchArchiveBtn(count);
      node.disabled = count === 0 || Boolean(st.batchArchiving) || blocked;
      return;
    }
    node.classList.add('is-danger');
    node.textContent = st.batchDeleteArmed
      ? `${tr.deleteConfirmInline} (${count})`
      : tr.setSessionsBatchDel(count);
    node.disabled = count === 0 || Boolean(st.batchDeleting) || blocked;
  }

  function buildBatchBtn(tr, id) {
    const btn = el('button', 'braid-wb-batch-btn');
    btn.type = 'button';
    btn.setAttribute('data-action', `wb-batch-${id}`);
    btn.addEventListener('click', () => runBatchAction(id));
    paintBatchBtn(btn, tr, id);
    return btn;
  }

  function paintBatchGroup(host, tr, defs) {
    if (!host) return;
    patchKeyedChildren(host, defs, {
      getKey: (def) => def.id,
      create: (def) => buildBatchBtn(tr, def.id),
      update: (node, def) => paintBatchBtn(node, tr, def.id),
    });
  }

  function paintBatchBar(tr, canBatch) {
    if (!st.selectMode || !canBatch) {
      if (batchBar && batchBar.parentNode) batchBar.parentNode.removeChild(batchBar);
      batchBar = null;
      batchLeft = null;
      batchRight = null;
      st.batchDeleteArmed = false;
      st.batchDeleteArmedFor = '';
      return;
    }
    if (!batchBar) {
      batchBar = el('div', 'braid-wb-batch-bar');
      batchLeft = el('div', 'braid-wb-batch-left');
      batchRight = el('div', 'braid-wb-batch-right');
      batchBar.append(batchLeft, batchRight);
      sidebar.insertBefore(batchBar, sidebarSkeleton.scroll);
    }
    // Leaving the checked set (or re-checking a row) disarms an unconfirmed delete.
    const sig = selectedVisibleIds().join(',');
    if (st.batchDeleteArmed && (st.batchDeleteArmedFor !== sig || blockedSelection())) {
      st.batchDeleteArmed = false;
      st.batchDeleteArmedFor = '';
    }
    paintBatchGroup(batchLeft, tr, [{ id: 'select-all' }]);
    const right = [{ id: 'archive' }];
    if (adapter && typeof adapter.deleteJobs === 'function') right.push({ id: 'delete' });
    paintBatchGroup(batchRight, tr, right);
  }

  function paintBatchResult(tr) {
    if (batchResultPanel?.parentNode) batchResultPanel.parentNode.removeChild(batchResultPanel);
    batchResultPanel = null;
    const result = st.batchResult;
    if (!result || !Array.isArray(result.results) || result.results.length === 0) return;
    const counts = { success: 0, skipped: 0, failed: 0, pending: 0 };
    for (const item of result.results) {
      if (Object.prototype.hasOwnProperty.call(counts, item.status)) counts[item.status] += 1;
    }
    const panel = el('section', 'braid-wb-batch-result');
    panel.setAttribute('data-batch-result', result.operation || 'batch');
    panel.setAttribute('role', 'status');
    const head = el('div', 'braid-wb-batch-result-head');
    head.appendChild(el('strong', 'braid-wb-batch-result-title', tr.batchResultTitle));
    const close = el('button', 'braid-mini-btn', tr.batchResultClose);
    close.type = 'button';
    close.setAttribute('data-action', 'close-batch-result');
    close.addEventListener('click', () => {
      st.batchResult = null;
      renderSidebar();
    });
    head.appendChild(close);
    panel.appendChild(head);
    panel.appendChild(
      el(
        'div',
        'braid-wb-batch-result-summary',
        tr.batchResultSummary(counts.success, counts.skipped, counts.failed, counts.pending)
      )
    );
    const list = el('ul', 'braid-wb-batch-result-list');
    for (const item of result.results) {
      const row = el('li', `braid-wb-batch-result-row is-${item.status}`);
      row.setAttribute('data-batch-result-id', item.id);
      const label =
        item.status === 'success'
          ? tr.batchResultSuccess
          : item.status === 'skipped'
            ? tr.batchResultSkipped
            : item.status === 'failed'
              ? tr.batchResultFailed
              : tr.batchResultPending;
      const workspace = item.workspace || item.trajectoryId || '';
      row.append(
        el(
          'span',
          'braid-wb-batch-result-meta',
          [
            tr.batchResultAction(result.operation, result.archived),
            workspace && `${tr.batchResultWorkspace}: ${workspace}`,
          ]
            .filter(Boolean)
            .join(' · ')
        ),
        el('span', 'braid-wb-batch-result-id', item.label || item.id),
        el('span', 'braid-wb-batch-result-state', label),
        el('span', 'braid-wb-batch-result-reason', tr.batchResultReason(item.reason)),
        el('span', 'braid-wb-batch-result-next', tr.batchResultNext(item.next))
      );
      if (item.status === 'failed') {
        const locate = el('button', 'braid-mini-btn', tr.wbLocateTask);
        locate.type = 'button';
        locate.setAttribute('data-action', 'locate-failed-job');
        locate.addEventListener('click', () => {
          if (st.batchResult === result)
            ctx.onFocusJob({
              jobId: item.id,
              trajectoryId: item.trajectoryId,
              executionId: item.executionId,
              parentKey: item.parentKey,
            });
        });
        row.appendChild(locate);
      }
      list.appendChild(row);
    }
    panel.appendChild(list);
    if (counts.failed > 0 && typeof retryBatchResult === 'function') {
      const retry = el('button', 'braid-mini-btn', tr.batchResultRetry);
      retry.type = 'button';
      retry.disabled = Boolean(st.batchInFlight);
      retry.setAttribute('data-action', 'retry-batch-result');
      retry.addEventListener('click', () => void retryBatchResult(st.batchResult));
      panel.appendChild(retry);
    }
    if (counts.pending > 0 && typeof recheckBatchResult === 'function') {
      const recheck = el('button', 'braid-mini-btn', tr.batchResultRecheck);
      recheck.type = 'button';
      recheck.disabled = Boolean(st.batchInFlight);
      recheck.setAttribute('data-action', 'recheck-batch-result');
      recheck.addEventListener('click', () => void recheckBatchResult(st.batchResult));
      panel.appendChild(recheck);
    }
    batchResultPanel = panel;
    sidebar.insertBefore(panel, sidebarSkeleton.scroll);
  }

  // A strip click is a user pick: the smart landing must not bounce it back on the next poll.
  function openNeedsYou() {
    st.userPickedNav = true;
    switchNav('needs_you');
  }

  function renderSidebar() {
    // Rebuilding the search input mid-IME drops the composition buffer and its caret.
    if (searchComposing) {
      sidebarRenderPending = true;
      return;
    }
    const tr = t();
    const sb = ensureSkeleton();
    const isSystemView = st.nav === 'settings' || st.nav === 'routing';

    if (st.sidebarCollapsed) sidebar.classList.add('is-collapsed');
    else sidebar.classList.remove('is-collapsed');
    if (sb.colBtn) {
      sb.colBtn.setAttribute('aria-expanded', String(!st.sidebarCollapsed));
      if (sb.colBtn.title !== tr.wbToggleSidebarTip) sb.colBtn.title = tr.wbToggleSidebarTip;
    }
    if (sb.newBtn) {
      if (sb.newBtn.title !== tr.wbNewDelegationTip) sb.newBtn.title = tr.wbNewDelegationTip;
      if (sb.newLabel && sb.newLabel.textContent !== tr.wbNewDelegation) {
        sb.newLabel.textContent = tr.wbNewDelegation;
      }
    }
    if (sb.commandBtn) {
      sb.commandBtn.title = tr.wbCommandPaletteTip;
      if (sb.commandLabel && sb.commandLabel.textContent !== tr.wbCommandPalette) {
        sb.commandLabel.textContent = tr.wbCommandPalette;
      }
    }
    if (sb.navGroupTasksLabel && sb.navGroupTasksLabel.textContent !== tr.wbNavGroupTasks) {
      sb.navGroupTasksLabel.textContent = tr.wbNavGroupTasks;
    }
    if (sb.navGroupSystemLabel && sb.navGroupSystemLabel.textContent !== tr.wbNavGroupSystem) {
      sb.navGroupSystemLabel.textContent = tr.wbNavGroupSystem;
    }

    // 1. Brand header + telemetry strip + primary nav
    syncTelemetryStrip(sb.telemetry, st.jobs, tr, { onClickNeedsYou: openNeedsYou });
    patchKeyedChildren(sb.navMain, navItemDefs(tr), {
      getKey: (item) => item.id,
      create: (item) => buildNavItem(tr, item),
      update: (node, item) => paintNavItem(node, item),
    });
    patchKeyedChildren(sb.navSystem, systemNavItemDefs(tr), {
      getKey: (item) => item.id,
      create: (item) => buildNavItem(tr, item),
      update: (node, item) => paintNavItem(node, item),
    });

    // 2. Search + optional filters + parent session tree (visible outside system views)
    sb.searchWrap.hidden = isSystemView;
    sb.searchMeta.hidden = isSystemView || !String(st.searchQuery || '').trim();
    sb.filters.hidden = isSystemView || st.nav !== 'ledger';
    sb.treeHdr.hidden = isSystemView;
    const boardError = String(st.boardError || '').trim();
    sb.errorBanner.hidden = !boardError;
    const errorTextValue = boardError || tr.wbBoardLoadFailed;
    if (sb.errorText.textContent !== errorTextValue) sb.errorText.textContent = errorTextValue;
    if (sb.errorRetry.textContent !== tr.wbRetry) sb.errorRetry.textContent = tr.wbRetry;
    if (!isSystemView) {
      if (sb.searchInput.placeholder !== tr.wbSearchPlaceholder) {
        sb.searchInput.placeholder = tr.wbSearchPlaceholder;
      }
      if (sb.searchInput.value !== st.searchQuery) sb.searchInput.value = st.searchQuery;
      if (st.nav === 'ledger') paintFilters(tr);
      const showSearchMeta = Boolean(String(st.searchQuery || '').trim());
      setActionAttr(sb.searchClear, showSearchMeta ? 'clear-search' : '');
    } else {
      setActionAttr(sb.searchClear, '');
    }

    // 3. Quiet footer
    const dark = document.documentElement?.dataset?.braidTheme === 'dark';
    const themeGlyph = dark ? 'sun' : 'moon';
    patchKeyedChildren(sb.themeBtn, [{ id: themeGlyph }], {
      getKey: (glyph) => glyph.id,
      create: (glyph) => svgNode(glyph.id === 'sun' ? SUN_GLYPH_SVG : MOON_GLYPH_SVG),
    });
    const themeTip = dark ? tr.setThemeLight : tr.setThemeDark;
    if (sb.themeBtn.title !== themeTip) sb.themeBtn.title = themeTip;
    const langLabel = st.lang === 'zh' ? '中/EN' : 'EN/中';
    if (sb.langBtn.textContent !== langLabel) sb.langBtn.textContent = langLabel;

    if (isSystemView) {
      patchKeyedChildren(sb.scroll, []);
      paintBatchBar(tr, false);
      paintBatchResult(tr);
      renderSidebarExpandAffordance();
      return;
    }

    const groups = collectVisibleThreads();
    const searchQuery = String(st.searchQuery || '').trim();
    if (searchQuery) {
      const matchedCount = groups.reduce((sum, group) => sum + group.threads.length, 0);
      sb.searchCount.textContent = tr.wbSearchMatches(matchedCount);
      sb.searchCount.setAttribute('data-search-count', String(matchedCount));
      sb.searchClear.textContent = tr.wbClearSearch;
    }
    visibleHeadIds = groups.flatMap((group) => group.threads.map((th) => th.head_job_id));
    const canBatchArchive = Boolean(
      adapter &&
      typeof adapter.archiveJobs === 'function' &&
      (st.nav === 'completed' || st.nav === 'needs_you' || st.nav === 'ledger') &&
      visibleHeadIds.length > 0
    );
    paintTreeHeader(tr, canBatchArchive);
    paintBatchBar(tr, canBatchArchive);
    paintBatchResult(tr);

    const emptyText = searchQuery
      ? tr.wbSearchNoResults(searchQuery)
      : st.nav === 'needs_you'
        ? tr.wbNeedsYouEmpty
        : st.nav === 'completed'
          ? tr.wbCompletedEmpty
          : st.nav === 'tasks'
            ? tr.wbRunningEmpty
            : st.nav === 'ledger'
              ? tr.wbLedgerEmpty
              : tr.emptyWorkspaceTitle;
    const prevScrollTop = sb.scroll.scrollTop;
    threads.paintTree(sb.scroll, tr, groups, collectVisibleWorkspaces(groups), emptyText);
    if (sb.scroll.scrollTop !== prevScrollTop) sb.scroll.scrollTop = prevScrollTop;
    renderSidebarExpandAffordance();
  }

  return {
    render: renderSidebar,
    scrollCardIntoView: (jobId) => threads.scrollCardIntoView(jobId),
    resetScroll: () => {
      if (sidebarSkeleton) sidebarSkeleton.scroll.scrollTop = 0;
    },
    focusSearch: () => focusSafe(searchInputRef),
    clearSearch,
    isComposing: () => searchComposing,
    destroy() {
      forgetSidebarRefs();
      navRefs.clear();
      searchInputRef = null;
      sidebarSkeleton = null;
      batchBar = null;
      batchLeft = null;
      batchRight = null;
      batchResultPanel = null;
      visibleHeadIds = [];
    },
  };
}
