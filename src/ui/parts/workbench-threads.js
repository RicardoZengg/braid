/* Workbench thread tree: keyed session groups, thread cards and in-place card painting. */
function createWorkbenchThreads(ctx) {
  const { st, t, selectJob, onRerender } = ctx;

  const cardRefs = new Map();
  const groupSigs = new Map();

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

  function pruneSidebarRefs(groups) {
    const liveGroups = new Set(groups.map((group) => group.sess.key));
    for (const key of Array.from(groupSigs.keys())) {
      if (!liveGroups.has(key)) groupSigs.delete(key);
    }
    const liveCards = new Set();
    for (const group of groups) {
      for (const th of group.threads) liveCards.add(th.head_job_id);
    }
    for (const key of Array.from(cardRefs.keys())) {
      if (!liveCards.has(key)) cardRefs.delete(key);
    }
  }

  function paintTree(host, tr, groups, emptyText) {
    const items =
      groups.length === 0
        ? [{ id: '__braid_empty__', text: emptyText }]
        : groups.map((group) => ({ id: group.sess.key, group }));
    patchKeyedChildren(host, items, {
      getKey: (item) => item.id,
      create: (item) => (item.group ? buildSessionGroup(tr, item.group) : buildEmptyRow(item.text)),
      update: (node, item) => {
        if (!item.group) {
          node.className = 'braid-ins-muted';
          if (node.textContent !== item.text) node.textContent = item.text;
          return;
        }
        paintSessionGroup(node, item.group, tr);
      },
    });
    pruneSidebarRefs(groups);
  }

  function buildEmptyRow(text) {
    return el('div', 'braid-ins-muted', text);
  }

  function reset() {
    cardRefs.clear();
    groupSigs.clear();
  }

  return { paintTree, reset };
}
