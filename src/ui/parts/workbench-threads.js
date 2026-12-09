/* Workbench thread tree: keyed workspace/session groups, thread cards and in-place card painting. */
function createWorkbenchThreads(ctx) {
  const { st, t, selectJob, onRerender } = ctx;

  const cardRefs = new Map();
  const groupSigs = new Map();
  const wsSigs = new Map();
  // Thread rows only carry the head id, so the live fields come from the merged job list.
  let jobsById = new Map();

  function headJobOf(thread) {
    return jobsById.get(thread.head_job_id) || null;
  }

  function buildWorkspaceHeader(tr, ws, isOpen) {
    const hdr = el('button', 'braid-tree-ws-hdr');
    hdr.type = 'button';
    hdr.appendChild(el('span', 'braid-tree-chev', isOpen ? '▾' : '▸'));
    const name = el('span', 'braid-tree-ws-title', ws.projectName);
    name.title = ws.workspace || ws.projectName;
    hdr.appendChild(name);
    if (ws.isActive) hdr.appendChild(el('span', 'braid-tree-ws-active', tr.setSessionsActiveBadge));
    hdr.appendChild(el('span', 'braid-tree-ws-count', String(ws.totalThreads)));
    hdr.addEventListener('click', () => {
      if (st.collapsedWorkspaces.has(ws.key)) st.collapsedWorkspaces.delete(ws.key);
      else st.collapsedWorkspaces.add(ws.key);
      onRerender();
    });
    return hdr;
  }

  function paintWorkspaceGroup(box, ws, tr) {
    const isOpen = !st.collapsedWorkspaces.has(ws.key) || Boolean(st.query);
    const sig = [
      st.lang,
      ws.projectName,
      ws.isActive ? 1 : 0,
      ws.totalThreads,
      isOpen ? 1 : 0,
    ].join('|');
    if (wsSigs.get(ws.key) !== sig) {
      wsSigs.set(ws.key, sig);
      const next = buildWorkspaceHeader(tr, ws, isOpen);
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
    const sHdr = el('button', 'braid-tree-sess-hdr');
    sHdr.type = 'button';
    sHdr.appendChild(el('span', 'braid-tree-chev', isOpen ? '▾' : '▸'));
    const tSpan = el('span', 'braid-tree-sess-title', group.title);
    tSpan.title = group.title;
    sHdr.appendChild(tSpan);
    if (sess.host && sess.host !== 'cli') {
      sHdr.appendChild(
        el('span', 'braid-tree-host-tag braid-mono', String(sess.host).toUpperCase())
      );
    }
    sHdr.appendChild(el('span', 'braid-tree-sess-count', String(group.threads.length)));
    sHdr.addEventListener('click', () => {
      if (st.collapsedSessions.has(sess.key)) st.collapsedSessions.delete(sess.key);
      else st.collapsedSessions.add(sess.key);
      onRerender();
    });
    return sHdr;
  }

  function paintSessionGroup(box, group, tr) {
    const sess = group.sess;
    const isOpen = !st.collapsedSessions.has(sess.key) || Boolean(st.query);
    const sig = [
      st.lang,
      group.title,
      sess.is_current ? 1 : 0,
      sess.host || '',
      group.threads.length,
      isOpen ? 1 : 0,
    ].join('|');
    if (groupSigs.get(sess.key) !== sig) {
      groupSigs.set(sess.key, sig);
      const next = buildSessionHeader(tr, group, isOpen);
      const prev = box.children[0];
      if (prev) prev.replaceWith(next);
      else box.appendChild(next);
    }
    box.className = `braid-tree-sess${sess.is_current ? ' is-current' : ''}`;
    let kids = box.children[1];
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
    top.appendChild(el('span', `braid-wb-dot ${dotCls}`));
    top.appendChild(el('span', 'braid-wb-card-title', thread.prompt_preview || thread.head_job_id));
    const badge = formatLiveStateBadge(headJobOf(thread), null, tr);
    if (badge) top.appendChild(badge);
    return top;
  }

  function buildCardMeta(tr, thread) {
    const meta = el('div', 'braid-wb-card-meta');
    const mLeft = el('span', 'braid-wb-card-meta-left');
    mLeft.appendChild(
      el('span', '', `${thread.target} · ${shortModelLabel(thread.model, thread.effort)}`)
    );
    if (thread.turn_count > 1) {
      mLeft.appendChild(el('span', 'braid-pill-tag', tr.threadBadge(thread.turn_count)));
    }
    if (thread.worktree_name) {
      mLeft.appendChild(el('span', 'braid-pill-tag', `wt:${thread.worktree_name}`));
    }
    if (thread.worktree_status === 'missing') {
      mLeft.appendChild(el('span', 'braid-pill-tag', tr.wtMissingBadge));
    } else if (thread.needs_cleanup) {
      mLeft.appendChild(el('span', 'braid-pill-tag', tr.wtNeedsCleanup));
    }
    meta.appendChild(mLeft);
    meta.appendChild(el('span', '', formatTimeTag(thread.latest_at, tr)));
    return meta;
  }

  function threadCardSig(thread) {
    const job = headJobOf(thread);
    const tool = (job && job.active_tool) || null;
    return [
      st.lang,
      st.selectMode ? 1 : 0,
      st.selectedThreadIds.has(thread.head_job_id) ? 1 : 0,
      st.selectedId === thread.head_job_id ? 1 : 0,
      Array.isArray(thread.turn_ids) && thread.turn_ids.includes(st.selectedId) ? 1 : 0,
      thread.status || '',
      thread.waiting_approval ? 1 : 0,
      thread.prompt_preview || '',
      thread.target || '',
      thread.model || '',
      thread.effort || '',
      thread.turn_count || 0,
      thread.latest_at || '',
      thread.worktree_name || '',
      thread.worktree_status || '',
      thread.needs_cleanup ? 1 : 0,
      (job && job.live_state) || '',
      (tool && tool.name) || '',
    ].join('|');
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
    for (const child of Array.prototype.slice.call(card.children || [])) card.removeChild(child);
    card.appendChild(buildCardTop(tr, thread));
    card.appendChild(buildCardMeta(tr, thread));
  }

  function buildThreadCard(tr, thread) {
    const card = el('button', 'braid-wb-card');
    card.type = 'button';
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
    jobsById = new Map(st.jobs.map((job) => [job.id, job]));
    let items = [{ id: '__braid_empty__', text: emptyText }];
    if (sessions.length > 0) {
      items =
        workspaces.length > 1
          ? workspaces.map((ws) => ({ id: `ws:${ws.key}`, ws }))
          : sessions.map((group) => ({ id: `sess:${group.sess.key}`, group }));
    }
    patchKeyedChildren(host, items, {
      getKey: (item) => item.id,
      create: (item) => {
        if (item.ws) return buildWorkspaceGroup(tr, item.ws);
        return item.group ? buildSessionGroup(tr, item.group) : buildEmptyRow(item.text);
      },
      update: (node, item) => {
        if (item.ws) {
          paintWorkspaceGroup(node, item.ws, tr);
          return;
        }
        if (!item.group) {
          node.className = 'braid-ins-muted';
          if (node.textContent !== item.text) node.textContent = item.text;
          return;
        }
        paintSessionGroup(node, item.group, tr);
      },
    });
    pruneSidebarRefs(sessions, workspaces);
  }

  function buildEmptyRow(text) {
    return el('div', 'braid-ins-muted', text);
  }

  function reset() {
    cardRefs.clear();
    groupSigs.clear();
    wsSigs.clear();
  }

  return { paintTree, reset };
}
