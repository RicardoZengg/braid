/* Inspector stage renderer: focus-preserving rebuild on context change, in-place live patching. */
function createInspectorRender(ctx) {
  const {
    st,
    t,
    adapter,
    activeTrajectoryId,
    root,
    ensureDiff,
    onClose,
    onToggleSidebar,
    getSidebarCollapsed,
    getParentTitle,
    onSelectJobId,
    onDeleted,
    onChanged,
    emitCmd,
    clearDelTimer,
  } = ctx;

  const stageApi = createInspectorStage(ctx);

  function hasActiveInput() {
    const selection = document.getSelection?.();
    if (selection && !selection.isCollapsed && root.contains(selection.anchorNode)) return true;
    const active = typeof document !== 'undefined' ? document.activeElement : null;
    if (!active || !root.contains(active)) return false;
    const tag = String(active.tagName || '').toLowerCase();
    return tag === 'input' || tag === 'textarea' || active.isContentEditable === true;
  }

  // Rebuilding the stage wipes focus, selection and open <details>. While the user types in the
  // inspector, keep the DOM alive and flush the pending rebuild once focus leaves.
  function resumeRender() {
    if (!st.renderDeferred || st.resumeTimer) return;
    st.resumeTimer = setTimeout(() => {
      st.resumeTimer = null;
      if (st.destroyed || st.renderDeferred === false || hasActiveInput()) return;
      st.renderDeferred = false;
      render({ force: true });
    }, 0);
  }
  root.addEventListener('focusout', resumeRender);
  document.addEventListener?.('selectionchange', resumeRender);
  ctx.releaseSelection = () => {
    root.removeEventListener?.('focusout', resumeRender);
    document.removeEventListener?.('selectionchange', resumeRender);
    if (st.resumeTimer) {
      clearTimeout(st.resumeTimer);
      st.resumeTimer = null;
    }
  };

  let stageRef = null;

  async function handleDeleteJob(tr) {
    if (!st.job || st.deletingId || ctx.recoveryBlocked('delete')) return;
    const epoch = st.selectionEpoch;
    try {
      if (!st.deleteConfirm) {
        st.deleteConfirm = true;
        st.deleteTimer = setTimeout(() => {
          st.deleteConfirm = false;
          st.deleteTimer = null;
          if (!st.destroyed) render();
        }, DELETE_CONFIRM_MS);
        render();
        return;
      }
      clearDelTimer();
      const id = st.job.id;
      st.deletingId = id;
      render();
      if (ctx.deleteSessionJob) {
        await ctx.deleteSessionJob(st.job, st.job.status === 'running');
        return;
      }
      const trajectoryId = activeTrajectoryId();
      const res = await adapter.deleteJobs({
        ids: [id],
        trajectoryId,
        cancelRunning: st.job.status === 'running',
      });
      if (res && res.ok && (!Array.isArray(res.deleted) || res.deleted.length > 0)) {
        // 广播可能同步切换选中行。只在回执到达前已切换时跳过原任务的刷新。
        const stillSelected = epoch === st.selectionEpoch;
        if (Array.isArray(res.deleted))
          patchSharedUi({ jobsRemoved: { trajectoryId, ids: new Set(res.deleted) } });
        showBraidToast(`${tr.deleteBtn} ✓`, 'ok');
        if (stillSelected) onDeleted?.(id);
        return;
      }
      const skip = res && Array.isArray(res.skipped_running) ? res.skipped_running.length : 0;
      showBraidToast(
        skip > 0
          ? tr.setSessionsDelSkippedRunning(skip)
          : (res && res.error) || tr.diffReviewErrToast,
        'error'
      );
    } catch (err) {
      showBraidToast((err && err.message) || tr.diffReviewErrToast, 'error');
    } finally {
      if (st.deletingId && epoch === st.selectionEpoch) {
        st.deletingId = null;
        if (!st.destroyed) render();
      }
    }
  }

  function tabStampNow() {
    return [
      st.detailStamp,
      st.detailRev,
      st.diffStamp,
      st.diffRev,
      st.diffMode,
      st.diffLoading ? 1 : 0,
      st.diffComments.length,
      st.activeCommentKey || '',
      st.diffFilterQuery,
      st.expandedBursts.size,
      st.collapsedDiffFiles.size,
      st.expandedDiffFiles ? st.expandedDiffFiles.size : 0,
      st.hideGeneratedDiff ? 1 : 0,
    ].join('~');
  }

  // Sticky auto-scroll: only a live run follows its tail while the reader stays near the bottom.
  // A settled job opens at the top so a long reply reads from the beginning.
  function mountScrollLatest(main, host, tr) {
    const btn = el('button', 'braid-scroll-latest braid-mini-btn', tr.scrollLatestBtn);
    btn.type = 'button';
    btn.hidden = st.stickScroll;
    btn.addEventListener('click', () => {
      st.stickScroll = true;
      btn.hidden = true;
      scrollNodeToBottom(main, true);
    });
    main.addEventListener('scroll', () => {
      st.stickScroll = isScrollNearBottom(main);
      btn.hidden = st.stickScroll;
      if (st.stickScroll && st.renderDeferred && !hasActiveInput()) {
        st.renderDeferred = false;
        render();
      }
    });
    host.appendChild(btn);
  }

  function renderDiffTab(tr) {
    return renderInteractiveDiffTab({
      st,
      tr,
      adapter,
      trajectoryId: activeTrajectoryId(),
      root,
      render,
      ensureDiff,
      emitCmd,
      onContinueLaunched: (newJobId) => {
        if (typeof onChanged === 'function') onChanged(newJobId);
      },
    });
  }

  function detailState() {
    if (!st.job) return ctx.getBoardError?.() ? 'failed' : 'empty';
    if (ctx.detailBlocked()) return st.detail ? 'stale' : 'failed';
    if (!st.detail && st.detailLoading) return 'loading';
    return st.detail?.result_text || ctx.hasLiveStream() ? 'success' : 'empty';
  }

  function render(opts) {
    if (st.destroyed) return;
    root.setAttribute('data-detail-state', detailState());
    // Only background refreshes may defer: user-initiated renders must land immediately or the
    // diff filter / Ctrl+Enter follow-up would keep showing stale state while focused.
    if (opts && opts.deferIfTyping && hasActiveInput()) {
      if (ctx.detailBlocked()) {
        for (const action of [
          'delete-job',
          'cancel-job',
          'restart-job',
          'quick-followup',
          'steer-preview',
          'steer-confirm',
          'send-diff-review',
          'archive-job',
          'cleanup-worktree',
          'force-cleanup-worktree',
        ]) {
          const button = root.querySelector(`[data-action="${action}"]`);
          if (button) button.disabled = true;
        }
      }
      st.renderDeferred = true;
      return;
    }
    st.renderDeferred = false;
    if ((opts && opts.force) || stageApi.needsRebuild()) renderNow();
    else stageApi.patchStage();
    if (st.restoreScroll && st.mainScrollEl && (st.activeTab === 'diff' ? st.diff : st.detail)) {
      st.mainScrollEl.scrollTop = st.restoreScroll;
      st.restoreScroll = 0;
    }
    if (st.restoreTimelineScroll && st.timelineScrollEl) {
      st.timelineScrollEl.scrollTop = st.restoreTimelineScroll;
      st.restoreTimelineScroll = 0;
    }
  }

  function renderNow() {
    if (st.destroyed) return;
    const prevScroll = st.mainScrollEl ? st.mainScrollEl.scrollTop : 0;
    const tr = t();
    root.textContent = '';
    stageRef = null;
    st.timelineScrollEl = null;

    if (!st.job) {
      const empty = el('div', 'braid-ins-empty');
      empty.appendChild(svgNode(PIXEL_BRAID_SVG));
      const error = ctx.getBoardError?.();
      if (error) {
        empty.appendChild(el('div', 'braid-ins-muted', error));
        root.appendChild(empty);
        stageApi.mark({ tr, jobId: null, tab: st.activeTab, tabStamp: '' });
        return;
      }
      empty.appendChild(el('div', 'braid-ins-muted', tr.wbSelectHint));
      const actions = el('div', 'braid-ins-empty-actions');
      if (typeof ctx.onNewDelegation === 'function') {
        const newBtn = el(
          'button',
          'braid-btn-primary braid-ins-empty-primary',
          tr.wbNewDelegation
        );
        newBtn.type = 'button';
        newBtn.setAttribute('data-action', 'new-delegation');
        newBtn.title = tr.wbNewDelegationTip;
        newBtn.addEventListener('click', () => ctx.onNewDelegation(newBtn));
        actions.appendChild(newBtn);
      }
      if (ctx.getNav() === 'ledger') {
        if (typeof ctx.onShowTasks === 'function') {
          const tasksBtn = el('button', 'braid-btn-secondary', tr.wbShowAllTasks);
          tasksBtn.type = 'button';
          tasksBtn.setAttribute('data-action', 'show-tasks');
          tasksBtn.addEventListener('click', () => ctx.onShowTasks());
          actions.appendChild(tasksBtn);
        }
      } else if (typeof ctx.onShowArchived === 'function') {
        const archiveBtn = el('button', 'braid-btn-secondary', tr.wbShowArchived);
        archiveBtn.type = 'button';
        archiveBtn.setAttribute('data-action', 'show-archived');
        archiveBtn.addEventListener('click', () => ctx.onShowArchived());
        actions.appendChild(archiveBtn);
      }
      if (typeof ctx.onSwitchWorkspace === 'function') {
        const wsBtn = el('button', 'braid-btn-secondary', tr.wbSwitchWorkspace);
        wsBtn.type = 'button';
        wsBtn.setAttribute('data-action', 'switch-workspace');
        wsBtn.addEventListener('click', () => ctx.onSwitchWorkspace());
        actions.appendChild(wsBtn);
      }
      if (actions.children.length > 0) empty.appendChild(actions);
      root.appendChild(empty);
      stageApi.mark({ tr, jobId: null, tab: st.activeTab, tabStamp: '' });
      return;
    }

    const running = stageApi.isRunningJob();

    // Single-line Claude Top Bar
    const topbar = el('header', 'braid-ins-topbar');
    const topLeft = el('div', 'braid-ins-top-left');
    if (typeof onToggleSidebar === 'function' && getSidebarCollapsed()) {
      const reopenBtn = el('button', 'braid-ins-icon-btn');
      reopenBtn.type = 'button';
      reopenBtn.title = tr.wbToggleSidebarTip;
      reopenBtn.appendChild(svgNode(SIDEBAR_LEFT_GLYPH_SVG));
      reopenBtn.addEventListener('click', () => onToggleSidebar());
      topLeft.appendChild(reopenBtn);
    }
    const parentName = getParentTitle(st.job) || st.job.prompt_preview || st.job.id;
    const sessLbl = el('span', 'braid-ins-crumb-session', parentName);
    sessLbl.title = parentName;
    topLeft.appendChild(sessLbl);
    topLeft.appendChild(el('span', 'braid-ins-crumb-sep', '›'));
    const agentCrumb = el('span', 'braid-ins-crumb-agent');
    agentCrumb.appendChild(brandIcon(st.job.target, 14));
    const agentLabel = `${st.job.target} · ${shortModelLabel(st.job.model, st.job.effort)}`;
    agentCrumb.appendChild(el('span', 'braid-ins-crumb-agent-label', agentLabel));
    // The crumb truncates: hovering still has to reveal the full model id and its effort.
    agentCrumb.title = `${st.job.target} · ${st.job.model || 'default'}${
      st.job.effort ? ` · ${st.job.effort}` : ''
    }`;
    topLeft.appendChild(agentCrumb);
    if (st.job.readonly) topLeft.appendChild(el('span', 'braid-pill-tag', tr.readOnly));
    if (st.job.handed_off_from) {
      const hoMeta = st.detail && st.detail.handed_off_from_meta;
      const hoTag = el(
        typeof onSelectJobId === 'function' ? 'button' : 'span',
        'braid-pill-tag braid-handoff-pill',
        tr.handoffFromBadge(hoMeta && hoMeta.target)
      );
      hoTag.setAttribute('data-handed-off-from', st.job.handed_off_from);
      hoTag.title = st.job.handed_off_from;
      if (typeof onSelectJobId === 'function') {
        hoTag.type = 'button';
        hoTag.addEventListener('click', () => onSelectJobId(st.job.handed_off_from));
      }
      topLeft.appendChild(hoTag);
    }
    if (st.job.forked_from) {
      const fkMeta = st.detail && st.detail.forked_from_meta;
      const fkTag = el(
        typeof onSelectJobId === 'function' ? 'button' : 'span',
        'braid-pill-tag braid-fork-pill',
        tr.forkedFromBadge(fkMeta && fkMeta.target)
      );
      fkTag.setAttribute('data-forked-from', st.job.forked_from);
      fkTag.title = `Forked from ${st.job.forked_from}`;
      if (typeof onSelectJobId === 'function') {
        fkTag.type = 'button';
        fkTag.addEventListener('click', () => onSelectJobId(st.job.forked_from));
      }
      topLeft.appendChild(fkTag);
    }
    if (st.job.archived_at) topLeft.appendChild(el('span', 'braid-pill-tag', tr.archivedBadge));
    topbar.appendChild(topLeft);

    const topRight = el('div', 'braid-ins-top-right');
    const tabs = el('nav', 'braid-ins-tabs');
    const tabDefs = [
      { id: 'conversation', label: tr.insTabConversation },
      { id: 'diff', label: tr.insTabDiff },
      { id: 'trace', label: tr.insTabTrace },
    ];
    for (const def of tabDefs) {
      const btn = el(
        'button',
        `braid-ins-tab${st.activeTab === def.id ? ' is-active' : ''}`,
        def.label
      );
      btn.type = 'button';
      btn.setAttribute('data-ins-tab', def.id);
      btn.addEventListener('click', () => {
        st.activeTab = def.id;
        if (def.id === 'diff') void ensureDiff();
        render();
      });
      tabs.appendChild(btn);
    }
    topRight.appendChild(tabs);

    const tools = el('div', 'braid-ins-top-tools');
    const splitBtn = el(
      'button',
      `braid-ins-icon-btn${st.activeTab === 'split' ? ' is-active' : ''}`
    );
    splitBtn.type = 'button';
    splitBtn.title = tr.insSplitToggle;
    splitBtn.setAttribute('data-ins-tab', 'split');
    splitBtn.appendChild(svgNode(SPLIT_GLYPH_SVG));
    splitBtn.addEventListener('click', () => {
      st.activeTab = st.activeTab === 'split' ? 'conversation' : 'split';
      render();
    });
    tools.appendChild(splitBtn);

    if (st.job.status === 'running' && adapter && adapter.cancelJob) {
      const cancelBtn = el(
        'button',
        'braid-ins-btn is-danger',
        st.canceling ? tr.cancelingBtn : tr.cancelBtn
      );
      cancelBtn.type = 'button';
      cancelBtn.setAttribute('data-action', 'cancel-job');
      const blocked = ctx.recoveryBlocked('cancel');
      cancelBtn.disabled = st.canceling || Boolean(blocked);
      if (blocked) cancelBtn.title = recoveryMessage(blocked, tr);
      cancelBtn.addEventListener('click', async () => {
        if (!st.job || st.canceling || ctx.recoveryBlocked('cancel')) return;
        const epoch = st.selectionEpoch;
        st.canceling = true;
        render();
        try {
          const res = await adapter.cancelJob(st.job.id, recoveryTarget(st.job, st.detail));
          if (res?.ok === false) throw new Error(res.error || tr.recoveryStale);
          if (typeof onChanged === 'function') onChanged();
        } catch (err) {
          showBraidToast((err && err.message) || tr.diffReviewErrToast, 'error');
        } finally {
          if (epoch === st.selectionEpoch) {
            st.canceling = false;
            if (!st.destroyed) render();
          }
        }
      });
      tools.appendChild(cancelBtn);
    }

    if (adapter && adapter.archiveJobs && st.job.status !== 'running') {
      const archBtn = el('button', `braid-ins-icon-btn${st.job.archived_at ? ' is-active' : ''}`);
      archBtn.type = 'button';
      archBtn.disabled = Boolean(st.archiving || ctx.recoveryBlocked('archive'));
      archBtn.title = st.job.archived_at ? tr.unarchiveBtn : tr.archiveBtn;
      archBtn.setAttribute('data-action', 'archive-job');
      archBtn.appendChild(svgNode(ARCHIVE_GLYPH_SVG));
      archBtn.addEventListener('click', () => void ctx.handleArchiveToggle());
      tools.appendChild(archBtn);
    }

    if (adapter && adapter.deleteJobs) {
      const delBtn = el(
        'button',
        st.deleteConfirm ? 'braid-ins-btn is-danger' : 'braid-ins-icon-btn',
        st.deletingId === st.job.id
          ? tr.deletingBtn
          : st.deleteConfirm
            ? st.job.status === 'running'
              ? tr.deleteStopAndDel
              : tr.deleteConfirmInline
            : ''
      );
      delBtn.type = 'button';
      delBtn.title = tr.deleteTip;
      delBtn.setAttribute('data-action', 'delete-job');
      delBtn.disabled = Boolean(ctx.recoveryBlocked('delete')) || st.deletingId === st.job.id;
      if (!st.deleteConfirm && st.deletingId !== st.job.id)
        delBtn.appendChild(svgNode(TRASH_GLYPH_SVG));
      delBtn.addEventListener('click', () => void handleDeleteJob(tr));
      tools.appendChild(delBtn);
    }

    const asideBtn = el('button', `braid-ins-icon-btn${st.asideOpen ? ' is-active' : ''}`);
    asideBtn.type = 'button';
    asideBtn.title = tr.insToggleAsideTip;
    asideBtn.setAttribute('data-action', 'toggle-aside');
    asideBtn.appendChild(svgNode(PANEL_RIGHT_GLYPH_SVG));
    asideBtn.addEventListener('click', () => {
      st.asideOpen = !st.asideOpen;
      render();
    });
    tools.appendChild(asideBtn);

    if (typeof onClose === 'function') {
      const closeBtn = el('button', 'braid-ins-icon-btn');
      closeBtn.type = 'button';
      closeBtn.title = 'Close (Esc)';
      closeBtn.appendChild(svgNode(CLOSE_GLYPH_SVG));
      closeBtn.addEventListener('click', () => onClose());
      tools.appendChild(closeBtn);
    }
    topRight.appendChild(tools);
    topbar.appendChild(topRight);
    root.appendChild(topbar);

    if (ctx.detailBlocked()) {
      const message = st.detail
        ? tr.insReadStale(new Date(st.lastRefreshAt).toLocaleTimeString())
        : st.detailError || tr.insReadFailed;
      const notice = el('div', 'braid-ins-notice', message);
      notice.setAttribute('role', 'status');
      const retry = el('button', 'braid-mini-btn', tr.wbRetry);
      retry.type = 'button';
      retry.setAttribute('data-action', 'retry-detail');
      retry.addEventListener('click', ctx.retryDetail);
      notice.appendChild(retry);
      root.appendChild(notice);
    }
    const grid = el('div', 'braid-ins-grid');
    const main = el('div', 'braid-ins-main');
    st.mainScrollEl = main;
    const isWide = st.activeTab === 'split' || st.activeTab === 'diff' || st.activeTab === 'flow';
    const stream = el('div', `braid-ins-stream${isWide ? ' is-wide' : ''}`);

    const mounted = {
      tr,
      jobId: st.job.id,
      tab: st.activeTab,
      prompt: null,
      summary: null,
      banners: [],
      reply: null,
      followup: null,
      liveBody: null,
      aside: null,
      sigs: {},
    };
    stageRef = mounted;

    if (st.activeTab === 'conversation') {
      const turnBar = ctx.renderTurnStrip(tr);
      if (turnBar) stream.appendChild(turnBar);
      mounted.prompt = ctx.renderUserPromptBubble(tr);
      stream.appendChild(mounted.prompt);
      mounted.summary = ctx.renderExecutionSummary(tr);
      stream.appendChild(mounted.summary);
      const failure = stageApi.resolvedFailure();
      mounted.banners = stageApi.buildBannerNodes(tr, failure);
      for (const node of mounted.banners) stream.appendChild(node);
      mounted.reply = ctx.renderAssistantReply(tr, { absorbedFailure: Boolean(failure) });
      stream.appendChild(mounted.reply);
      mounted.followup = ctx.renderQuickFollowupBar(tr);

      mounted.liveBody = stageApi.findLiveBody(mounted.reply);
      st.timelineScrollEl = mounted.liveBody;
      mounted.sigs = stageApi.sigs();
    } else if (st.activeTab === 'split') {
      stream.appendChild(ctx.renderSplitView(tr));
    } else if (st.activeTab === 'diff') {
      stream.appendChild(renderDiffTab(tr));
    } else {
      stream.appendChild(ctx.renderTraceTab(tr));
    }
    main.appendChild(stream);
    grid.appendChild(main);
    if (running) mountScrollLatest(main, grid, tr);
    mounted.aside = ctx.renderMetaAside(tr);
    grid.appendChild(mounted.aside);
    root.appendChild(grid);
    if (mounted.followup) root.appendChild(mounted.followup);
    mounted.sigs.aside = stageApi.sigs().aside;
    mounted.tabStamp = st.activeTab === 'conversation' ? '' : tabStampNow();
    stageApi.mark(mounted);
    if (running && st.stickScroll) scrollNodeToBottom(main, false);
    else if (prevScroll > 0) main.scrollTop = prevScroll;
  }

  // Same job, same tab: repaint only what actually changed.

  return { render, renderNow, renderDiffTab, stage: () => stageRef };
}
