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
    const flowChildren = job.flow_child_count || 0;
    const busy = state.deletingIds.has(job.id);
    const sig = JSON.stringify([isRunning, threadSize, flowChildren, busy, state.lang]);
    if (rec.confirmSig === sig) return;
    rec.confirmSig = sig;
    rec.confirmBar.textContent = '';

    let msgText = tr.deleteRunningMsg;
    if (!isRunning && flowChildren > 0) msgText = tr.deleteFlowMsg(flowChildren);
    else if (!isRunning && threadSize > 1) msgText = tr.deleteThreadMsg(threadSize);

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
      stopDel.disabled = busy;
      stopDel.addEventListener('click', (ev) => {
        ev.stopPropagation();
        void ctx.executeDelete(job.id, { cancelRunning: true });
      });
      btns.appendChild(stopDel);
    } else {
      const onlyBtn = el('button', 'braid-del-btn-secondary', tr.deleteOnlyThis);
      onlyBtn.type = 'button';
      onlyBtn.disabled = busy;
      onlyBtn.addEventListener('click', (ev) => {
        ev.stopPropagation();
        void ctx.executeDelete(job.id, {});
      });
      btns.appendChild(onlyBtn);

      if (flowChildren > 0) {
        const allFlowBtn = el('button', 'braid-del-btn-danger', tr.deleteFlowAll(flowChildren));
        allFlowBtn.type = 'button';
        allFlowBtn.disabled = busy;
        allFlowBtn.addEventListener('click', (ev) => {
          ev.stopPropagation();
          void ctx.executeDelete(job.id, { includeFlowChildren: true });
        });
        btns.appendChild(allFlowBtn);
      } else if (threadSize > 1) {
        const allThreadBtn = el('button', 'braid-del-btn-danger', tr.deleteWholeThread(threadSize));
        allThreadBtn.type = 'button';
        allThreadBtn.disabled = busy;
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

  function createCardRecord(jobId) {
    const card = el('article', 'braid-task-card');
    const headRow = el('div', 'braid-task-head-row');
    const summary = el('button', 'braid-task-summary');
    summary.type = 'button';

    let chevEl = createDisclosureEl(false, 'sm');
    const iconBox = el('div', 'braid-task-icon');
    const main = el('div', 'braid-task-main');
    const top = el('div', 'braid-task-top');
    const roleEl = el('span', 'braid-task-role braid-mono');
    const statusPill = el('span', 'braid-task-status');
    top.append(roleEl, statusPill);

    const pillsWrap = el('div', 'braid-task-pills-row');
    const preview = el('div', 'braid-task-query-preview');
    main.append(top, preview, pillsWrap);

    const right = el('div', 'braid-task-right');
    const timeEl = el('span', 'braid-time-tag');
    let statusIcon = createPixelStatusIcon('done');
    right.append(timeEl, statusIcon);

    summary.append(chevEl, iconBox, main, right);

    const rowInspectBtn = el('button', 'braid-row-inspect-btn');
    rowInspectBtn.type = 'button';
    rowInspectBtn.appendChild(svgNode(EXPAND_GLYPH_SVG));

    const rowArchiveBtn = el('button', 'braid-row-archive-btn');
    rowArchiveBtn.type = 'button';
    rowArchiveBtn.hidden = true;

    const rowDelBtn = el('button', 'braid-row-del-btn');
    rowDelBtn.type = 'button';
    rowDelBtn.hidden = !(adapter && typeof adapter.deleteJobs === 'function');

    const confirmBar = el('div', 'braid-del-confirm-bar');
    confirmBar.hidden = true;

    headRow.append(summary, rowInspectBtn, rowArchiveBtn, rowDelBtn);
    card.append(headRow, confirmBar);

    const rec = {
      card,
      summary,
      rowInspectBtn,
      rowArchiveBtn,
      rowDelBtn,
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
      rowDelSig: '',
      rowArchiveSig: '',
      confirmSig: '',
      jobRef: null,
      detail: null,
    };

    summary.addEventListener('click', () => {
      if (state.expanded.has(jobId)) {
        state.expanded.delete(jobId);
        state.detailQueued.delete(jobId);
      } else {
        state.expanded.add(jobId);
        void ctx.loadDetail(jobId, false);
      }
      ctx.renderCardById(jobId);
    });

    rowInspectBtn.addEventListener('click', (ev) => {
      ev.stopPropagation();
      if (!rec.jobRef) return;
      openInspector({
        job: rec.jobRef,
        detail: state.details.get(rec.jobRef.id) || null,
        adapter,
        resolveJob: (id) => state.jobs.find((j) => j.id === id) || null,
        getLang: () => state.lang,
        getEnabledAgents: () => state.enabledAgents,
        getParentTitle: (j) => findParentSessionTitleForJob(state.sessionTree, j, t()),
        onDeleted: () => void ctx.refresh({ force: true }),
        onChanged: () => void ctx.refresh({ force: true }),
      });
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
    rec.summary.setAttribute('aria-expanded', isExpanded ? 'true' : 'false');

    if (rec.getChev().dataset.open !== String(isExpanded)) {
      rec.getChev().dataset.open = String(isExpanded);
    }

    const targetId = job.target || 'agy';
    if (rec.iconTarget !== targetId) {
      rec.iconBox.textContent = '';
      rec.iconBox.appendChild(svgNode(TARGET_PIXEL_SVGS[targetId] || TARGET_PIXEL_SVGS.agy));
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

    const nextPillsSig = JSON.stringify([
      job.worktree_name || '',
      job.workspace_root || '',
      job.target || '',
      job.flow_stage || '',
      job.flow_id || '',
      job.flow_role || '',
      job.thread_size || 1,
      job.flow_child_count || 0,
      Boolean(job.readonly),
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
      if ((job.flow_child_count || 0) > 0) {
        rec.pillsWrap.appendChild(
          el('span', 'braid-pill is-flow', tr.flowBadge(job.flow_child_count))
        );
      }
      if (job.worktree_name) {
        const wtPill = el('span', 'braid-pill is-worktree braid-mono', `wt:${job.worktree_name}`);
        wtPill.title = job.workspace_root || job.worktree_name;
        rec.pillsWrap.appendChild(wtPill);
      }
      if (job.target !== 'flow' && job.flow_stage) {
        const stagePill = el('span', 'braid-pill is-flow braid-mono', job.flow_stage);
        stagePill.title = `${job.flow_id || 'flow'}${job.flow_role ? ` · ${job.flow_role}` : ''}`;
        rec.pillsWrap.appendChild(stagePill);
      }
      if (job.readonly) {
        rec.pillsWrap.appendChild(el('span', 'braid-pill', tr.readOnly));
      }
      rec.pillsWrap.hidden = rec.pillsWrap.children.length === 0;
    }

    const nextPreview = job.prompt_preview || job.id;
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
      const tag = formatTimeTag(job.finished_at || job.started_at, tr);
      const dur = formatClockDuration(job.elapsed_ms);
      const nextTime = tag || dur;
      if (rec.timeEl.textContent !== nextTime) rec.timeEl.textContent = nextTime;
      rec.timeEl.title = tag ? `${tag} · ${dur}` : dur;
    }

    if (rec.statusSig !== job.status) {
      rec.setStatusIcon(createPixelStatusIcon(job.status));
      rec.statusSig = job.status;
    }

    rec.rowInspectBtn.title = tr.inspectTip;
    const canArchive = Boolean(adapter && typeof adapter.archiveJobs === 'function') && !isRunning;
    rec.rowArchiveBtn.hidden = !canArchive;
    if (canArchive) {
      const isArchived = Boolean(job.archived_at);
      const isArchiving = state.archivingIds.has(job.id);
      const nextArchiveSig = `${isArchived}:${isArchiving}:${state.lang}`;
      if (rec.rowArchiveSig !== nextArchiveSig) {
        rec.rowArchiveSig = nextArchiveSig;
        rec.rowArchiveBtn.disabled = isArchiving;
        rec.rowArchiveBtn.dataset.archived = String(isArchived);
        rec.rowArchiveBtn.title = isArchived ? tr.unarchiveBtn : tr.archiveBtn;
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
      const nextDelSig = `${isConfirm}:${isDeleting}:${state.lang}`;
      if (rec.rowDelSig !== nextDelSig) {
        rec.rowDelSig = nextDelSig;
        rec.rowDelBtn.disabled = isDeleting;
        rec.rowDelBtn.dataset.confirm = String(isConfirm);
        rec.rowDelBtn.title = tr.deleteTip;
        rec.rowDelBtn.textContent = '';
        if (isDeleting) rec.rowDelBtn.textContent = '…';
        else if (isConfirm) rec.rowDelBtn.textContent = tr.deleteConfirmInline;
        else rec.rowDelBtn.appendChild(svgNode(TRASH_GLYPH_SVG));
      }
    }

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
