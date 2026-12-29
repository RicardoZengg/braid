/* Board task rows: summary card, status pills, inline delete confirm and cascade bar. */
function createBoardCards(ctx) {
  const { state, t, adapter } = ctx;

  function renderCascadeConfirmBar(rec, job) {
    const show = state.cascadeDeleteId === job.id;
    rec.confirmBar.hidden = !show;
    if (!show) return;
    const tr = t();
    const isRunning = job.status === 'running';
    const threadSize = job.thread_size || 1;
    const busy = state.deletingIds.has(job.id);
    const blocked = recoveryBlock(
      job,
      state.details.get(job.id),
      isRunning ? 'cancel' : 'delete',
      state.boardStale
    );
    const sig = JSON.stringify([
      isRunning,
      threadSize,
      busy,
      state.lang,
      blocked,
      job.worker_state,
    ]);
    if (rec.confirmSig === sig) return;
    rec.confirmSig = sig;
    rec.confirmBar.textContent = '';

    let msgText = tr.deleteRunningMsg;
    if (!isRunning && threadSize > 1) msgText = tr.deleteThreadMsg(threadSize);

    rec.confirmBar.appendChild(el('div', 'braid-del-confirm-msg', msgText));
    rec.confirmBar.appendChild(el('div', 'braid-del-confirm-note', tr.deleteScopeNote));
    const btns = el('div', 'braid-del-confirm-actions');

    if (isRunning) {
      const stopDel = el(
        'button',
        'braid-del-btn-danger',
        busy ? tr.deletingBtn : tr.deleteStopAndDel
      );
      stopDel.type = 'button';
      stopDel.disabled = busy || Boolean(blocked);
      stopDel.addEventListener('click', (ev) => {
        ev.stopPropagation();
        void ctx.executeDelete(job.id, { cancelRunning: true });
      });
      btns.appendChild(stopDel);
    } else {
      const onlyBtn = el('button', 'braid-del-btn-secondary', tr.deleteOnlyThis);
      onlyBtn.type = 'button';
      onlyBtn.disabled = busy || Boolean(blocked);
      onlyBtn.addEventListener('click', (ev) => {
        ev.stopPropagation();
        void ctx.executeDelete(job.id, {});
      });
      btns.appendChild(onlyBtn);

      if (threadSize > 1) {
        const allThreadBtn = el('button', 'braid-del-btn-danger', tr.deleteWholeThread(threadSize));
        allThreadBtn.type = 'button';
        allThreadBtn.disabled = busy || Boolean(blocked);
        allThreadBtn.addEventListener('click', (ev) => {
          ev.stopPropagation();
          void ctx.executeDelete(job.id, { includeThread: true });
        });
        btns.appendChild(allThreadBtn);
      }
    }

    const cancelAction = el('button', 'braid-del-btn-secondary', tr.cancelAction);
    cancelAction.type = 'button';
    cancelAction.addEventListener('click', (ev) => {
      ev.stopPropagation();
      state.cascadeDeleteId = null;
      ctx.renderCardById(job.id);
    });
    btns.appendChild(cancelAction);
    rec.confirmBar.appendChild(btns);
  }

  // Expand or focus a card detail while keeping the board scroll position exactly where it was.
  function openCardDetail(jobId, rec, focusSelector) {
    const prevScroll = ctx.scrollEl ? ctx.scrollEl.scrollTop : 0;
    state.expanded.add(jobId);
    void ctx.loadDetail(jobId, false);
    ctx.renderCardById(jobId);
    if (focusSelector && rec && rec.card) {
      const node = rec.card.querySelector(focusSelector);
      if (node && typeof node.focus === 'function') node.focus();
    }
    if (ctx.scrollEl && ctx.scrollEl.scrollTop !== prevScroll) ctx.scrollEl.scrollTop = prevScroll;
  }

  function toggleCardDetail(jobId, rec, focusSelector) {
    if (state.expanded.has(jobId)) {
      const prevScroll = ctx.scrollEl ? ctx.scrollEl.scrollTop : 0;
      state.expanded.delete(jobId);
      state.detailQueued.delete(jobId);
      if (state.handoffMenuJobId === jobId) state.handoffMenuJobId = null;
      ctx.renderCardById(jobId);
      if (ctx.scrollEl && ctx.scrollEl.scrollTop !== prevScroll)
        ctx.scrollEl.scrollTop = prevScroll;
      return;
    }
    openCardDetail(jobId, rec, focusSelector);
  }

  function quickActionButton(label, action, cls, onClick) {
    const btn = el('button', `braid-task-quick-btn${cls ? ` ${cls}` : ''}`, label);
    btn.type = 'button';
    btn.setAttribute('data-action', action);
    btn.addEventListener('click', (ev) => {
      ev?.stopPropagation?.();
      onClick();
    });
    return btn;
  }

  function followupFocusSelector(job) {
    if (adapter && typeof adapter.continueJob === 'function' && job && job.conversation_id) {
      return '.braid-board-followup-input';
    }
    return '.braid-continue-btn';
  }

  function inspectCard(rec, reason) {
    const source = rec.jobRef;
    openInspector({
      job: { ...source, _ambiguous: false, _board_stale: state.boardStale },
      trajectoryId: source.trajectory_id,
      recoveryReason: reason,
      initialTab: reason === 'approval' ? 'trace' : reason ? 'conversation' : undefined,
      detail: state.details.get(source.id) || null,
      adapter,
      resolveJob: (id) =>
        state.jobs.find((j) => j.id === id && j.trajectory_id === source.trajectory_id) || null,
      getLang: () => state.lang,
      getEnabledAgents: () => state.enabledAgents,
      getUiPrefs: () => state.uiPrefs,
      getParentTitle: (j) => findParentSessionTitleForJob(state.sessionTree, j, t()),
      onDeleted: () => void ctx.refresh({ force: true }),
      onChanged: () => void ctx.refresh({ force: true }),
    });
  }

  function paintQuickActions(rec, job, tr) {
    const statusKey = String(job.status || 'done').toLowerCase();
    const isRunning = isLiveRunning(job.status);
    const isAttention = statusKey === 'attention';
    const isError = statusKey === 'error' || statusKey === 'crashed';
    const isDone = statusKey === 'done';
    const isCanceled = statusKey === 'canceled' || statusKey === 'cancelled';
    const canCancel = !state.boardStale && typeof adapter?.cancelJob === 'function';
    const canRetry = Boolean(
      adapter &&
      (typeof adapter.restartJob === 'function' || typeof adapter.prefillInput === 'function')
    );
    const canContinue = Boolean(
      adapter &&
      (typeof adapter.continueJob === 'function' || typeof adapter.prefillInput === 'function')
    );
    const canHandoff = Boolean(
      adapter &&
      (typeof adapter.handoffJob === 'function' || typeof adapter.prefillInput === 'function')
    );
    const sig = JSON.stringify([
      state.lang,
      job.id,
      job.status,
      job.conversation_id || '',
      job.recovery,
      job.trajectory_id,
      job.execution_id,
      state.boardStale,
      state.details.get(job.id)?.recovery,
      state.expanded.has(job.id) ? 1 : 0,
      state.canceling.has(job.id) ? 1 : 0,
      canCancel,
      canRetry,
      canContinue,
      canHandoff,
      Array.isArray(job.recent_activities) ? job.recent_activities.length : 0,
      Number(job.total_tool_calls) || 0,
      job.elapsed_ms || 0,
      Array.isArray(job.touched_files) ? job.touched_files.length : 0,
      Number(job.workspace_delta_count) || 0,
    ]);
    if (rec.quickSig === sig) return;
    rec.quickSig = sig;
    rec.quickRow.textContent = '';
    const links = recoveryLinks(job, tr, (reason) => {
      if (
        job.execution_id !== rec.jobRef?.execution_id ||
        job.trajectory_id !== rec.jobRef?.trajectory_id
      )
        return showBraidToast(tr.recoveryStale, 'info');
      inspectCard(rec, reason);
    });
    if (links) rec.quickRow.appendChild(links);

    if (isRunning) {
      const steps =
        Number(job.total_tool_calls) ||
        (Array.isArray(job.recent_activities) ? job.recent_activities.length : 0);
      const files =
        (Array.isArray(job.touched_files) ? job.touched_files.length : 0) ||
        Number(job.workspace_delta_count) ||
        0;
      const elapsed =
        Number(job.elapsed_ms) || (job.started_at ? Date.now() - Date.parse(job.started_at) : 0);
      const progress = el(
        'span',
        'braid-task-live-progress braid-mono',
        tr.insExecSummary(tr.statusRunning, formatClockDuration(elapsed), steps, files)
      );
      progress.setAttribute('data-card-live-progress', 'true');
      rec.quickRow.appendChild(progress);
    }

    if (job._ambiguous) {
      rec.quickRow.appendChild(
        quickActionButton(tr.cardViewDetail, 'card-view-detail', '', () => inspectCard(rec))
      );
      rec.quickRow.hidden = false;
      return;
    }
    const actions = [];
    if (isRunning) {
      actions.push(
        quickActionButton(tr.cardViewDetail, 'card-view-detail', '', () =>
          toggleCardDetail(job.id, rec)
        )
      );
      if (canCancel) {
        actions.push(
          quickActionButton(
            state.canceling.has(job.id) ? tr.cancelingBtn : tr.cardStop,
            'card-cancel',
            'braid-btn-danger',
            () => void ctx.handleCancel(job.id)
          )
        );
      }
    } else if (isError || isAttention) {
      actions.push(
        quickActionButton(tr.cardViewError, 'card-view-error', '', () =>
          toggleCardDetail(job.id, rec)
        )
      );
      if (canRetry) {
        actions.push(
          quickActionButton(tr.cardRetry, 'card-retry', '', () => void ctx.handleCardRetry(job))
        );
      }
      if (canContinue) {
        actions.push(
          quickActionButton(tr.cardContinue, 'card-continue', '', () =>
            openCardDetail(job.id, rec, followupFocusSelector(job))
          )
        );
      }
      if (canHandoff) {
        actions.push(
          quickActionButton(`${tr.cardHandoff} ▾`, 'card-handoff', '', () => {
            state.handoffMenuJobId = state.handoffMenuJobId === job.id ? null : job.id;
            ctx.renderCardById(job.id);
          })
        );
      }
    } else if (isDone) {
      if (job.conversation_id && canContinue) {
        actions.push(
          quickActionButton(tr.cardFollowup, 'card-followup', 'is-primary', () =>
            openCardDetail(job.id, rec, followupFocusSelector(job))
          )
        );
      } else if (!state.expanded.has(job.id)) {
        actions.push(
          quickActionButton(tr.cardViewDetail, 'card-view-detail', '', () =>
            openCardDetail(job.id, rec)
          )
        );
      }
    } else if (isCanceled && canRetry) {
      actions.push(
        quickActionButton(tr.cardRetry, 'card-retry', '', () => void ctx.handleCardRetry(job))
      );
    }

    if (actions.length > 0) {
      const group = el('div', 'braid-task-quick-btns');
      for (const btn of actions) {
        const dataAction = btn.getAttribute('data-action');
        const action = {
          'card-cancel': 'cancel',
          'card-retry': 'restart',
          'card-handoff': 'handoff',
        }[dataAction];
        const isExpandFollowup = dataAction === 'card-followup' || dataAction === 'card-continue';
        const blocked = action
          ? recoveryBlock(job, state.details.get(job.id), action, state.boardStale)
          : isExpandFollowup
            ? state.boardStale
              ? 'stale_snapshot'
              : job.recovery?.blocked || null
            : null;
        if (blocked) {
          btn.disabled = true;
          btn.title = recoveryMessage(blocked, tr);
        }
        group.appendChild(btn);
      }
      rec.quickRow.appendChild(group);
    }
    rec.quickRow.hidden = rec.quickRow.children.length === 0;
  }

  function paintResultMeta(rec, job, tr) {
    const isRunning = isLiveRunning(job.status);
    const sig = JSON.stringify([
      state.lang,
      job.id,
      job.status,
      job.verification || null,
      job.verification_freshness || '',
      job.callback_receipts || null,
      job.report_reinject || null,
      job.latest_text || '',
    ]);
    if (rec.resultSig === sig) return;
    rec.resultSig = sig;
    rec.resultRow.textContent = '';
    if (isRunning) {
      rec.resultRow.hidden = true;
      return;
    }
    const chips = el('div', 'braid-task-result-chips');
    const verification = job.verification;
    if (verification) {
      const { state: verifyState } = verificationTone(verification, job.verification_freshness);
      const tone =
        verifyState === 'fail' ? 'is-error' : verifyState === 'pass' ? 'is-done' : 'is-attention';
      const chip = el(
        'span',
        `braid-status-chip ${tone}`,
        verificationBadgeText(verification, job.verification_freshness, tr)
      );
      chip.setAttribute('data-verify-state', verifyState);
      chips.appendChild(chip);
    }
    const callbacks = summarizeCallbackStatus(job.callback_receipts);
    if (callbacks) {
      const tone =
        callbacks.status === 'delivered'
          ? 'is-done'
          : callbacks.status === 'failed'
            ? 'is-error'
            : 'is-attention';
      const chip = el('span', `braid-status-chip ${tone}`, callbackStatusLabel(callbacks, tr));
      chip.setAttribute('data-callback-status', callbacks.status);
      chips.appendChild(chip);
    }
    if (job.report_reinject && job.report_reinject.status) {
      const tone =
        job.report_reinject.status === 'delivered'
          ? 'is-done'
          : job.report_reinject.status === 'dropped'
            ? 'is-error'
            : 'is-attention';
      const chip = el(
        'span',
        `braid-status-chip ${tone}`,
        reinjectStatusLabel(job.report_reinject, tr)
      );
      chip.setAttribute('data-reinject-status', job.report_reinject.status);
      chips.appendChild(chip);
    }
    if (chips.children.length > 0) rec.resultRow.appendChild(chips);
    const excerpt = cleanCardPreviewText(job.latest_text);
    if (excerpt) {
      const text = el('div', 'braid-task-result-excerpt', excerpt);
      text.title = excerpt;
      rec.resultRow.appendChild(text);
    }
    rec.resultRow.hidden = rec.resultRow.children.length === 0;
  }

  function paintHandoffRow(rec, job, tr) {
    const open = state.handoffMenuJobId === job.id && !isLiveRunning(job.status);
    rec.handoffRow.hidden = !open;
    if (!open) {
      if (rec.handoffRow.children.length > 0) rec.handoffRow.textContent = '';
      rec.handoffSig = '';
      return;
    }
    const alts = enabledAgentAlternatives(job.target, state.enabledAgents, state.uiPrefs);
    const sig = JSON.stringify([state.lang, job.id, job.target || '', alts]);
    if (rec.handoffSig === sig) return;
    rec.handoffSig = sig;
    rec.handoffRow.textContent = '';
    if (alts.length === 0) {
      rec.handoffRow.appendChild(el('span', 'braid-ins-muted', tr.cardHandoffEmpty));
      return;
    }
    for (const alt of alts) {
      const btn = el('button', 'braid-task-quick-btn', tr.cardHandoffTo(alt));
      btn.type = 'button';
      btn.setAttribute('data-handoff-agent', alt);
      btn.addEventListener('click', (ev) => {
        ev?.stopPropagation?.();
        void ctx.handleCardHandoff(job, alt);
      });
      rec.handoffRow.appendChild(btn);
    }
  }

  function createCardRecord(jobId) {
    const card = el('article', 'braid-task-card');
    const headRow = el('div', 'braid-task-head-row');
    const summary = el('button', 'braid-task-summary');
    summary.type = 'button';

    let chevEl = createDisclosureEl(false, 'sm');
    const iconBox = el('div', 'braid-task-icon');
    const main = el('div', 'braid-task-main');
    const top = el('div', 'braid-task-top');
    const topLeft = el('div', 'braid-task-top-left');
    const roleEl = el('span', 'braid-task-role braid-mono');
    topLeft.append(iconBox, roleEl);
    const statusPill = el('span', 'braid-task-status');

    const pillsWrap = el('div', 'braid-task-pills-row');
    const preview = el('div', 'braid-task-query-preview');

    const right = el('div', 'braid-task-right');
    const timeEl = el('span', 'braid-time-tag');
    let statusIcon = createPixelStatusIcon('done');
    statusIcon.hidden = true;
    right.append(statusPill, timeEl, chevEl);
    top.append(topLeft, right);
    main.append(top, preview, pillsWrap);
    summary.append(main);

    const rowInspectBtn = el('button', 'braid-row-inspect-btn');
    rowInspectBtn.type = 'button';
    rowInspectBtn.setAttribute('data-action', 'card-inspect');
    rowInspectBtn.appendChild(svgNode(EXPAND_GLYPH_SVG));

    const rowArchiveBtn = el('button', 'braid-row-archive-btn');
    rowArchiveBtn.type = 'button';
    rowArchiveBtn.setAttribute('data-action', 'card-archive');
    rowArchiveBtn.hidden = true;

    const rowDelBtn = el('button', 'braid-row-del-btn');
    rowDelBtn.type = 'button';
    rowDelBtn.setAttribute('data-action', 'card-delete');
    rowDelBtn.hidden = !(adapter && typeof adapter.deleteJobs === 'function');

    const quickRow = el('div', 'braid-task-quick-actions');
    quickRow.hidden = true;
    const resultRow = el('div', 'braid-task-result-meta');
    resultRow.hidden = true;
    const handoffRow = el('div', 'braid-task-handoff-row');
    handoffRow.hidden = true;

    const confirmBar = el('div', 'braid-del-confirm-bar');
    confirmBar.hidden = true;

    const rowHoverActions = el('div', 'braid-row-hover-actions');
    rowHoverActions.append(rowInspectBtn, rowArchiveBtn, rowDelBtn);
    headRow.append(summary, rowHoverActions);
    card.append(headRow, resultRow, quickRow, handoffRow, confirmBar);

    const rec = {
      card,
      summary,
      rowInspectBtn,
      rowArchiveBtn,
      rowDelBtn,
      quickRow,
      resultRow,
      handoffRow,
      confirmBar,
      getChev: () => chevEl,
      setChev: (next) => {
        chevEl.replaceWith(next);
        chevEl = next;
      },
      iconBox,
      roleEl,
      top,
      statusPill,
      pillsWrap,
      preview,
      timeEl,
      getStatusIcon: () => statusIcon,
      setStatusIcon: (next) => {
        statusIcon.replaceWith(next);
        statusIcon = next;
      },
      iconTarget: '',
      statusSig: '',
      statusPillSig: '',
      liveBadge: null,
      liveBadgeSig: '',
      pillsSig: '',
      quickSig: '',
      resultSig: '',
      handoffSig: '',
      rowDelSig: '',
      rowArchiveSig: '',
      confirmSig: '',
      jobRef: null,
      detail: null,
    };

    summary.addEventListener('click', () => {
      if (rec.jobRef?._ambiguous) return inspectCard(rec);
      const prevScroll = ctx.scrollEl ? ctx.scrollEl.scrollTop : 0;
      if (state.expanded.has(jobId)) {
        state.expanded.delete(jobId);
        state.detailQueued.delete(jobId);
        if (state.handoffMenuJobId === jobId) state.handoffMenuJobId = null;
      } else {
        state.expanded.add(jobId);
        void ctx.loadDetail(jobId, false);
      }
      ctx.renderCardById(jobId);
      if (ctx.scrollEl && ctx.scrollEl.scrollTop !== prevScroll) {
        ctx.scrollEl.scrollTop = prevScroll;
      }
    });

    rowInspectBtn.addEventListener('click', (ev) => {
      ev.stopPropagation();
      if (!rec.jobRef) return;
      inspectCard(rec);
    });

    rowDelBtn.addEventListener('click', (ev) => {
      ev.stopPropagation();
      if (rec.jobRef) ctx.requestDeleteJob(rec.jobRef);
    });

    rowArchiveBtn.addEventListener('click', (ev) => {
      ev.stopPropagation();
      if (rec.jobRef) void ctx.toggleArchiveJob(rec.jobRef);
    });

    return rec;
  }

  function updateCardRecord(rec, job) {
    const tr = t();
    rec.jobRef = job;
    const isRunning = job.status === 'running';
    const isExpanded = state.expanded.has(job.id);
    rec.card.dataset.running = String(isRunning);
    rec.card.dataset.status = String(job.status || 'done').toLowerCase();
    rec.card.dataset.dispatchedNew = String(state.lastDispatchedJobId === job.id);
    rec.summary.setAttribute('aria-expanded', isExpanded ? 'true' : 'false');

    if (rec.getChev().dataset.open !== String(isExpanded)) {
      rec.getChev().dataset.open = String(isExpanded);
    }

    const targetId = job.target || DEFAULT_TARGET_ID;
    if (rec.iconTarget !== targetId) {
      rec.iconBox.textContent = '';
      rec.iconBox.appendChild(
        svgNode(TARGET_PIXEL_SVGS[targetId] || TARGET_PIXEL_SVGS[DEFAULT_TARGET_ID])
      );
      rec.iconTarget = targetId;
    }

    const nextRole = `${targetId} · ${formatJobModelTag(job)}`;
    if (rec.roleEl.textContent !== nextRole) rec.roleEl.textContent = nextRole;

    const statusKey = String(job.status || 'done').toLowerCase();
    const nextStatusSig = `${statusKey}:${state.lang}`;
    if (rec.statusPillSig !== nextStatusSig) {
      rec.statusPillSig = nextStatusSig;
      const pillTone = statusTone(statusKey);
      const pillText =
        pillTone === 'is-running'
          ? tr.statusRunning
          : pillTone === 'is-attention'
            ? tr.insStepAttention || tr.statusFailed
            : pillTone === 'is-error'
              ? tr.statusFailed
              : pillTone === 'is-canceled'
                ? tr.statusCanceled
                : tr.statusDone;
      rec.statusPill.className = `braid-task-status ${pillTone}`;
      rec.statusPill.textContent = pillText;
    }

    // A running row shows the fine-grained live state (思考中 / 运行 bash / 重连中 #2) inline.
    const liveBadge = formatLiveStateBadge(job, state.details.get(job.id) || null, tr);
    const badgeSig = liveBadge ? `${liveBadge.dataset.liveState}:${liveBadge.textContent}` : '';
    if (rec.liveBadgeSig !== badgeSig) {
      rec.liveBadgeSig = badgeSig;
      if (rec.liveBadge) rec.liveBadge.remove();
      rec.liveBadge = liveBadge;
      if (liveBadge) rec.top.appendChild(liveBadge);
    }

    const tokenTotal =
      Number(job.usage_stats && job.usage_stats.total_tokens) ||
      Number(job.usage && job.usage.total_tokens) ||
      (Number(job.usage && job.usage.input_tokens) || 0) +
        (Number(job.usage && job.usage.output_tokens) || 0);
    const nextPillsSig = JSON.stringify([
      job.worktree_name || '',
      job.workspace_root || '',
      job.target || '',
      job.thread_size || 1,
      Boolean(job.readonly),
      tokenTotal,
      state.lang,
    ]);
    if (rec.pillsSig !== nextPillsSig) {
      rec.pillsSig = nextPillsSig;
      rec.pillsWrap.textContent = '';
      if ((job.thread_size || 1) > 1) {
        rec.pillsWrap.appendChild(
          el('span', 'braid-pill is-thread', tr.threadBadge(job.thread_size))
        );
      }
      if (job.worktree_name) {
        const wtPill = el('span', 'braid-pill is-worktree braid-mono', `wt:${job.worktree_name}`);
        wtPill.title = job.workspace_root || job.worktree_name;
        rec.pillsWrap.appendChild(wtPill);
      }
      if (job.readonly) {
        rec.pillsWrap.appendChild(el('span', 'braid-pill', tr.readOnly));
      }
      if (tokenTotal > 0) {
        rec.pillsWrap.appendChild(
          el(
            'span',
            'braid-pill braid-task-token-pill braid-mono',
            `${formatNumberCompact(tokenTotal)} tok`
          )
        );
      }
      rec.pillsWrap.hidden = rec.pillsWrap.children.length === 0;
    }

    const nextPreview = cleanCardPreviewText(job.prompt_preview) || job.id;
    if (rec.preview.textContent !== nextPreview) rec.preview.textContent = nextPreview;

    if (isRunning && job.started_at) {
      if (rec.timeEl.className !== 'braid-running-timer braid-mono') {
        rec.timeEl.className = 'braid-running-timer braid-mono';
      }
      rec.timeEl.dataset.runningStart = job.started_at;
      const nextClock = formatClockDuration(Date.now() - Date.parse(job.started_at));
      if (rec.timeEl.textContent !== nextClock) rec.timeEl.textContent = nextClock;
    } else {
      if (rec.timeEl.className !== 'braid-time-tag') {
        rec.timeEl.className = 'braid-time-tag';
      }
      delete rec.timeEl.dataset.runningStart;
      const tag = formatTimeTag(job.recovery?.latest_at || job.finished_at || job.started_at, tr);
      const dur = formatClockDuration(job.elapsed_ms);
      const nextTime = tag || dur;
      if (rec.timeEl.textContent !== nextTime) rec.timeEl.textContent = nextTime;
      rec.timeEl.title = tag ? `${tag} · ${dur}` : dur;
    }

    if (rec.statusSig !== job.status) {
      rec.setStatusIcon(createPixelStatusIcon(job.status));
      rec.statusSig = job.status;
    }

    rec.rowInspectBtn.disabled = state.boardStale;
    rec.rowInspectBtn.title = tr.inspectTip;
    rec.rowInspectBtn.setAttribute('aria-label', tr.inspectTip);
    const canArchive = Boolean(adapter && typeof adapter.archiveJobs === 'function') && !isRunning;
    rec.rowArchiveBtn.hidden = !canArchive;
    if (canArchive) {
      const isArchived = Boolean(job.archived_at);
      const isArchiving = state.archivingIds.has(job.id);
      rec.rowArchiveBtn.disabled = Boolean(isArchiving || state.boardStale || job._ambiguous);
      const nextArchiveSig = `${isArchived}:${isArchiving}:${state.lang}`;
      if (rec.rowArchiveSig !== nextArchiveSig) {
        rec.rowArchiveSig = nextArchiveSig;
        rec.rowArchiveBtn.dataset.archived = String(isArchived);
        rec.rowArchiveBtn.title = isArchived ? tr.unarchiveBtn : tr.archiveBtn;
        rec.rowArchiveBtn.setAttribute('aria-label', rec.rowArchiveBtn.title);
        rec.rowArchiveBtn.textContent = '';
        if (isArchiving) rec.rowArchiveBtn.textContent = '…';
        else rec.rowArchiveBtn.appendChild(svgNode(ARCHIVE_GLYPH_SVG));
      }
    } else {
      rec.rowArchiveSig = '';
    }
    if (adapter && typeof adapter.deleteJobs === 'function') {
      const isConfirm = state.deleteConfirmId === job.id;
      const isDeleting = state.deletingIds.has(job.id);
      rec.rowDelBtn.disabled = isDeleting || state.boardStale || job._ambiguous;
      const nextDelSig = `${isConfirm}:${isDeleting}:${state.lang}`;
      if (rec.rowDelSig !== nextDelSig) {
        rec.rowDelSig = nextDelSig;
        rec.rowDelBtn.dataset.confirm = String(isConfirm);
        rec.rowDelBtn.title = tr.deleteTip;
        rec.rowDelBtn.setAttribute('aria-label', tr.deleteTip);
        rec.rowDelBtn.textContent = '';
        if (isDeleting) rec.rowDelBtn.textContent = '…';
        else if (isConfirm) rec.rowDelBtn.textContent = tr.deleteConfirmInline;
        else rec.rowDelBtn.appendChild(svgNode(TRASH_GLYPH_SVG));
      }
    }

    paintQuickActions(rec, job, tr);
    paintResultMeta(rec, job, tr);
    paintHandoffRow(rec, job, tr);
    renderCascadeConfirmBar(rec, job);

    if (!isExpanded) {
      if (rec.detail) {
        rec.detail.wrap.remove();
        rec.detail = null;
      }
      return;
    }

    if (!rec.detail) {
      rec.detail = ctx.createDetailRecord(job.id);
      rec.card.appendChild(rec.detail.wrap);
    }
    ctx.updateDetailRecord(rec.detail, job);
  }

  return { renderCascadeConfirmBar, createCardRecord, updateCardRecord };
}
