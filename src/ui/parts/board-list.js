/* Board task list: scoped/search filtering, empty state and keyed card reconciliation. */
function createBoardList(ctx) {
  const { state, t, cardRecords, listEl, filterRow, filterInput } = ctx;

  function renderCardById(jobId) {
    const rec = cardRecords.get(jobId);
    const job = state.jobs.find((j) => j.id === jobId);
    if (rec && job) ctx.updateCardRecord(rec, job);
  }

  function emptyStateKey(tr) {
    return [tr.emptyWorkspaceTitle, state.notice, state.scope, state.jobs.length, state.lang].join(
      '|'
    );
  }

  function buildEmptyStateBox(tr) {
    const box = el('div', 'braid-empty-state');
    if (state.notice) {
      box.append(
        el('div', 'braid-empty-title', tr.waitingSessionTitle),
        el('div', 'braid-empty-sub', state.notice)
      );
    } else if (state.scope === 'session' && state.jobs.length > 0) {
      box.append(
        el('div', 'braid-empty-title', tr.emptySessionTitle),
        el('div', 'braid-empty-sub', tr.emptySessionSub)
      );
      const btn = el('button', 'braid-action-btn', tr.showWorkspaceBtn(state.jobs.length));
      btn.type = 'button';
      btn.addEventListener('click', () => ctx.applyScopeSelection('workspace', true));
      box.appendChild(btn);
    } else {
      box.append(
        el('div', 'braid-empty-title', tr.emptyWorkspaceTitle),
        el('div', 'braid-empty-sub', tr.emptyWorkspaceSub)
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

  function renderAll() {
    ctx.renderHeaderAndCaps();
    const tr = t();
    filterInput.placeholder = tr.boardSearchPlaceholder;
    filterRow.hidden = state.jobs.length < 4 && !state.searchQuery;
    const scopedJobs =
      state.scope === 'session' ? state.jobs.filter((j) => j.caller_match) : state.jobs;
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
