/* Workbench thread tree: keyed workspace/session groups, thread cards and in-place card painting. */
function createWorkbenchThreads(ctx) {
  const {
    st,
    t,
    selectJob,
    onRerender,
    onNewDelegation,
    onShowArchived,
    onShowTasks,
    onSwitchWorkspace,
    clearSearch,
    isWorkspacePinned,
    toggleWorkspacePinned,
    onActivateThread,
  } = ctx;

  const cardRefs = new Map();
  const groupSigs = new Map();
  const wsSigs = new Map();
  // Thread rows only carry the head id, so the live fields come from the merged job list.
  let jobsById = new Map();
  let noteEditor = null;

  function childOfClass(box, className) {
    for (const child of Array.from(box.children || [])) {
      if (
        String(child.className || '')
          .split(/\s+/u)
          .includes(className)
      )
        return child;
    }
    return null;
  }

  function closeSessionNoteEditor() {
    noteEditor = null;
    onRerender();
  }

  async function commitSessionNote(sess, rawValue) {
    if (!noteEditor || noteEditor.key !== sess.key) return;
    const adapter = ctx.adapter;
    if (!adapter || typeof adapter.setSessionNote !== 'function') {
      closeSessionNoteEditor();
      return;
    }
    const tr = t();
    const sessionKey = sess.raw_key || sess.key;
    const note = String(rawValue ?? '');
    try {
      const res = await adapter.setSessionNote({
        sessionKey,
        note,
        trajectoryId: sess.trajectory_id || undefined,
      });
      if (!res || res.ok === false) {
        showBraidToast((res && res.error) || tr.diffReviewErrToast, 'error');
        return;
      }
      noteEditor = null;
      showBraidToast(note.trim() ? tr.sessionNoteSavedToast : tr.sessionNoteClearedToast, 'ok');
      onRerender();
      if (typeof ctx.onRefresh === 'function') ctx.onRefresh();
    } catch (err) {
      showBraidToast((err && err.message) || tr.diffReviewErrToast, 'error');
    }
  }

  function buildSessionNoteEditor(tr, group) {
    const sess = group.sess;
    const rawKey = sess.raw_key || sess.key || '';
    const row = el('div', 'braid-tree-note-editor');
    row.setAttribute('data-session-note-editor', rawKey);
    const input = el('input', 'braid-tree-note-input');
    input.type = 'text';
    input.maxLength = 80;
    input.setAttribute('maxlength', '80');
    input.value = (noteEditor && noteEditor.value) || '';
    input.placeholder = tr.sessionNotePlaceholder;
    input.setAttribute('aria-label', tr.sessionNoteEditTip);
    let composing = false;
    input.addEventListener('compositionstart', () => {
      composing = true;
    });
    input.addEventListener('compositionend', () => {
      composing = false;
    });
    bindImeInput(input, (ev) => {
      if (!noteEditor) return;
      noteEditor.value = String((ev && ev.target && ev.target.value) ?? input.value ?? '');
    });
    input.addEventListener('keydown', (ev) => {
      if (!ev) return;
      if (ev.isComposing || ev.keyCode === 229 || composing) return;
      if (ev.key === 'Enter') {
        ev.preventDefault?.();
        ev.stopPropagation?.();
        void commitSessionNote(sess, input.value);
      } else if (ev.key === 'Escape') {
        ev.preventDefault?.();
        ev.stopPropagation?.();
        closeSessionNoteEditor();
      }
    });
    row.appendChild(input);
    const actions = el('div', 'braid-tree-note-actions');
    const saveBtn = el('button', 'braid-mini-btn is-primary', tr.sessionNoteSave);
    saveBtn.type = 'button';
    saveBtn.setAttribute('data-action', 'save-session-note');
    saveBtn.addEventListener('click', (ev) => {
      ev?.stopPropagation?.();
      void commitSessionNote(sess, input.value);
    });
    actions.appendChild(saveBtn);
    if (sess.note) {
      const clearBtn = el('button', 'braid-mini-btn', tr.sessionNoteClear);
      clearBtn.type = 'button';
      clearBtn.setAttribute('data-action', 'clear-session-note');
      clearBtn.addEventListener('click', (ev) => {
        ev?.stopPropagation?.();
        void commitSessionNote(sess, '');
      });
      actions.appendChild(clearBtn);
    }
    row.appendChild(actions);
    row.addEventListener('click', (ev) => ev?.stopPropagation?.());
    return row;
  }

  function headJobOf(thread) {
    return jobsById.get(thread.head_job_id) || null;
  }

  function buildWorkspaceHeader(tr, ws, isOpen, pinned) {
    const hdr = el('div', 'braid-tree-ws-hdr');
    hdr.setAttribute('role', 'button');
    hdr.setAttribute('tabindex', '0');
    hdr.appendChild(el('span', 'braid-tree-chev', isOpen ? '▾' : '▸'));
    const name = el('span', 'braid-tree-ws-title', ws.projectName);
    name.title = ws.workspace || ws.projectName;
    hdr.appendChild(name);
    if (ws.workspace) {
      const pathHint = el(
        'span',
        'braid-tree-ws-path braid-mono',
        formatWorkspaceLabel(ws.workspace)
      );
      pathHint.title = ws.workspace;
      hdr.appendChild(pathHint);
    }
    const pin = el('button', 'braid-tree-pin', pinned ? '★' : '☆');
    pin.type = 'button';
    pin.setAttribute('data-action', 'toggle-workspace-pin');
    pin.setAttribute('aria-pressed', String(Boolean(pinned)));
    pin.setAttribute(
      'aria-label',
      pinned ? tr.wbUnpinWorkspace(ws.projectName) : tr.wbPinWorkspace(ws.projectName)
    );
    pin.title = pin.getAttribute('aria-label');
    pin.addEventListener('click', (ev) => {
      ev?.stopPropagation?.();
      toggleWorkspacePinned?.(ws);
    });
    hdr.appendChild(pin);
    if (ws.isActive) hdr.appendChild(el('span', 'braid-tree-ws-active', tr.setSessionsActiveBadge));
    hdr.appendChild(el('span', 'braid-tree-ws-count', String(ws.totalThreads)));
    hdr.addEventListener('click', () => {
      if (st.collapsedWorkspaces.has(ws.key)) st.collapsedWorkspaces.delete(ws.key);
      else st.collapsedWorkspaces.add(ws.key);
      onRerender();
    });
    hdr.addEventListener('keydown', (ev) => {
      if (ev?.target !== hdr || (ev.key !== 'Enter' && ev.key !== ' ')) return;
      ev.preventDefault?.();
      if (st.collapsedWorkspaces.has(ws.key)) st.collapsedWorkspaces.delete(ws.key);
      else st.collapsedWorkspaces.add(ws.key);
      onRerender();
    });
    return hdr;
  }

  function paintWorkspaceGroup(box, ws, tr) {
    const isOpen = !st.collapsedWorkspaces.has(ws.key) || Boolean(st.searchQuery);
    const pinned = Boolean(isWorkspacePinned?.(ws));
    const sig = [
      st.lang,
      ws.projectName,
      ws.workspace || '',
      ws.isActive ? 1 : 0,
      ws.totalThreads,
      isOpen ? 1 : 0,
      pinned ? 1 : 0,
    ].join('|');
    if (wsSigs.get(ws.key) !== sig) {
      wsSigs.set(ws.key, sig);
      const next = buildWorkspaceHeader(tr, ws, isOpen, pinned);
      const prev = box.children[0];
      if (prev) prev.replaceWith(next);
      else box.appendChild(next);
    }
    box.className = `braid-tree-ws${ws.isActive ? ' is-active' : ''}`;
    let kids = box.children[1];
    if (!isOpen) {
      if (kids && kids.parentNode) kids.parentNode.removeChild(kids);
      return;
    }
    if (!kids) {
      kids = el('div', 'braid-tree-ws-children');
      box.appendChild(kids);
    }
    patchKeyedChildren(kids, ws.sessions, {
      getKey: (group) => group.sess.key,
      create: (group) => buildSessionGroup(tr, group),
      update: (node, group) => paintSessionGroup(node, group, tr),
    });
  }

  function buildWorkspaceGroup(tr, ws) {
    const box = el('div', 'braid-tree-ws');
    box.setAttribute('data-workspace-group', ws.key);
    wsSigs.set(ws.key, '');
    paintWorkspaceGroup(box, ws, tr);
    return box;
  }

  function buildSessionHeader(tr, group, isOpen) {
    const sess = group.sess;
    const sHdr = el('div', 'braid-tree-sess-hdr');
    sHdr.setAttribute('role', 'button');
    sHdr.setAttribute('tabindex', '0');
    sHdr.setAttribute('aria-expanded', String(isOpen));
    sHdr.appendChild(el('span', 'braid-tree-chev', isOpen ? '▾' : '▸'));
    const tSpan = el('span', 'braid-tree-sess-title', group.title);
    if (sess.note) {
      tSpan.title = sess.original_title ? `${sess.note} · ${sess.original_title}` : sess.note;
      tSpan.setAttribute('data-note-source', 'note');
    } else {
      tSpan.title = group.title;
    }
    sHdr.appendChild(tSpan);
    const wsPath = sess.workspace || group.workspace || '';
    if (wsPath) {
      const pathTag = el('span', 'braid-tree-sess-path braid-mono', formatWorkspaceLabel(wsPath));
      pathTag.title = wsPath;
      sHdr.appendChild(pathTag);
      sHdr.setAttribute('data-session-workspace', wsPath);
    }
    if (sess.host && sess.host !== 'cli') {
      sHdr.appendChild(
        el('span', 'braid-tree-host-tag braid-mono', String(sess.host).toUpperCase())
      );
    }
    const rawKey = sess.raw_key || sess.key || '';
    const editBtn = el('button', 'braid-tree-sess-edit', '✎');
    editBtn.type = 'button';
    editBtn.setAttribute('data-action', 'edit-session-note');
    editBtn.setAttribute('data-session-key', String(rawKey));
    editBtn.setAttribute('aria-label', tr.sessionNoteEditTip);
    editBtn.title = tr.sessionNoteEditTip;
    if (noteEditor && noteEditor.key === sess.key) editBtn.classList.add('is-active');
    editBtn.addEventListener('click', (ev) => {
      ev?.stopPropagation?.();
      ev?.preventDefault?.();
      if (noteEditor && noteEditor.key === sess.key) {
        closeSessionNoteEditor();
        return;
      }
      noteEditor = {
        key: sess.key,
        rawKey,
        trajectoryId: sess.trajectory_id || null,
        value: sess.note || '',
      };
      onRerender();
    });
    sHdr.appendChild(editBtn);
    sHdr.appendChild(el('span', 'braid-tree-sess-count', String(group.threads.length)));
    sHdr.addEventListener('click', () => {
      if (st.collapsedSessions.has(sess.key)) st.collapsedSessions.delete(sess.key);
      else st.collapsedSessions.add(sess.key);
      onRerender();
    });
    sHdr.addEventListener('keydown', (ev) => {
      if (!ev || ev.target !== sHdr) return;
      if (ev.key !== 'Enter' && ev.key !== ' ') return;
      ev.preventDefault?.();
      ev.stopPropagation?.();
      if (st.collapsedSessions.has(sess.key)) st.collapsedSessions.delete(sess.key);
      else st.collapsedSessions.add(sess.key);
      onRerender();
    });
    return sHdr;
  }

  function paintSessionGroup(box, group, tr) {
    const sess = group.sess;
    const isOpen = !st.collapsedSessions.has(sess.key) || Boolean(st.searchQuery);
    const editing = Boolean(noteEditor && noteEditor.key === sess.key);
    const sig = [
      st.lang,
      group.title,
      sess.workspace || '',
      sess.is_current ? 1 : 0,
      sess.host || '',
      group.threads.length,
      isOpen ? 1 : 0,
      sess.note || '',
      sess.original_title || '',
      sess.raw_key || '',
      sess.trajectory_id || '',
      editing ? 1 : 0,
    ].join('|');
    if (groupSigs.get(sess.key) !== sig) {
      groupSigs.set(sess.key, sig);
      const next = buildSessionHeader(tr, group, isOpen);
      const prev = box.children[0];
      if (prev) prev.replaceWith(next);
      else box.appendChild(next);
    }
    box.className = `braid-tree-sess${sess.is_current ? ' is-current' : ''}`;
    box.setAttribute('data-session-note', sess.note || '');
    box.setAttribute('data-raw-session-key', sess.raw_key || sess.key || '');
    box.setAttribute('data-session-trajectory', sess.trajectory_id || '');
    let editor = childOfClass(box, 'braid-tree-note-editor');
    if (editing && !editor) {
      editor = buildSessionNoteEditor(tr, group);
      const children = childOfClass(box, 'braid-tree-children');
      box.insertBefore(editor, children || null);
      const input = editor.querySelector?.('.braid-tree-note-input');
      if (input) focusSafe(input);
    } else if (!editing && editor) {
      box.removeChild(editor);
    }
    let kids = childOfClass(box, 'braid-tree-children');
    if (!isOpen) {
      if (kids && kids.parentNode) kids.parentNode.removeChild(kids);
      return;
    }
    if (!kids) {
      kids = el('div', 'braid-tree-children');
      box.appendChild(kids);
    }
    patchKeyedChildren(kids, group.threads, {
      getKey: (thread) => thread.head_job_id,
      create: (thread) => buildThreadCard(tr, thread),
      update: (_node, thread) => paintThreadCard(thread),
    });
  }

  function buildSessionGroup(tr, group) {
    const box = el('div', 'braid-tree-sess');
    box.setAttribute('data-parent-session', group.sess.key);
    groupSigs.set(group.sess.key, '');
    paintSessionGroup(box, group, tr);
    return box;
  }

  function buildCardTop(tr, thread) {
    const top = el('div', 'braid-wb-card-top');
    if (st.selectMode) {
      const chk = el('input', 'braid-wb-card-chk');
      chk.type = 'checkbox';
      chk.checked = st.selectedThreadIds.has(thread.head_job_id);
      chk.setAttribute('data-batch-select-job', thread.head_job_id);
      chk.addEventListener('click', (ev) => ev && ev.stopPropagation && ev.stopPropagation());
      chk.addEventListener('change', () => {
        if (chk.checked) st.selectedThreadIds.add(thread.head_job_id);
        else st.selectedThreadIds.delete(thread.head_job_id);
        onRerender();
      });
      top.appendChild(chk);
    }
    const dotCls = thread.waiting_approval ? 'is-waiting' : statusTone(thread.status, 'is-error');
    const statusText = threadStatusText(thread, tr);
    const dot = el('span', `braid-wb-dot ${dotCls}`);
    dot.setAttribute('role', 'img');
    dot.setAttribute('aria-label', statusText);
    dot.title = statusText;
    top.appendChild(dot);
    const titleEl = el('span', 'braid-wb-card-title', thread.prompt_preview || thread.head_job_id);
    titleEl.title = `${thread.prompt_preview || thread.head_job_id} · ${thread.head_job_id}`;
    top.appendChild(titleEl);
    const chip = el('span', `braid-wb-card-status braid-status-chip ${dotCls}`);
    chip.textContent = statusText;
    top.appendChild(chip);
    const badge = formatLiveStateBadge(headJobOf(thread), null, tr);
    if (badge) top.appendChild(badge);
    return top;
  }

  function threadStatusText(thread, tr) {
    if (thread.waiting_approval) return tr.liveStateWaitingApproval || tr.statusFailed;
    const status = String(thread.status || '');
    if (status === 'running' || status === 'queued') return tr.statusRunning;
    if (status === 'done') return tr.statusDone;
    if (status === 'attention') return tr.insStepAttention || tr.statusFailed;
    if (status === 'canceled' || status === 'cancelled') return tr.statusCanceled;
    if (status === 'error' || status === 'crashed') return tr.statusFailed;
    return formatStatusWord(status, tr);
  }

  function buildCardMeta(tr, thread) {
    const meta = el('div', 'braid-wb-card-meta');
    const mLeft = el('span', 'braid-wb-card-meta-left');
    mLeft.appendChild(
      el('span', '', `${thread.target} · ${shortModelLabel(thread.model, thread.effort)}`)
    );
    const wsPath = thread.workspace_root || thread._workspace_root || thread.workspace || '';
    if (wsPath) {
      const wsHint = el('span', 'braid-wb-card-ws braid-mono', formatWorkspaceLabel(wsPath));
      wsHint.title = wsPath;
      mLeft.appendChild(wsHint);
    } else if (thread.ws_label) {
      // A cross-workspace card whose root was stripped still needs a project badge.
      const wsHint = el('span', 'braid-wb-card-ws braid-mono', thread.ws_label);
      wsHint.title = thread.ws_label;
      mLeft.appendChild(wsHint);
    }
    if (thread.waiting_approval_count) {
      const count = el(
        'span',
        'braid-pill-tag',
        tr.flowApprovalPendingTag + ' · ' + thread.waiting_approval_count
      );
      count.setAttribute('data-waiting-approvals', String(thread.waiting_approval_count));
      mLeft.appendChild(count);
    }
    if (thread.turn_count > 1) {
      mLeft.appendChild(el('span', 'braid-pill-tag', tr.threadBadge(thread.turn_count)));
    }
    if (thread.worktree_name) {
      mLeft.appendChild(el('span', 'braid-pill-tag', `wt:${thread.worktree_name}`));
    }
    if (thread.worktree_status === 'missing') {
      const wtPill = el('span', 'braid-pill-tag', tr.wtMissingBadge);
      wtPill.setAttribute('data-worktree-status', 'missing');
      mLeft.appendChild(wtPill);
    } else if (thread.needs_cleanup) {
      const cleanPill = el('span', 'braid-pill-tag', tr.wtNeedsCleanup);
      cleanPill.setAttribute('data-needs-cleanup', 'true');
      mLeft.appendChild(cleanPill);
    }
    meta.appendChild(mLeft);
    const timeNode = el('span', '', formatTimeTag(thread.latest_at, tr));
    if (thread.latest_at) timeNode.title = String(thread.latest_at);
    meta.appendChild(timeNode);
    return meta;
  }

  function threadCardSig(thread) {
    const job = headJobOf(thread);
    const tool = (job && job.active_tool) || null;
    const turnIds = Array.isArray(thread.turn_ids) ? thread.turn_ids : [];
    const turnStates = turnIds.map((id) => {
      const turn = jobsById.get(id);
      return JSON.stringify([
        id,
        turn?.status,
        turn?.execution_id,
        turn?.recovery,
        turn?._board_stale,
      ]);
    });
    return [
      st.lang,
      st.selectMode ? 1 : 0,
      st.selectedThreadIds.has(thread.head_job_id) ? 1 : 0,
      st.selectedId === thread.head_job_id ? 1 : 0,
      turnIds.includes(st.selectedId) ? st.selectedId : '',
      st.expandedTurns.has(thread.head_job_id) ? 1 : 0,
      thread.status || '',
      thread.waiting_approval ? 1 : 0,
      thread.waiting_approval_count || 0,
      thread.prompt_preview || '',
      thread.target || '',
      thread.model || '',
      thread.effort || '',
      thread.turn_count || 0,
      thread.latest_at || '',
      thread.worktree_name || '',
      thread.worktree_status || '',
      thread.needs_cleanup ? 1 : 0,
      thread.workspace_root || thread._workspace_root || '',
      thread.ws_label || '',
      (job && job.live_state) || '',
      (tool && tool.name) || '',
      turnStates.join(','),
    ].join('|');
  }

  function buildCardTurns(tr, thread) {
    const turnIds = Array.isArray(thread.turn_ids) ? thread.turn_ids : [];
    const total = Math.max(Number(thread.turn_count) || 0, turnIds.length);
    if (total <= 1) return null;
    const open = st.expandedTurns.has(thread.head_job_id);
    const wrap = el('div', 'braid-wb-turns-wrap');
    const toggle = el('button', 'braid-wb-turns-toggle');
    toggle.type = 'button';
    toggle.setAttribute('data-action', 'toggle-turns');
    toggle.setAttribute('aria-expanded', String(open));
    toggle.title = tr.wbTurnsTip;
    toggle.append(
      el('span', 'braid-wb-turns-label', tr.threadBadge(total)),
      el('span', 'braid-wb-turns-chev', open ? '▴' : '▾')
    );
    toggle.addEventListener('click', (ev) => {
      ev?.stopPropagation?.();
      if (st.expandedTurns.has(thread.head_job_id)) st.expandedTurns.delete(thread.head_job_id);
      else st.expandedTurns.add(thread.head_job_id);
      onRerender();
    });
    wrap.appendChild(toggle);
    if (open && turnIds.length > 0) {
      const list = el('div', 'braid-wb-turns');
      turnIds.forEach((turnId, idx) => {
        const turn = jobsById.get(turnId) || {};
        const isActive = st.selectedId === turnId;
        const row = el('button', `braid-wb-turn${isActive ? ' is-selected' : ''}`);
        row.type = 'button';
        row.setAttribute('data-wb-turn', turnId);
        row.setAttribute('aria-selected', String(isActive));
        row.appendChild(el('span', `braid-wb-dot ${statusTone(turn.status, 'is-done')}`));
        row.appendChild(el('span', 'braid-wb-turn-label', tr.insTurnChip(idx + 1, turnIds.length)));
        if (turn.status) {
          row.appendChild(el('span', 'braid-wb-turn-status', formatStatusWord(turn.status, tr)));
        }
        row.title = turn.prompt_preview || turnId;
        row.addEventListener('click', (ev) => {
          ev?.stopPropagation?.();
          selectJob(turnId, true, null, turn);
        });
        list.appendChild(row);
        if (turnId !== thread.head_job_id) {
          const links = recoveryLinks(turn, tr, (reason) => selectJob(turnId, true, reason, turn));
          if (links) list.appendChild(links);
        }
      });
      wrap.appendChild(list);
    }
    return wrap;
  }

  function paintThreadCard(thread) {
    const refs = cardRefs.get(thread.head_job_id);
    if (!refs) return;
    const sig = threadCardSig(thread);
    if (refs.sig === sig) return;
    refs.sig = sig;
    const tr = t();
    const card = refs.card;
    const isSelected =
      st.selectedId === thread.head_job_id ||
      (Array.isArray(thread.turn_ids) && thread.turn_ids.includes(st.selectedId));
    card.className = `braid-wb-card${isSelected ? ' is-selected' : ''}`;
    card.setAttribute('aria-selected', String(isSelected));
    card.setAttribute('data-worktree-status', thread.worktree_status || '');
    card.setAttribute('data-needs-cleanup', thread.needs_cleanup ? 'true' : 'false');
    card.setAttribute('data-task-summary', thread.prompt_preview || '');
    for (const child of Array.prototype.slice.call(card.children || [])) card.removeChild(child);
    card.appendChild(buildCardTop(tr, thread));
    card.appendChild(buildCardMeta(tr, thread));
    const job = headJobOf(thread);
    const links = recoveryLinks(job, tr, (reason) =>
      selectJob(thread.head_job_id, true, reason, job)
    );
    if (links) {
      card.appendChild(links);
      card.appendChild(
        el('div', 'braid-ins-muted braid-recovery-state', recoveryStateText(job, tr))
      );
      const blocked = job._board_stale ? 'stale_snapshot' : job.recovery.blocked;
      if (blocked) card.appendChild(el('div', 'braid-ins-muted', recoveryMessage(blocked, tr)));
    }
    const turns = buildCardTurns(tr, thread);
    if (turns) card.appendChild(turns);
  }

  function buildThreadCard(tr, thread) {
    const card = el('div', 'braid-wb-card');
    card.setAttribute('role', 'button');
    card.setAttribute('tabindex', '0');
    card.setAttribute('data-job-id', thread.head_job_id);
    card.addEventListener('click', () => {
      if (st.selectMode) {
        if (st.selectedThreadIds.has(thread.head_job_id)) {
          st.selectedThreadIds.delete(thread.head_job_id);
        } else {
          st.selectedThreadIds.add(thread.head_job_id);
        }
        onRerender();
        return;
      }
      selectJob(thread.head_job_id);
    });
    card.addEventListener('keydown', (ev) => {
      if (!ev) return;
      if (ev.key !== 'Enter' && ev.key !== ' ') return;
      if (ev.target && ev.target !== card) return;
      ev.preventDefault?.();
      if (st.selectMode) return;
      selectJob(thread.head_job_id);
      if (typeof onActivateThread === 'function') onActivateThread();
    });
    cardRefs.set(thread.head_job_id, { card, sig: '' });
    paintThreadCard(thread);
    return card;
  }

  function pruneSidebarRefs(sessions, workspaces) {
    const liveGroups = new Set(sessions.map((group) => group.sess.key));
    for (const key of Array.from(groupSigs.keys())) {
      if (!liveGroups.has(key)) groupSigs.delete(key);
    }
    const liveWorkspaces = new Set(workspaces.map((ws) => ws.key));
    for (const key of Array.from(wsSigs.keys())) {
      if (!liveWorkspaces.has(key)) wsSigs.delete(key);
    }
    const liveCards = new Set();
    for (const group of sessions) {
      for (const th of group.threads) liveCards.add(th.head_job_id);
    }
    for (const key of Array.from(cardRefs.keys())) {
      if (!liveCards.has(key)) cardRefs.delete(key);
    }
  }

  function paintTree(host, tr, sessions, workspaces, emptyText) {
    jobsById = new Map(st.jobs.map((job) => [boardJobKey(job), job]));
    let items = [];
    if (sessions.length > 0) {
      items =
        workspaces.length > 1
          ? workspaces.map((ws) => ({ id: `ws:${ws.key}`, ws }))
          : sessions.map((group) => ({ id: `sess:${group.sess.key}`, group }));
    } else if (!st.boardError && st.navigationScope) {
      items.push({ id: `__braid_empty__:${st.nav}:${st.lang}:${emptyText}`, text: emptyText });
    }
    patchKeyedChildren(host, items, {
      getKey: (item) => item.id,
      create: (item) => {
        if (item.ws) return buildWorkspaceGroup(tr, item.ws);
        return item.group ? buildSessionGroup(tr, item.group) : buildEmptyRow(tr, item.text);
      },
      update: (node, item) => {
        if (item.ws) {
          paintWorkspaceGroup(node, item.ws, tr);
          return;
        }
        if (!item.group) return;
        paintSessionGroup(node, item.group, tr);
      },
    });
    pruneSidebarRefs(sessions, workspaces);
  }

  function buildEmptyRow(tr, text) {
    const box = el('div', 'braid-wb-empty');
    box.appendChild(el('div', 'braid-wb-empty-text braid-ins-muted', text));
    const actions = el('div', 'braid-wb-empty-actions');
    const newBtn = el('button', 'braid-btn-primary braid-wb-empty-primary', tr.wbNewDelegation);
    newBtn.type = 'button';
    newBtn.setAttribute('data-action', 'new-delegation');
    newBtn.title = tr.wbNewDelegationTip;
    newBtn.addEventListener('click', () => onNewDelegation?.(newBtn));
    actions.appendChild(newBtn);
    if (st.nav === 'ledger') {
      const tasksBtn = el('button', 'braid-btn-secondary', tr.wbShowAllTasks);
      tasksBtn.type = 'button';
      tasksBtn.setAttribute('data-action', 'show-tasks');
      tasksBtn.addEventListener('click', () => onShowTasks?.());
      actions.appendChild(tasksBtn);
    } else {
      const archiveBtn = el('button', 'braid-btn-secondary', tr.wbShowArchived);
      archiveBtn.type = 'button';
      archiveBtn.setAttribute('data-action', 'show-archived');
      archiveBtn.addEventListener('click', () => onShowArchived?.());
      actions.appendChild(archiveBtn);
    }
    if (String(st.searchQuery || '').trim() && typeof clearSearch === 'function') {
      const clearBtn = el('button', 'braid-btn-secondary', tr.wbClearSearchEmpty);
      clearBtn.type = 'button';
      clearBtn.setAttribute('data-action', 'clear-wb-search');
      clearBtn.addEventListener('click', () => clearSearch());
      actions.appendChild(clearBtn);
    }
    if (typeof onSwitchWorkspace === 'function') {
      const wsBtn = el('button', 'braid-btn-secondary', tr.wbSwitchWorkspace);
      wsBtn.type = 'button';
      wsBtn.setAttribute('data-action', 'switch-workspace');
      wsBtn.addEventListener('click', () => onSwitchWorkspace());
      actions.appendChild(wsBtn);
    }
    box.appendChild(actions);
    return box;
  }

  function reset() {
    cardRefs.clear();
    groupSigs.clear();
    wsSigs.clear();
    noteEditor = null;
  }

  function scrollCardIntoView(jobId) {
    const ref = cardRefs.get(jobId);
    const card = ref && ref.card;
    if (card && typeof card.scrollIntoView === 'function') {
      card.scrollIntoView({ block: 'nearest' });
    }
  }

  return {
    paintTree,
    scrollCardIntoView,
    reset,
    destroy() {
      reset();
      jobsById = new Map();
    },
  };
}
