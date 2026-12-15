/* Workbench sidebar: keyed in-place reconciliation of nav, session tree and thread cards. */
function createWorkbenchSidebar(ctx) {
  const {
    st,
    t,
    sidebar,
    adapter,
    toggleSidebar,
    toggleQuickTheme,
    locateTask,
    selectJob,
    switchNav,
    runBatchArchive,
    runBatchDelete,
    refreshBoard,
    collectVisibleThreads,
    collectVisibleWorkspaces,
    renderSidebarExpandAffordance,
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
    colBtn.appendChild(svgNode(SIDEBAR_LEFT_GLYPH_SVG));
    colBtn.addEventListener('click', toggleSidebar);
    head.appendChild(colBtn);

    const nav = el('nav', 'braid-wb-sb-nav');
    const searchWrap = el('div', 'braid-wb-search-wrap');
    searchWrap.appendChild(svgNode(SEARCH_GLYPH_SVG));
    const searchInput = el('input', 'braid-wb-search');
    searchInput.type = 'search';
    bindImeInput(searchInput, (ev) => {
      st.query = (ev && ev.target && ev.target.value) || '';
      renderSidebar();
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
      forgetSidebarRefs();
      renderSidebar();
      onLangPicked();
    });
    foot.appendChild(langBtn);

    const telemetry = el('div', 'braid-wb-telemetry');
    sidebar.append(head, telemetry, nav, searchWrap, filters, treeHdr, scroll, foot);
    sidebarSkeleton = {
      nav,
      telemetry,
      searchWrap,
      searchInput,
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

  const threads = createWorkbenchThreads({ st, t, selectJob, onRerender: () => renderSidebar() });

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
      { id: 'settings', label: tr.wbNavSettings, icon: SLIDERS_GLYPH_SVG, count: null },
    ];
  }

  function paintNavItem(node, item) {
    const refs = navRefs.get(item.id) || {};
    const urgent = Boolean(item.urgent);
    node.className = `braid-wb-nav-item${st.nav === item.id ? ' is-active' : ''}${
      urgent ? ' is-urgent' : ''
    }`;
    if (item.title && node.title !== item.title) node.title = item.title;
    if (refs.label && refs.label.textContent !== item.label) refs.label.textContent = item.label;
    const showBadge = item.count !== null && item.count > 0;
    if (!showBadge) {
      if (refs.badge) {
        node.removeChild(refs.badge);
        refs.badge = null;
      }
      return;
    }
    if (!refs.badge) {
      refs.badge = el('span', 'braid-wb-nav-badge');
      node.appendChild(refs.badge);
    }
    refs.badge.className = `braid-wb-nav-badge${urgent ? ' is-urgent' : ''}`;
    const text = String(item.count);
    if (refs.badge.textContent !== text) refs.badge.textContent = text;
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
      st.userPickedNav = true;
      switchNav(item.id);
    });
    navRefs.set(item.id, { label, badge: null });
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

  function runBatchAction(id) {
    if (id === 'select-all') {
      toggleSelectAll();
      return;
    }
    const selected = selectedVisibleIds();
    if (selected.length === 0) return;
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
      node.disabled = count === 0 || Boolean(st.batchArchiving);
      return;
    }
    node.classList.add('is-danger');
    node.textContent = st.batchDeleteArmed
      ? `${tr.deleteConfirmInline} (${count})`
      : tr.setSessionsBatchDel(count);
    node.disabled = count === 0 || Boolean(st.batchDeleting);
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
    if (st.batchDeleteArmed && st.batchDeleteArmedFor !== sig) {
      st.batchDeleteArmed = false;
      st.batchDeleteArmedFor = '';
    }
    paintBatchGroup(batchLeft, tr, [{ id: 'select-all' }]);
    const right = [{ id: 'archive' }];
    if (adapter && typeof adapter.deleteJobs === 'function') right.push({ id: 'delete' });
    paintBatchGroup(batchRight, tr, right);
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
    const isSettings = st.nav === 'settings';

    if (st.sidebarCollapsed) sidebar.classList.add('is-collapsed');
    else sidebar.classList.remove('is-collapsed');

    // 1. Brand header + telemetry strip + primary nav
    syncTelemetryStrip(sb.telemetry, st.jobs, tr, { onClickNeedsYou: openNeedsYou });
    patchKeyedChildren(sb.nav, navItemDefs(tr), {
      getKey: (item) => item.id,
      create: (item) => buildNavItem(tr, item),
      update: (node, item) => paintNavItem(node, item),
    });

    // 2. Search + optional filters + parent session tree (visible outside settings)
    sb.searchWrap.hidden = isSettings;
    sb.filters.hidden = isSettings || st.nav !== 'ledger';
    sb.treeHdr.hidden = isSettings;
    if (!isSettings) {
      if (sb.searchInput.placeholder !== tr.wbSearchPlaceholder) {
        sb.searchInput.placeholder = tr.wbSearchPlaceholder;
      }
      if (sb.searchInput.value !== st.query) sb.searchInput.value = st.query;
      if (st.nav === 'ledger') paintFilters(tr);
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

    if (isSettings) {
      patchKeyedChildren(sb.scroll, []);
      paintBatchBar(tr, false);
      renderSidebarExpandAffordance();
      return;
    }

    const groups = collectVisibleThreads();
    visibleHeadIds = groups.flatMap((group) => group.threads.map((th) => th.head_job_id));
    const canBatchArchive = Boolean(
      adapter &&
      typeof adapter.archiveJobs === 'function' &&
      (st.nav === 'completed' || st.nav === 'needs_you' || st.nav === 'ledger') &&
      visibleHeadIds.length > 0
    );
    paintTreeHeader(tr, canBatchArchive);
    paintBatchBar(tr, canBatchArchive);

    const emptyText =
      st.nav === 'needs_you'
        ? tr.wbNeedsYouEmpty
        : st.nav === 'completed'
          ? tr.wbCompletedEmpty
          : st.nav === 'tasks'
            ? tr.wbRunningEmpty
            : tr.emptyWorkspaceTitle;
    threads.paintTree(sb.scroll, tr, groups, collectVisibleWorkspaces(groups), emptyText);
    renderSidebarExpandAffordance();
  }

  return {
    render: renderSidebar,
    focusSearch: () => focusSafe(searchInputRef),
    isComposing: () => searchComposing,
  };
}
