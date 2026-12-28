/* Board task list: scoped/search filtering, empty state and keyed card reconciliation. */
function createBoardList(ctx) {
  const { state, t, cardRecords, listEl, filterRow, filterInput, telemetryStrip, scrollEl } = ctx;
  const searchIndex = createSearchIndexCache(600);

  function renderCardById(jobId) {
    if (state.destroyed) return;
    const rec = cardRecords.get(jobId);
    const job = state.jobs.find((j) => j.id === jobId);
    if (rec && job) ctx.updateCardRecord(rec, job);
  }

  function emptyStateKey(tr, searchEmpty, q) {
    return [
      tr.sessionEmptyTitle,
      state.notice,
      state.jobs.length,
      state.lang,
      searchEmpty ? 'search' : 'session',
      searchEmpty ? q : '',
    ].join('|');
  }

  function clearBoardSearch() {
    state.searchQuery = '';
    if (filterInput) filterInput.value = '';
    renderAll();
    focusSafe(filterInput);
  }

  function buildEmptyStateBox(tr, searchEmpty, q) {
    const box = el('div', 'braid-empty-state');
    if (searchEmpty) {
      box.setAttribute('data-empty-kind', 'search');
      box.append(
        el('div', 'braid-empty-title', tr.boardSearchEmptyTitle),
        el('div', 'braid-empty-sub', tr.boardSearchEmptySub(q))
      );
      const actions = el('div', 'braid-empty-actions');
      const clearBtn = el('button', 'braid-btn-secondary', tr.wbClearSearch);
      clearBtn.type = 'button';
      clearBtn.setAttribute('data-action', 'clear-board-search');
      clearBtn.addEventListener('click', clearBoardSearch);
      actions.appendChild(clearBtn);
      box.appendChild(actions);
      return box;
    }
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
    const actions = el('div', 'braid-empty-actions');
    const dispatchBtn = el('button', 'braid-btn-primary', tr.dispatchTaskBtn);
    dispatchBtn.type = 'button';
    dispatchBtn.setAttribute('data-action', 'open-dispatch');
    dispatchBtn.addEventListener('click', () => ctx.openDispatchModal(dispatchBtn));
    actions.appendChild(dispatchBtn);
    box.appendChild(actions);
    return box;
  }

  // Same signature → the mounted empty state stays untouched, so it never flickers between polls.
  function renderEmptyState(visibleJobs, scopedJobs) {
    if (visibleJobs.length > 0) return false;
    const tr = t();
    const q = normalizeSearchQuery(state.searchQuery);
    const scoped = Array.isArray(scopedJobs)
      ? scopedJobs
      : state.jobs.filter((j) => Boolean(j.caller_match) && !j.archived_at);
    const searchEmpty = Boolean(scoped.length > 0 && q);
    cardRecords.clear();
    patchKeyedChildren(listEl, [{ id: emptyStateKey(tr, searchEmpty, q), tr, searchEmpty, q }], {
      getKey: (item) => item.id,
      create: (item) => buildEmptyStateBox(item.tr, item.searchEmpty, item.q),
      update: () => {},
    });
    return true;
  }

  // The telemetry strip's "待处理 N" jumps to the first card that needs a human, then flashes it.
  let lastVisible = [];
  let flashTimer = null;

  function revealNeedsYou() {
    const job = lastVisible.find(isNeedsYouJob);
    const card = job ? cardRecords.get(boardJobKey(job))?.card : null;
    if (!card) return;
    if (typeof card.scrollIntoView === 'function') card.scrollIntoView({ block: 'nearest' });
    card.classList.add('is-needs-you-flash');
    if (flashTimer) clearTimeout(flashTimer);
    flashTimer = setTimeout(() => card.classList.remove('is-needs-you-flash'), 1400);
  }

  function renderAll() {
    if (state.destroyed) return;
    const prevScrollTop = scrollEl ? scrollEl.scrollTop : 0;
    ctx.renderHeaderAndCaps();
    const tr = t();
    // This sidebar is the current conversation's mailbox: other sessions and archived turns live
    // in the left Workbench.
    const scopedJobs = state.jobs.filter((j) => Boolean(j.caller_match) && !j.archived_at);
    syncTelemetryStrip(telemetryStrip, scopedJobs, tr, { onClickNeedsYou: revealNeedsYou });
    filterInput.placeholder = tr.boardSearchPlaceholder;
    filterRow.hidden = scopedJobs.length < 4 && !state.searchQuery;
    const q = normalizeSearchQuery(state.searchQuery);
    const searched = q
      ? scopedJobs.filter((j) => searchIndex.lookup(boardJobKey(j), jobSearchParts(j)).includes(q))
      : scopedJobs;
    const visibleJobs = collapseThreadedJobs(
      searched,
      state.uiPrefs.groupThreads !== false,
      state.expandedThreadRoots
    );
    if (renderEmptyState(visibleJobs, scopedJobs)) {
      if (scrollEl && scrollEl.scrollTop !== prevScrollTop) scrollEl.scrollTop = prevScrollTop;
      return;
    }
    lastVisible = visibleJobs;

    const emptyNode = listEl.querySelector('.braid-empty-state');
    if (emptyNode) emptyNode.remove();

    const visibleIds = new Set(visibleJobs.map(boardJobKey));
    for (const [id, rec] of cardRecords.entries()) {
      if (!visibleIds.has(id)) {
        rec.card.remove();
        cardRecords.delete(id);
      }
    }

    let cursor = listEl.firstElementChild;
    for (const job of visibleJobs) {
      let rec = cardRecords.get(boardJobKey(job));
      if (!rec) {
        rec = ctx.createCardRecord(job.id);
        cardRecords.set(boardJobKey(job), rec);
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
    if (scrollEl && scrollEl.scrollTop !== prevScrollTop) scrollEl.scrollTop = prevScrollTop;
  }

  function destroyBoardList() {
    if (flashTimer) {
      clearTimeout(flashTimer);
      flashTimer = null;
    }
    searchIndex.clear();
    lastVisible = [];
  }

  return { renderCardById, renderEmptyState, renderAll, destroyBoardList };
}
