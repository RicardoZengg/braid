/* 命令面板只索引当前快照；偏好是排序提示，绝不用于定位或授权。 */
function createWorkbenchNavigation(ctx) {
  const { st, t, root } = ctx;
  const limit = 24;
  let storageKey;
  let pinned = [];
  let recent = [];
  let overlay, panel, input, results, refresh, trigger;
  let items = [];
  let matches = [];
  let active = 0;
  let composing = false;
  let ambiguousId;

  function fingerprint(value) {
    let hash = 2166136261;
    for (const char of JSON.stringify(value)) {
      hash = Math.imul(hash ^ char.codePointAt(0), 16777619);
    }
    return (hash >>> 0).toString(36);
  }

  function syncScope() {
    const key = `braid.wb.navigation.v1.${ctx.host}.${fingerprint(st.navigationScope || st.workspace)}`;
    if (key === storageKey) return;
    storageKey = key;
    pinned = [];
    recent = [];
    try {
      const saved = JSON.parse(localStorage.getItem(key));
      const valid = (id) => typeof id === 'string' && /^[a-z0-9]{1,7}$/u.test(id);
      if (Array.isArray(saved?.pinned)) pinned = saved.pinned.slice(0, limit).filter(valid);
      if (Array.isArray(saved?.recent))
        recent = saved.recent
          .slice(0, limit)
          .filter((row) => Array.isArray(row) && row.length === 2 && row.every(valid));
    } catch {}
  }

  function save() {
    try {
      localStorage.setItem(storageKey, JSON.stringify({ pinned, recent }));
    } catch {}
  }

  function isWorkspacePinned(ws) {
    syncScope();
    return pinned.includes(fingerprint(ws.key));
  }

  function toggleWorkspacePinned(ws) {
    if (!st.workspaceBoards.some((board) => board.key === ws.key)) return;
    const id = fingerprint(ws.key);
    pinned = isWorkspacePinned(ws)
      ? pinned.filter((key) => key !== id)
      : [id, ...pinned].slice(0, limit);
    save();
    ctx.onRerender();
  }

  function workspaceRank(ws) {
    const id = fingerprint(ws.key);
    const index = recent.findIndex(([key]) => key === id);
    return (pinned.includes(id) ? limit + 1 : 0) + (index < 0 ? 0 : limit - index);
  }

  function compareWorkspaces(a, b) {
    syncScope();
    return workspaceRank(b) - workspaceRank(a);
  }

  function taskId(job, sess) {
    return fingerprint([sess.ws_key, sess.raw_key, draftKeyForJob(job)]);
  }

  function rememberJob(job, entry) {
    if (!job || job._board_stale || !entry) return;
    syncScope();
    const id = taskId(job, entry.sess);
    recent = [
      [fingerprint(entry.sess.ws_key), id],
      ...recent.filter(([, key]) => key !== id),
    ].slice(0, limit);
    save();
  }

  function buildItems() {
    syncScope();
    const tr = t();
    const projects = new Map();
    const sessions = [];
    const tasks = [];
    const actions = [];
    const jobs = new Map(st.jobs.map((job) => [boardJobKey(job), job]));
    const ranks = new Map(recent.map(([, key], i) => [key, limit - i]));
    for (const sess of st.sessionTree.sessions) {
      const title = formatParentSessionTitle(sess, tr);
      const scope = [
        sess.ws_label,
        sess.trajectory_id || formatWorkspaceLabel(sess.workspace),
      ].join(' · ');
      const parent = [sess.host, sess.session_id].filter(Boolean).join(':');
      const session = { group: 'Session', label: title, detail: `${scope} · ${parent}`, rank: -1 };
      for (const thread of sess.threads) {
        const ids = thread.turn_ids?.length ? thread.turn_ids : [thread.head_job_id];
        ids.forEach((id, index) => {
          const job = jobs.get(id);
          if (!job || job._board_stale || (ambiguousId && job.id !== ambiguousId)) return;
          const req = {
            jobId: job.id,
            workspaceKey: sess.ws_key,
            trajectoryId: job._trajectory_id,
            executionId: job.execution_id,
            executionSeq: job.execution_seq,
            parentKey: sess.raw_key,
          };
          const rank = ranks.get(taskId(job, sess)) || 0;
          const run = () => ctx.onFocusJob(req);
          const turn = tr.insTurnChip(index + 1, ids.length);
          const execution = tr.workerRun(job.execution_seq ?? job.workflow?.execution_seq ?? 1);
          tasks.push({
            group: 'Task',
            label: job.prompt_preview || job.id,
            detail: `${scope} · ${turn} · ${execution} · ${title} · ${job.id}`,
            search: [
              parent,
              job.conversation_id,
              job.execution_id,
              job.target,
              job.model,
              sess.workspace,
            ],
            req,
            rank,
            run,
          });
          // 默认打开首个线程的头；成功访问过某一轮时，回到该轮。
          if (rank > session.rank && (rank || id === thread.head_job_id))
            Object.assign(session, { req, rank, run });
        });
      }
      if (!session.run || ambiguousId) continue;
      sessions.push(session);
      if (!projects.has(sess.ws_key) || projects.get(sess.ws_key).rank < session.rank)
        projects.set(sess.ws_key, session);
    }
    const byRank = (a, b) => b.rank - a.rank;
    if (ambiguousId) return tasks;
    const workspaces = [];
    for (const ws of [...st.workspaceBoards].sort(compareWorkspaces)) {
      const best = projects.get(ws.key);
      if (!best) continue;
      const detail = [ws.trajectoryId, ws.workspace && formatWorkspaceLabel(ws.workspace)]
        .filter(Boolean)
        .join(' · ');
      const pin = isWorkspacePinned(ws);
      workspaces.push({
        group: 'Project',
        label: pin ? `★ ${ws.label}` : ws.label,
        detail,
        search: [ws.workspace],
        req: best.req,
        run: best.run,
      });
      actions.push({
        group: 'Action',
        label: pin ? tr.wbUnpinWorkspace(ws.label) : tr.wbPinWorkspace(ws.label),
        detail,
        run: () => toggleWorkspacePinned(ws),
      });
    }
    for (const [id, label] of [
      ['tasks', tr.wbNavActive],
      ['needs_you', tr.wbNavNeedsYou],
      ['completed', tr.wbNavCompleted],
      ['ledger', tr.wbNavLedger],
      ['routing', tr.wbNavRouting],
      ['settings', tr.wbNavSettings],
    ])
      actions.push({
        group: 'Action',
        label,
        detail: tr.wbCommandNavigate,
        search: [id],
        run: () => ctx.onSwitchNav(id),
      });
    return [...workspaces, ...sessions.sort(byRank), ...tasks.sort(byRank), ...actions];
  }

  function highlight(index) {
    for (const i of new Set([active, index])) {
      const node = results.querySelector(`[data-command-result="${i}"]`);
      if (!node) continue;
      node.className = `braid-command-result${i === index ? ' is-active' : ''}`;
      node.setAttribute('aria-selected', String(i === index));
      if (i === index) {
        input.setAttribute('aria-activedescendant', node.id);
        node.scrollIntoView?.({ block: 'nearest' });
      }
    }
    active = index;
  }

  function execute(item) {
    if (!overlay || !matches.includes(item)) return;
    close();
    item.run();
  }

  function renderResults(keepSelection = false) {
    const previous = matches[active];
    const query = normalizeSearchQuery(input.value);
    matches = items.filter((item) => !query || item.haystack.includes(query)).slice(0, 120);
    // 后台换轮或撤权后，不能让 Enter 执行原位置的新任务。
    if (!keepSelection) active = 0;
    else if (previous) active = matches.findIndex((item) => item.key === previous.key);
    results.textContent = '';
    input.setAttribute('aria-activedescendant', '');
    let group;
    matches.forEach((item, i) => {
      if (item.group !== group) {
        group = item.group;
        results.appendChild(el('div', 'braid-command-group-title', t()[`wbCommandGroup${group}`]));
      }
      const button = el('button', 'braid-command-result');
      button.type = 'button';
      button.tabIndex = -1;
      button.id = `braid-command-option-${i}`;
      button.title = `${item.label} · ${item.detail}`;
      button.setAttribute('role', 'option');
      button.setAttribute('data-command-result', String(i));
      button.setAttribute('aria-selected', 'false');
      button.append(
        el('span', 'braid-command-result-main', item.label),
        el('span', 'braid-command-result-detail', item.detail)
      );
      button.addEventListener('click', () => {
        if (results?.contains(button)) execute(item);
      });
      results.appendChild(button);
    });
    if (!matches.length)
      results.appendChild(
        el(
          'div',
          'braid-command-empty',
          ctx.loadFailed() ? t().wbCommandRetry : t().wbCommandNoResults
        )
      );
    else if (active >= 0) highlight(active);
  }

  function update(keep = true) {
    if (!overlay) return;
    items = buildItems();
    for (const item of items) {
      item.key = JSON.stringify([item.group, item.req || [item.label, item.detail]]);
      item.haystack = normalizeSearchText([item.label, item.detail, ...(item.search || [])]);
    }
    refresh.textContent = ctx.hasDeferredHistory() ? t().wbCommandHistory : t().wbCommandRefresh;
    renderResults(keep);
  }

  function close(restore = true) {
    if (!overlay) return;
    overlay.remove();
    overlay = panel = input = results = refresh = null;
    items = matches = [];
    composing = false;
    if (restore) restoreFocusSafely(trigger, ctx.restoreFocus);
    trigger = null;
  }

  function onKeyDown(ev) {
    if (ev.isComposing || composing || ev.keyCode === 229) return;
    if (ev.key === 'Tab') return trapBraidTab(ev, panel);
    if (ev.key === 'Escape') {
      ev.preventDefault?.();
      ev.stopPropagation?.();
      close();
    }
  }

  function open(source, jobId) {
    if (overlay || st.destroyed || !ctx.canOpen()) return false;
    trigger = source || document.activeElement;
    ambiguousId = jobId;
    const tr = t();
    overlay = el('div', 'braid-command-overlay');
    panel = el('section', 'braid-command-panel');
    panel.setAttribute('role', 'dialog');
    panel.setAttribute('aria-modal', 'true');
    panel.setAttribute('aria-label', tr.wbCommandPalette);
    const title = el(
      'div',
      'braid-command-title',
      jobId ? tr.wbCommandChoose : tr.wbCommandPalette
    );
    input = el('input', 'braid-command-input');
    input.type = 'search';
    input.placeholder = tr.wbCommandPlaceholder;
    input.setAttribute('role', 'combobox');
    input.setAttribute('aria-expanded', 'true');
    input.setAttribute('aria-controls', 'braid-command-results');
    input.setAttribute('aria-label', tr.wbCommandPlaceholder);
    input.addEventListener('compositionstart', () => {
      composing = true;
    });
    input.addEventListener('compositionend', () => {
      composing = false;
    });
    bindImeInput(input, () => renderResults());
    input.addEventListener('keydown', (ev) => {
      if (ev.isComposing || composing || ev.keyCode === 229) return;
      if (ev.key === 'ArrowDown' || ev.key === 'ArrowUp') {
        ev.preventDefault?.();
        if (matches.length)
          highlight(
            Math.max(0, Math.min(matches.length - 1, active + (ev.key === 'ArrowDown' ? 1 : -1)))
          );
      } else if (ev.key === 'Enter') {
        ev.preventDefault?.();
        ev.stopPropagation?.();
        execute(matches[active]);
      }
    });
    results = el('div', 'braid-command-results');
    results.id = 'braid-command-results';
    results.setAttribute('role', 'listbox');
    const hint = el('div', 'braid-command-hint');
    refresh = el('button', 'braid-mini-btn');
    refresh.type = 'button';
    refresh.setAttribute('data-action', 'command-refresh');
    refresh.title = tr.wbCommandRefreshHint;
    refresh.addEventListener('click', () => {
      if (overlay) ctx.onRefresh();
    });
    hint.append(el('span', '', tr.wbCommandHint), refresh);
    panel.append(title, input, results, hint);
    overlay.appendChild(panel);
    overlay.addEventListener('click', (ev) => {
      if (ev.target === overlay) close();
    });
    root.appendChild(overlay);
    update(false);
    input.focus?.();
    return true;
  }

  return {
    open,
    close,
    update,
    onKeyDown,
    isOpen: () => Boolean(overlay),
    isWorkspacePinned,
    toggleWorkspacePinned,
    compareWorkspaces,
    rememberJob,
  };
}
