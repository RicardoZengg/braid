/* Board task list: scoped/search filtering, empty state and keyed card reconciliation. */
function createBoardList(ctx) {
  const { state, t, cardRecords, listEl, filterRow, filterInput, telemetryStrip } = ctx;

  function renderCardById(jobId) {
    const rec = cardRecords.get(jobId);
    const job = state.jobs.find((j) => j.id === jobId);
    if (rec && job) ctx.updateCardRecord(rec, job);
  }

  function emptyStateKey(tr) {
    return [tr.sessionEmptyTitle, state.notice, state.jobs.length, state.lang].join('|');
  }

  function buildEmptyStateBox(tr) {
    const box = el('div', 'braid-empty-state');
    if (state.notice) {
      box.append(
        el('div', 'braid-empty-title', tr.waitingSessionTitle),
        el('div', 'braid-empty-sub', state.notice)
      );
    } else {
      box.append(
        el('div', 'braid-empty-title', tr.sessionEmptyTitle),
        el('div', 'braid-empty-sub', tr.sessionEmptySub)
      );
    }
    return box;
  }

  // Same signature → the mounted empty state stays untouched, so it never flickers between polls.
  function renderEmptyState(visibleJobs) {
    if (visibleJobs.length > 0) return false;
    const tr = t();
    cardRecords.clear();
    patchKeyedChildren(listEl, [{ id: emptyStateKey(tr), tr }], {
      getKey: (item) => item.id,
      create: (item) => buildEmptyStateBox(item.tr),
      update: () => {},
    });
    return true;
  }

  // The telemetry strip's "待处理 N" jumps to the first card that needs a human, then flashes it.
  let lastVisible = [];
  let flashTimer = null;

  function revealNeedsYou() {
    const job = lastVisible.find(isNeedsYouJob);
    const card = job ? cardRecords.get(job.id)?.card : null;
    if (!card) return;
    if (typeof card.scrollIntoView === 'function') card.scrollIntoView({ block: 'nearest' });
    card.classList.add('is-needs-you-flash');
    if (flashTimer) clearTimeout(flashTimer);
    flashTimer = setTimeout(() => card.classList.remove('is-needs-you-flash'), 1400);
  }

  function renderAll() {
    ctx.renderHeaderAndCaps();
    const tr = t();
    // This sidebar is the current conversation's mailbox: other sessions and archived turns live
    // in the left Workbench.
    const scopedJobs = state.jobs.filter((j) => Boolean(j.caller_match) && !j.archived_at);
    syncTelemetryStrip(telemetryStrip, scopedJobs, tr, { onClickNeedsYou: revealNeedsYou });
    filterInput.placeholder = tr.boardSearchPlaceholder;
    filterRow.hidden = scopedJobs.length < 4 && !state.searchQuery;
    const q = state.searchQuery.trim().toLowerCase();
    const searched = q
      ? scopedJobs.filter((j) =>
          `${j.id} ${j.target} ${j.model || ''} ${j.prompt_preview || ''}`.toLowerCase().includes(q)
        )
      : scopedJobs;
    const visibleJobs = collapseThreadedJobs(
      searched,
      state.uiPrefs.groupThreads !== false,
      state.expandedThreadRoots
    );
    if (renderEmptyState(visibleJobs)) return;
    lastVisible = visibleJobs;

    const emptyNode = listEl.querySelector('.braid-empty-state');
    if (emptyNode) emptyNode.remove();

    const visibleIds = new Set(visibleJobs.map((j) => j.id));
    for (const [id, rec] of cardRecords.entries()) {
      if (!visibleIds.has(id)) {
        rec.card.remove();
        cardRecords.delete(id);
      }
    }

    let cursor = listEl.firstElementChild;
    for (const job of visibleJobs) {
      let rec = cardRecords.get(job.id);
      if (!rec) {
        rec = ctx.createCardRecord(job.id);
        cardRecords.set(job.id, rec);
      }
      ctx.updateCardRecord(rec, job);
      if (rec.card !== cursor) {
        const qTop = rec.detail ? rec.detail.queryCard.viewport.scrollTop || 0 : 0;
        const rTop = rec.detail ? rec.detail.replyCard.viewport.scrollTop || 0 : 0;
        listEl.insertBefore(rec.card, cursor);
        if (rec.detail) {
          if (qTop > 0) rec.detail.queryCard.viewport.scrollTop = qTop;
          if (rTop > 0) rec.detail.replyCard.viewport.scrollTop = rTop;
        }
      } else {
        cursor = cursor.nextElementSibling;
      }
    }
  }

  return { renderCardById, renderEmptyState, renderAll };
}
