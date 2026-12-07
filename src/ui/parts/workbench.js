function isNeedsYouThread(thread) {
  if (!thread || thread.archived) return false;
  const s = String(thread.status || '');
  return Boolean(
    thread.waiting_approval ||
    thread.needs_attention ||
    s === 'error' ||
    s === 'crashed' ||
    s === 'attention'
  );
}

function isRunningThread(thread) {
  if (!thread || thread.archived || isNeedsYouThread(thread)) return false;
  const s = String(thread.status || '');
  return s === 'running' || s === 'queued';
}

function isCompletedThread(thread) {
  if (!thread || thread.archived || isNeedsYouThread(thread)) return false;
  return !isRunningThread(thread);
}

function threadMatchesFilter(thread, filter, query, sessionTitle) {
  const status = String(thread.status || '');
  if (
    filter === 'running' &&
    status !== 'running' &&
    status !== 'queued' &&
    !thread.waiting_approval
  ) {
    return false;
  }
  if (
    filter === 'attention' &&
    !thread.needs_attention &&
    status !== 'error' &&
    status !== 'crashed' &&
    status !== 'attention'
  ) {
    return false;
  }
  if (filter === 'done' && status !== 'done' && status !== 'canceled') return false;
  const q = String(query || '')
    .trim()
    .toLowerCase();
  if (!q) return true;
  const hay =
    `${thread.head_job_id} ${thread.target} ${thread.model || ''} ${thread.prompt_preview || ''} ${sessionTitle || ''}`.toLowerCase();
  return hay.includes(q);
}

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
  let searchInputRef = null;
  let searchComposing = false;
  let sidebarRenderPending = false;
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

  function schedulePoll() {
    if (st.pollTimer) {
      clearTimeout(st.pollTimer);
      st.pollTimer = null;
    }
    if (!isVisible()) return;
    const hasRunning = st.jobs.some((j) => j.status === 'running');
    const delay = st.sseConnected
      ? hasRunning
        ? SSE_RUNNING_POLL_MS
        : SSE_IDLE_POLL_MS
      : hasRunning
        ? RUNNING_POLL_MS
        : IDLE_POLL_MS;
    st.pollTimer = setTimeout(() => void refreshBoard(), delay);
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

  function renderSidebar() {
    // Rebuilding the search input mid-IME drops the composition buffer and its caret.
    if (searchComposing) {
      sidebarRenderPending = true;
      return;
    }
    const tr = t();
    const activeEl = typeof document !== 'undefined' ? document.activeElement : null;
    const keepFocus = Boolean(searchInputRef && activeEl === searchInputRef);
    const selStart = keepFocus ? searchInputRef.selectionStart : null;
    const selEnd = keepFocus ? searchInputRef.selectionEnd : null;
    const stats = (st.sessionTree && st.sessionTree.stats) || { active: 0, archived: 0 };

    if (st.sidebarCollapsed) sidebar.classList.add('is-collapsed');
    else sidebar.classList.remove('is-collapsed');
    sidebar.textContent = '';

    // 1. Brand header + sidebar collapse toggle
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
    sidebar.appendChild(head);

    // 2. Primary Claude-style nav list (Running / Needs You / Completed / Archive / Settings)
    const runningCount = collectBucketThreads(isRunningThread).length;
    const needsYouCount = collectNeedsYouThreads().length;
    const completedCount = collectBucketThreads(isCompletedThread).length;
    const nav = el('nav', 'braid-wb-sb-nav');
    const navDefs = [
      { id: 'tasks', label: tr.wbNavActive, icon: WB_TASKS_GLYPH_SVG, count: runningCount },
      {
        id: 'needs_you',
        label: tr.wbNavNeedsYou,
        icon: WB_TASKS_GLYPH_SVG,
        count: needsYouCount,
        urgent: needsYouCount > 0,
        title: tr.wbNavNeedsYouTip,
      },
      {
        id: 'completed',
        label: tr.wbNavCompleted,
        icon: CHECK_INLINE_SVG,
        count: completedCount,
      },
      { id: 'ledger', label: tr.wbNavLedger, icon: ARCHIVE_GLYPH_SVG, count: stats.archived },
      { id: 'settings', label: tr.wbNavSettings, icon: SLIDERS_GLYPH_SVG, count: null },
    ];
    for (const item of navDefs) {
      const btn = el(
        'button',
        `braid-wb-nav-item${st.nav === item.id ? ' is-active' : ''}${item.urgent ? ' is-urgent' : ''}`
      );
      btn.type = 'button';
      btn.setAttribute('data-wb-nav', item.id);
      if (item.title) btn.title = item.title;
      const left = el('span', 'braid-wb-nav-left');
      left.appendChild(svgNode(item.icon));
      left.appendChild(el('span', '', item.label));
      btn.appendChild(left);
      if (item.count !== null && item.count > 0) {
        btn.appendChild(
          el('span', `braid-wb-nav-badge${item.urgent ? ' is-urgent' : ''}`, String(item.count))
        );
      }
      btn.addEventListener('click', () => {
        st.userPickedNav = true;
        switchNav(item.id);
      });
      nav.appendChild(btn);
    }
    sidebar.appendChild(nav);

    // 3. Search + optional filters + Parent Session Tree (visible outside settings)
    if (st.nav !== 'settings') {
      const searchWrap = el('div', 'braid-wb-search-wrap');
      searchWrap.appendChild(svgNode(SEARCH_GLYPH_SVG));
      const inp = el('input', 'braid-wb-search');
      inp.type = 'search';
      inp.value = st.query;
      inp.placeholder = tr.wbSearchPlaceholder;
      bindImeInput(inp, (ev) => {
        st.query = (ev && ev.target && ev.target.value) || '';
        renderSidebar();
      });
      inp.addEventListener('compositionstart', () => {
        searchComposing = true;
      });
      const endComposition = () => {
        searchComposing = false;
        if (!sidebarRenderPending) return;
        sidebarRenderPending = false;
        renderSidebar();
      };
      inp.addEventListener('compositionend', endComposition);
      // A composition can end without `compositionend` (e.g. the pane is hidden): never wedge.
      inp.addEventListener('blur', endComposition);
      searchInputRef = inp;
      searchWrap.appendChild(inp);
      sidebar.appendChild(searchWrap);

      if (st.nav === 'ledger') {
        const filters = el('div', 'braid-wb-filters');
        const filterDefs = [
          { id: 'all', label: tr.wbFilterAll },
          { id: 'attention', label: tr.wbFilterAttention },
          { id: 'done', label: tr.wbFilterDone },
        ];
        for (const f of filterDefs) {
          const b = el(
            'button',
            `braid-wb-filter-pill${st.filter === f.id ? ' is-active' : ''}`,
            f.label
          );
          b.type = 'button';
          b.setAttribute('data-wb-filter', f.id);
          b.addEventListener('click', () => {
            st.filter = f.id;
            renderSidebar();
          });
          filters.appendChild(b);
        }
        sidebar.appendChild(filters);
      }

      const treeHdr = el('div', 'braid-wb-tree-hdr');
      const projLabel = st.projectName || projectShortName(st.workspace, tr.setProjShortFallback);
      treeHdr.appendChild(el('span', 'braid-wb-tree-ws', `${tr.scopeWorkspace} · ${projLabel}`));
      const groups = collectVisibleThreads();
      const visibleHeadIds = [];
      for (const g of groups) {
        for (const th of g.threads) visibleHeadIds.push(th.head_job_id);
      }
      const treeActs = el('div', 'braid-wb-tree-acts');
      const canBatchArchive = Boolean(
        adapter &&
        typeof adapter.archiveJobs === 'function' &&
        (st.nav === 'completed' || st.nav === 'needs_you' || st.nav === 'ledger') &&
        visibleHeadIds.length > 0
      );
      if (canBatchArchive && st.nav === 'completed' && !st.selectMode) {
        const archAllBtn = el('button', 'braid-mini-btn', tr.wbArchiveAllDoneBtn);
        archAllBtn.type = 'button';
        archAllBtn.disabled = Boolean(st.batchArchiving);
        archAllBtn.setAttribute('data-action', 'archive-all-completed');
        archAllBtn.addEventListener('click', () => void runBatchArchive(visibleHeadIds, true));
        treeActs.appendChild(archAllBtn);
      }
      if (canBatchArchive) {
        const selBtn = el(
          'button',
          `braid-mini-btn${st.selectMode ? ' is-active' : ''}`,
          st.selectMode ? tr.wbBatchCancelBtn : tr.wbBatchSelectBtn
        );
        selBtn.type = 'button';
        selBtn.setAttribute('data-action', 'toggle-batch-select');
        selBtn.addEventListener('click', () => {
          st.selectMode = !st.selectMode;
          if (!st.selectMode) st.selectedThreadIds.clear();
          renderSidebar();
        });
        treeActs.appendChild(selBtn);
      }
      const refBtn = el('button', 'braid-ins-icon-btn', '↻');
      refBtn.type = 'button';
      refBtn.title = tr.refreshTip;
      refBtn.addEventListener('click', () => void refreshBoard());
      treeActs.appendChild(refBtn);
      treeHdr.appendChild(treeActs);
      sidebar.appendChild(treeHdr);

      if (st.selectMode && canBatchArchive) {
        const bBar = el('div', 'braid-wb-batch-bar');
        const isLedger = st.nav === 'ledger';
        const selectedVisible = visibleHeadIds.filter((id) => st.selectedThreadIds.has(id));
        const actBtn = el(
          'button',
          'braid-ins-btn is-primary',
          isLedger
            ? tr.wbBatchUnarchiveBtn(selectedVisible.length)
            : tr.wbBatchArchiveBtn(selectedVisible.length)
        );
        actBtn.type = 'button';
        actBtn.disabled = selectedVisible.length === 0 || Boolean(st.batchArchiving);
        actBtn.setAttribute('data-action', 'wb-batch-archive');
        actBtn.addEventListener('click', () => void runBatchArchive(selectedVisible, !isLedger));
        bBar.appendChild(actBtn);
        sidebar.appendChild(bBar);
      }

      const scroll = el('div', 'braid-wb-list-scroll');
      if (groups.length === 0) {
        const emptyText =
          st.nav === 'needs_you'
            ? tr.wbNeedsYouEmpty
            : st.nav === 'completed'
              ? tr.wbCompletedEmpty
              : st.nav === 'tasks'
                ? tr.wbRunningEmpty
                : tr.emptyWorkspaceTitle;
        scroll.appendChild(el('div', 'braid-ins-muted', emptyText));
      } else {
        for (const { sess, title, threads } of groups) {
          const isOpen = !st.collapsedSessions.has(sess.key) || Boolean(st.query);
          const sBox = el('div', `braid-tree-sess${sess.is_current ? ' is-current' : ''}`);
          sBox.setAttribute('data-parent-session', sess.key);

          const sHdr = el('button', 'braid-tree-sess-hdr');
          sHdr.type = 'button';
          sHdr.appendChild(el('span', 'braid-tree-chev', isOpen ? '▾' : '▸'));
          const tSpan = el('span', 'braid-tree-sess-title', title);
          tSpan.title = title;
          sHdr.appendChild(tSpan);
          if (sess.host && sess.host !== 'cli') {
            sHdr.appendChild(
              el('span', 'braid-tree-host-tag braid-mono', String(sess.host).toUpperCase())
            );
          }
          sHdr.appendChild(el('span', 'braid-tree-sess-count', String(threads.length)));
          sHdr.addEventListener('click', () => {
            if (st.collapsedSessions.has(sess.key)) st.collapsedSessions.delete(sess.key);
            else st.collapsedSessions.add(sess.key);
            renderSidebar();
          });
          sBox.appendChild(sHdr);

          if (isOpen) {
            const kids = el('div', 'braid-tree-children');
            for (const th of threads) {
              const isSelected =
                st.selectedId === th.head_job_id ||
                (Array.isArray(th.turn_ids) && th.turn_ids.includes(st.selectedId));
              const card = el('button', `braid-wb-card${isSelected ? ' is-selected' : ''}`);
              card.type = 'button';
              card.setAttribute('data-job-id', th.head_job_id);
              const top = el('div', 'braid-wb-card-top');
              if (st.selectMode) {
                const chk = el('input', 'braid-wb-card-chk');
                chk.type = 'checkbox';
                chk.checked = st.selectedThreadIds.has(th.head_job_id);
                chk.setAttribute('data-batch-select-job', th.head_job_id);
                chk.addEventListener(
                  'click',
                  (ev) => ev && ev.stopPropagation && ev.stopPropagation()
                );
                chk.addEventListener('change', () => {
                  if (chk.checked) st.selectedThreadIds.add(th.head_job_id);
                  else st.selectedThreadIds.delete(th.head_job_id);
                  renderSidebar();
                });
                top.appendChild(chk);
              }
              const dotCls = th.waiting_approval
                ? 'is-waiting'
                : th.status === 'running' || th.status === 'queued'
                  ? 'is-running'
                  : th.status === 'done'
                    ? 'is-done'
                    : th.status === 'attention'
                      ? 'is-attention'
                      : th.status === 'canceled'
                        ? 'is-canceled'
                        : 'is-error';
              top.appendChild(el('span', `braid-wb-dot ${dotCls}`));
              top.appendChild(
                el('span', 'braid-wb-card-title', th.prompt_preview || th.head_job_id)
              );
              card.appendChild(top);

              const meta = el('div', 'braid-wb-card-meta');
              const mLeft = el('span', 'braid-wb-card-meta-left');
              mLeft.appendChild(
                el('span', '', `${th.target} · ${shortModelLabel(th.model, th.effort)}`)
              );
              if (th.turn_count > 1) {
                mLeft.appendChild(el('span', 'braid-pill-tag', tr.threadBadge(th.turn_count)));
              }
              if (th.worktree_name) {
                mLeft.appendChild(el('span', 'braid-pill-tag', `wt:${th.worktree_name}`));
              }
              if (th.worktree_status === 'missing') {
                mLeft.appendChild(el('span', 'braid-pill-tag', tr.wtMissingBadge));
              } else if (th.needs_cleanup) {
                mLeft.appendChild(el('span', 'braid-pill-tag', tr.wtNeedsCleanup));
              }
              meta.appendChild(mLeft);
              meta.appendChild(el('span', '', formatTimeTag(th.latest_at, tr)));
              card.appendChild(meta);
              card.addEventListener('click', () => {
                if (st.selectMode) {
                  if (st.selectedThreadIds.has(th.head_job_id)) {
                    st.selectedThreadIds.delete(th.head_job_id);
                  } else {
                    st.selectedThreadIds.add(th.head_job_id);
                  }
                  renderSidebar();
                  return;
                }
                selectJob(th.head_job_id);
              });
              kids.appendChild(card);
            }
            sBox.appendChild(kids);
          }
          scroll.appendChild(sBox);
        }
      }
      sidebar.appendChild(scroll);
      if (keepFocus) {
        focusSafe(inp);
        if (typeof selStart === 'number' && typeof inp.setSelectionRange === 'function') {
          try {
            inp.setSelectionRange(selStart, typeof selEnd === 'number' ? selEnd : selStart);
          } catch {
            /* ignore unsupported input types */
          }
        }
      }
    } else {
      sidebar.appendChild(el('div', 'braid-wb-list-scroll'));
    }

    // 4. Quiet footer: Theme quick toggle + Language toggle
    const foot = el('div', 'braid-wb-sb-foot');
    const leftGroup = el('div', 'braid-wb-foot-group');
    const themeBtn = el('button', 'braid-ins-icon-btn');
    themeBtn.type = 'button';
    themeBtn.title = st.themeMode === 'dark' ? tr.setThemeLight : tr.setThemeDark;
    themeBtn.setAttribute('data-action', 'toggle-theme');
    themeBtn.appendChild(svgNode(st.themeMode === 'dark' ? SUN_GLYPH_SVG : MOON_GLYPH_SVG));
    themeBtn.addEventListener('click', toggleQuickTheme);
    leftGroup.appendChild(themeBtn);
    foot.appendChild(leftGroup);

    const langBtn = el('button', 'braid-wb-lang-btn', st.lang === 'zh' ? '中/EN' : 'EN/中');
    langBtn.type = 'button';
    langBtn.addEventListener('click', () => {
      st.lang = st.lang === 'zh' ? 'en' : 'zh';
      try {
        localStorage.setItem(LANG_STORAGE_KEY, st.lang);
      } catch {}
      renderSidebar();
      if (inspectorCtrl) inspectorCtrl.refresh();
      if (settingsCtrl) switchNav('settings');
    });
    foot.appendChild(langBtn);
    sidebar.appendChild(foot);
    renderSidebarExpandAffordance();
  }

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
    if (ev.key === '/' && !typing && searchInputRef) {
      ev.preventDefault?.();
      focusSafe(searchInputRef);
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
    void refreshBoard();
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
        if (!st.destroyed) schedulePoll();
      }
    );
  }
  let unsubEvents = isVisible() ? attachEvents() : null;

  switchNav('tasks');
  if (adapter && typeof adapter.getSettings === 'function') {
    void adapter
      .getSettings({ includeTargets: false })
      .then((res) => {
        if (!st.destroyed && res && res.ok && res.config && res.config.ui) {
          st.uiPrefs = Object.assign({}, st.uiPrefs, res.config.ui);
          if (res.config.ui.palette) st.palette = res.config.ui.palette;
          if (res.config.ui.theme) st.themeMode = res.config.ui.theme;
          applyBraidAppearance(st.palette, st.themeMode, root);
        }
      })
      .catch(() => {});
  }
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
