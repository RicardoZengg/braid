/* Sessions (trajectories) settings tab: workspace groups, job rows and delete/archive flows. */
function renderSettingsWorktreesCard(ctx, tr) {
  const { st, adapter } = ctx;
  const items = Array.isArray(st.worktrees) ? st.worktrees : [];
  const multiRepo = new Set(items.map((item) => item.repo_root).filter(Boolean)).size > 1;
  const card = el('section', 'braid-set-card braid-set-worktrees');
  card.setAttribute('data-settings-worktrees', 'true');

  const hdr = el('div', 'braid-set-wt-hdr');
  const titleWrap = el('div', 'braid-set-wt-title-wrap');
  titleWrap.appendChild(el('span', 'braid-set-wt-title', tr.wtSectionTitle));
  titleWrap.appendChild(el('span', 'braid-set-pill is-neutral', tr.wtSectionCount(items.length)));
  hdr.appendChild(titleWrap);
  const refreshBtn = el('button', 'braid-mini-btn', `↻ ${tr.wtRefresh}`);
  refreshBtn.type = 'button';
  refreshBtn.setAttribute('data-action', 'settings-refresh-worktrees');
  refreshBtn.title = tr.wtRefresh;
  if (st.worktreesFailed) refreshBtn.textContent = tr.setSessionsRefreshFailed;
  refreshBtn.disabled = Boolean(st.worktreesLoading);
  refreshBtn.addEventListener('click', () => void ctx.loadWorktrees());
  hdr.appendChild(refreshBtn);
  card.appendChild(hdr);

  if (st.worktreesLoading && !st.worktrees) {
    card.appendChild(el('div', 'braid-ins-muted braid-set-wt-empty', tr.wtLoading));
    return card;
  }
  if (items.length === 0) {
    card.appendChild(el('div', 'braid-set-wt-empty', tr.wtEmpty));
    return card;
  }

  async function runCleanup(item, force) {
    if (!adapter || typeof adapter.cleanupWorktree !== 'function') return;
    let res;
    try {
      res = await adapter.cleanupWorktree({
        name: item.name,
        path: item.path,
        trajectoryId: item.trajectory_id || undefined,
        force: Boolean(force),
      });
    } catch (err) {
      res = { ok: false, error: (err && err.message) || tr.diffReviewErrToast };
    }
    if (res && res.ok) {
      st.worktreeForceConfirm = null;
      showBraidToast(tr.wtCleanedToast, 'ok');
      await ctx.loadWorktrees({ silent: true });
      return;
    }
    const activeJobs = Array.isArray(res && res.active_jobs) ? res.active_jobs : [];
    if (activeJobs.length > 0) {
      showBraidToast(`${tr.wtCleanupBlockedRunning}: ${activeJobs.join(', ')}`, 'error');
      return;
    }
    if (!force && res && res.dirty) {
      st.worktreeForceConfirm = item.name;
      ctx.render();
      return;
    }
    showBraidToast((res && res.error) || tr.diffReviewErrToast, 'error');
  }

  function normalizeWorktreePreflight(res) {
    const raw = res && typeof res === 'object' ? res : {};
    const pf =
      raw.preflight && typeof raw.preflight === 'object' && !Array.isArray(raw.preflight)
        ? raw.preflight
        : raw;
    const summary =
      typeof raw.summary === 'string'
        ? raw.summary
        : raw.delivery_summary && typeof raw.delivery_summary.summary === 'string'
          ? raw.delivery_summary.summary
          : '';
    const error = raw.error || pf.error || '';
    const status = pf.status || (raw.ok === false ? 'error' : 'clean');
    return { ...pf, status, _summary: summary, _error: error };
  }

  async function fetchWorktreePreflight(item) {
    if (!adapter || typeof adapter.preflightWorktree !== 'function') return null;
    st.worktreePreflight = st.worktreePreflight || {};
    st.worktreePreflightLoading = item.name;
    ctx.render();
    try {
      const res = await adapter.preflightWorktree({
        name: item.name,
        path: item.path,
        trajectoryId: item.trajectory_id || undefined,
      });
      const normalized = normalizeWorktreePreflight(res);
      st.worktreePreflight[item.name] = normalized;
      return normalized;
    } catch (err) {
      const failed = {
        ok: false,
        status: 'error',
        reason: 'request_failed',
        error: (err && err.message) || tr.diffReviewErrToast,
        _summary: '',
      };
      st.worktreePreflight[item.name] = failed;
      return failed;
    } finally {
      st.worktreePreflightLoading = null;
      if (!st.destroyed) ctx.render();
    }
  }

  async function runPreflight(item) {
    if (st.worktreePreflightLoading === item.name) return;
    await fetchWorktreePreflight(item);
  }

  async function copyWorktreeSummary(item) {
    if (!adapter || typeof adapter.preflightWorktree !== 'function') return;
    st.worktreePreflight = st.worktreePreflight || {};
    let cached = st.worktreePreflight[item.name];
    if (!cached || !cached._summary) cached = await fetchWorktreePreflight(item);
    const summary = cached && typeof cached._summary === 'string' ? cached._summary : '';
    if (!summary) {
      showBraidToast(
        (cached && (cached._error || cached.error)) || tr.wtSummaryFailedToast,
        'error'
      );
      return;
    }
    const ok = await copyTextSafe(summary);
    showBraidToast(ok ? tr.wtSummaryCopiedToast : tr.wtSummaryFailedToast, ok ? 'ok' : 'error');
  }

  const list = el('div', 'braid-set-wt-list');
  for (const item of items) {
    const running = Number(item.running_count) || 0;
    const dirty = Boolean(item.dirty);
    let status = { code: 'clean', label: tr.wtStatusClean, tone: 'is-ok' };
    if (item.exists === false) {
      status = { code: 'missing', label: tr.wtStatusMissing, tone: 'is-warn' };
    } else if (running > 0) {
      status = { code: 'running', label: tr.wtStatusRunning(running), tone: 'is-warn' };
    } else if (dirty) {
      status = {
        code: 'dirty',
        label: tr.wtStatusDirty(Number(item.dirty_count) || 0),
        tone: 'is-warn',
      };
    }

    const row = el('div', 'braid-set-wt-item');
    row.setAttribute('data-worktree-name', item.name);
    const main = el('div', 'braid-set-wt-main');
    main.appendChild(
      el('span', 'braid-set-wt-branch braid-mono', item.branch || `braid/${item.name}`)
    );
    const badge = el('span', `braid-set-pill ${status.tone}`, status.label);
    badge.setAttribute('data-worktree-status', status.code);
    main.appendChild(badge);
    if (item.merged_into_head === true && !dirty && running === 0) {
      const mergedPill = el('span', 'braid-set-pill is-ok', tr.wtMergedHint);
      mergedPill.setAttribute('data-worktree-hint', 'merged');
      main.appendChild(mergedPill);
    }
    const idleDays = Number(item.idle_days);
    if (Number.isFinite(idleDays) && idleDays >= 7 && item.idle_days !== null) {
      const idlePill = el('span', 'braid-set-pill is-neutral', tr.wtIdleHint(idleDays));
      idlePill.setAttribute('data-worktree-hint', 'idle');
      main.appendChild(idlePill);
    }
    main.appendChild(el('span', 'braid-ins-muted', tr.wtJobCount(Number(item.job_count) || 0)));
    row.appendChild(main);

    const meta = el('div', 'braid-set-wt-meta');
    if (multiRepo && item.repo_root) {
      meta.appendChild(
        el(
          'span',
          'braid-set-wt-project',
          projectShortName(item.repo_root, tr.setProjShortFallback)
        )
      );
    }
    const pathNode = el('span', 'braid-set-wt-path braid-mono', item.path || '');
    pathNode.title = item.path || '';
    meta.appendChild(pathNode);
    row.appendChild(meta);

    const actions = el('div', 'braid-set-wt-actions');
    const addCopy = (kind, label, command) => {
      const btn = el('button', 'braid-mini-btn', label);
      btn.type = 'button';
      btn.setAttribute('data-worktree-copy', kind);
      btn.title = command;
      btn.addEventListener('click', () => {
        void copyTextSafe(command).then((ok) => ok && showBraidToast(tr.copiedInline, 'ok'));
      });
      actions.appendChild(btn);
    };
    addCopy(
      'diff',
      tr.wtCopyDiff,
      item.merge_diff_cmd || `git diff HEAD...${item.branch || `braid/${item.name}`}`
    );
    addCopy(
      'merge',
      tr.wtCopyMerge,
      item.merge_cmd || `git merge --no-ff ${item.branch || `braid/${item.name}`}`
    );
    const preflightBtn = el(
      'button',
      'braid-mini-btn',
      st.worktreePreflightLoading === item.name ? tr.wtPreflightLoading : tr.wtPreflightBtn
    );
    preflightBtn.type = 'button';
    preflightBtn.setAttribute('data-worktree-preflight', item.name);
    preflightBtn.title = tr.wtPreflightBtn;
    if (!adapter || typeof adapter.preflightWorktree !== 'function') {
      preflightBtn.disabled = true;
    } else {
      preflightBtn.disabled = st.worktreePreflightLoading === item.name;
      preflightBtn.addEventListener('click', () => void runPreflight(item));
    }
    actions.appendChild(preflightBtn);
    const summaryBtn = el('button', 'braid-mini-btn', tr.wtCopySummaryBtn);
    summaryBtn.type = 'button';
    summaryBtn.setAttribute('data-worktree-summary', item.name);
    summaryBtn.title = tr.wtCopySummaryBtn;
    if (!adapter || typeof adapter.preflightWorktree !== 'function') {
      summaryBtn.disabled = true;
    } else {
      summaryBtn.addEventListener('click', () => void copyWorktreeSummary(item));
    }
    actions.appendChild(summaryBtn);
    const cleanupBtn = el('button', 'braid-mini-btn', tr.wtCleanupBtn);
    cleanupBtn.type = 'button';
    cleanupBtn.setAttribute('data-worktree-cleanup', item.name);
    if (running > 0) {
      cleanupBtn.disabled = true;
      cleanupBtn.setAttribute('data-cleanup-blocked', 'running');
      cleanupBtn.title = tr.wtCleanupBlockedRunning;
    } else {
      cleanupBtn.title = tr.wtCleanupHint;
      cleanupBtn.addEventListener('click', () => void runCleanup(item, false));
    }
    actions.appendChild(cleanupBtn);
    row.appendChild(actions);

    const preflightResult = st.worktreePreflight && st.worktreePreflight[item.name];
    if (preflightResult) {
      const box = el('div', 'braid-set-wt-preflight');
      box.setAttribute('data-worktree-preflight-result', item.name);
      box.setAttribute('data-preflight-status', preflightResult.status || 'error');
      if (preflightResult.note) box.title = preflightResult.note;
      const commitRow = el('div', 'braid-set-wt-preflight-row');
      commitRow.setAttribute('data-preflight-commit-tree', preflightResult.status || 'error');
      let commitLabel = tr.wtPreflightError;
      let commitTone = 'is-bad';
      if (preflightResult.status === 'clean') {
        commitLabel = tr.wtPreflightClean;
        commitTone = 'is-ok';
      } else if (preflightResult.status === 'conflict') {
        commitLabel = tr.wtPreflightConflict(
          Array.isArray(preflightResult.conflicts) ? preflightResult.conflicts.length : 0
        );
        commitTone = 'is-warn';
      } else if (preflightResult.status === 'unavailable') {
        commitLabel =
          preflightResult.reason === 'detached_head_requires_target_ref'
            ? tr.wtPreflightDetached
            : preflightResult.reason === 'git_merge_tree_unsupported'
              ? tr.wtPreflightGitOld
              : tr.wtPreflightUnavailable;
        commitTone = 'is-neutral';
      }
      commitRow.appendChild(el('span', `braid-set-pill ${commitTone}`, commitLabel));
      const conflicts = Array.isArray(preflightResult.conflicts) ? preflightResult.conflicts : [];
      if (preflightResult.status === 'conflict' && conflicts.length > 0) {
        commitRow.appendChild(
          el(
            'span',
            'braid-set-wt-preflight-files braid-mono',
            `${tr.wtPreflightConflictsLabel(conflicts.length)}: ` +
              conflicts.slice(0, 6).join(', ') +
              (conflicts.length > 6 ? ` (+${conflicts.length - 6})` : '')
          )
        );
      }
      box.appendChild(commitRow);

      const dirtyRow = el('div', 'braid-set-wt-preflight-row');
      dirtyRow.setAttribute('data-preflight-dirty', preflightResult.dirty ? 'dirty' : 'clean');
      const breakdown = preflightResult.dirty_breakdown || {};
      const stagedCount = Array.isArray(breakdown.staged) ? breakdown.staged.length : 0;
      const unstagedCount = Array.isArray(breakdown.unstaged) ? breakdown.unstaged.length : 0;
      const untrackedCount = Array.isArray(breakdown.untracked) ? breakdown.untracked.length : 0;
      const dirtyLabel = preflightResult.dirty
        ? tr.wtPreflightDirty(
            Number(preflightResult.dirty_count) || 0,
            stagedCount,
            unstagedCount,
            untrackedCount
          )
        : tr.wtPreflightDirtyClean;
      dirtyRow.appendChild(
        el(
          'span',
          `braid-set-pill ${preflightResult.dirty ? 'is-warn' : 'is-ok'}`,
          `${tr.wtPreflightDirtyLabel}: ${dirtyLabel}`
        )
      );
      box.appendChild(dirtyRow);
      if (preflightResult._error && preflightResult.status === 'error') {
        box.appendChild(
          el('div', 'braid-set-wt-preflight-files braid-mono', preflightResult._error)
        );
      }
      row.appendChild(box);
    }

    if (st.worktreeForceConfirm === item.name && item.exists !== false) {
      const strip = el('div', 'braid-set-wt-confirm');
      strip.setAttribute('data-worktree-force-confirm', item.name);
      strip.setAttribute('role', 'alert');
      strip.appendChild(
        el('span', 'braid-set-wt-confirm-text', tr.wtForceWarning(Number(item.dirty_count) || 0))
      );
      const forceBtn = el('button', 'braid-mini-btn is-danger', tr.wtForceConfirmBtn);
      forceBtn.type = 'button';
      forceBtn.setAttribute('data-worktree-force-confirm-btn', item.name);
      forceBtn.addEventListener('click', () => void runCleanup(item, true));
      const cancelBtn = el('button', 'braid-mini-btn', tr.wtCancelBtn);
      cancelBtn.type = 'button';
      cancelBtn.setAttribute('data-worktree-force-cancel', item.name);
      cancelBtn.addEventListener('click', () => {
        st.worktreeForceConfirm = null;
        ctx.render();
      });
      strip.append(forceBtn, cancelBtn);
      row.appendChild(strip);
    }
    list.appendChild(row);
  }
  card.appendChild(list);
  return card;
}

// 设置面板整体重绘。按轨迹和控件身份恢复焦点，删掉当前行时优先选择相邻行。
function rememberSessionPosition(root, active) {
  const scroll = root.scrollTop;
  const bodyScroll = root.querySelector('.braid-set-body')?.scrollTop || 0;
  const card = root.contains(active) && active?.closest?.('[data-project-id]');
  const group = card && active.closest('[data-session-group]');
  const row = group && active.closest('[data-job-id]');
  return (body) => {
    if (card) {
      const find = (parent, selector, key, value) =>
        parent &&
        Array.from(parent.querySelectorAll(selector)).find((item) => item.dataset[key] === value);
      const project = find(body, '[data-project-id]', 'projectId', card.dataset.projectId);
      const session =
        group && find(project, '[data-session-group]', 'sessionGroup', group.dataset.sessionGroup);
      const same = row && find(session, '[data-job-id]', 'jobId', row.dataset.jobId);
      const rows = session?.querySelectorAll('[data-job-id]');
      const next =
        row &&
        rows?.[
          Math.min(
            rows.length - 1,
            Array.from(group.querySelectorAll('[data-job-id]')).indexOf(row)
          )
        ];
      const control = active.dataset.sessionControl;
      const target =
        control &&
        (session || !group) &&
        (same || !row) &&
        find(same || session || project, '[data-session-control]', 'sessionControl', control);
      const focus =
        (target && !target.disabled && target) ||
        (same || next)?.querySelector('.braid-set-chk') ||
        session?.querySelector('.braid-set-sess-btn') ||
        project?.querySelector('.braid-set-traj-toggle') ||
        body.querySelector('.braid-set-search');
      focus?.focus?.({ preventScroll: true });
    }
    body.scrollTop = bodyScroll;
    root.scrollTop = scroll;
  };
}

function renderSettingsSessionsTab(ctx, tr) {
  const { st, adapter } = ctx;
  const render = () => ctx.render();

  const frag = el('div', 'braid-set-section');
  frag.appendChild(renderSettingsWorktreesCard(ctx, tr));
  if (st.trajLoading.has(null) && !st.trajectories) {
    frag.appendChild(el('div', 'braid-ins-muted', tr.setSessionsLoading));
    return frag;
  }
  const trajs = Array.isArray(st.trajectories) ? st.trajectories : [];
  const totalJobs = trajs.reduce((s, x) => s + (x.total || 0), 0);
  const totalRunning = trajs.reduce((s, x) => s + (x.running || 0), 0);
  const totalBytes = trajs.reduce((s, x) => s + (x.bytes || 0), 0);

  const sumBar = el('div', 'braid-set-summary-bar');
  sumBar.appendChild(
    el(
      'span',
      'braid-set-summary-text',
      tr.setSessionsSummary(trajs.length, totalJobs, totalRunning, formatByteSize(totalBytes))
    )
  );
  const searchInput = el('input', 'braid-set-search');
  searchInput.type = 'search';
  searchInput.value = st.sessionSearch;
  searchInput.placeholder = tr.wbSearchPlaceholder;
  bindImeInput(searchInput, (ev) => {
    st.sessionSearch = (ev && ev.target && ev.target.value) || '';
    if (st.sessionSearch.trim()) {
      for (const traj of trajs) {
        if (traj && traj.id && !st.trajJobs.has(traj.id) && !st.trajLoading.has(traj.id)) {
          void ctx.loadTrajectoryJobs(traj.id);
        }
      }
    }
    render();
  });
  ctx.sessionSearchRef = searchInput;
  sumBar.appendChild(searchInput);
  const refSessBtn = el('button', 'braid-mini-btn', `↻ ${tr.setSessionsRefreshBtn}`);
  refSessBtn.type = 'button';
  refSessBtn.setAttribute('data-action', 'settings-refresh-sessions');
  refSessBtn.title = tr.setSessionsRefreshBtn;
  refSessBtn.disabled = Boolean(st.trajLoading.has(null));
  refSessBtn.addEventListener('click', () => {
    void ctx.loadTrajectories({ refreshExpanded: true });
  });
  sumBar.appendChild(refSessBtn);
  frag.appendChild(sumBar);
  for (const [id, reason] of st.readErrors) {
    const retry = el(
      'button',
      'braid-mini-btn is-danger',
      (id ? id + ' · ' : '') + tr.setSessionsRefreshFailed
    );
    retry.type = 'button';
    retry.title = reason || tr.setSessionsRefreshFailed;
    retry.setAttribute('data-retry-sessions', id || 'summary');
    retry.disabled = st.trajLoading.has(id);
    retry.addEventListener('click', () =>
      id ? void ctx.loadTrajectoryJobs(id) : void ctx.loadTrajectories()
    );
    frag.appendChild(retry);
  }

  if (trajs.length === 0) {
    frag.appendChild(el('div', 'braid-set-card braid-set-empty', tr.setSessionsEmpty));
    return frag;
  }

  const q = normalizeSearchQuery(st.sessionSearch);
  const searchIndex = st.searchIndex || (st.searchIndex = createSearchIndexCache(800));
  const trajEntries = [];
  for (const traj of trajs) {
    const projName = projectShortName(traj.workspace_root || traj.id, tr.setProjShortFallback);
    const wsPath = traj.workspace_root || traj.id || '';
    const projectMatches = Boolean(
      q &&
      searchIndex.lookup(`proj:${traj.id || ''}`, [projName, wsPath, traj.id || '']).includes(q)
    );
    const trajJobs = st.trajJobs.get(traj.id) || [];
    const sessionGroups = groupJobsBySession(
      trajJobs,
      st.sessionTitles,
      st.currentSessionId,
      tr,
      st.trajTrees.get(traj.id)
    );
    let visibleGroups = sessionGroups;
    if (q) {
      visibleGroups = sessionGroups
        .map((grp, grpIdx) => {
          const grpHay = searchIndex.lookup(
            `grp:${traj.id || ''}:${grp.key || grp.sessionId || grp.title || grpIdx}`,
            [grp.title, grp.fullTitle || '', grp.host || '', grp.sessionId || '', wsPath, projName]
          );
          const matchGrp = projectMatches || grpHay.includes(q);
          const matchedJobs = matchGrp
            ? grp.jobs
            : grp.jobs.filter((j) =>
                searchIndex
                  .lookup(
                    `job:${traj.id || ''}:${j.id || ''}`,
                    jobSearchParts(j, [
                      j.effort || '',
                      j.caller_session_title || '',
                      j.workspace_root || '',
                    ])
                  )
                  .includes(q)
              );
          return matchedJobs.length > 0 ? Object.assign({}, grp, { jobs: matchedJobs }) : null;
        })
        .filter(Boolean);
    }
    if (q && !projectMatches && visibleGroups.length === 0) continue;
    trajEntries.push({
      traj,
      projName,
      wsPath,
      projectMatches,
      trajJobs,
      visibleGroups,
      sessionGroups,
    });
  }
  const matchedCount = q
    ? trajEntries.reduce(
        (sum, entry) => sum + entry.visibleGroups.reduce((n, grp) => n + grp.jobs.length, 0),
        0
      )
    : 0;
  if (q) {
    const metaBar = el('div', 'braid-set-search-meta');
    const countNode = el('span', 'braid-set-search-count', tr.wbSearchMatches(matchedCount));
    countNode.setAttribute('data-search-count', String(matchedCount));
    metaBar.appendChild(countNode);
    const clearBtn = el('button', 'braid-mini-btn', tr.wbClearSearch);
    clearBtn.type = 'button';
    clearBtn.setAttribute('data-action', 'clear-search');
    clearBtn.addEventListener('click', () => {
      st.sessionSearch = '';
      render();
      focusSafe(ctx.sessionSearchRef);
    });
    metaBar.appendChild(clearBtn);
    frag.appendChild(metaBar);
  }
  if (q && trajEntries.length === 0) {
    frag.appendChild(
      el('div', 'braid-set-card braid-set-empty', tr.wbSearchNoResults(st.sessionSearch.trim()))
    );
  }
  for (const entry of trajEntries) {
    const { traj, projName, wsPath, projectMatches, trajJobs, visibleGroups, sessionGroups } =
      entry;
    const card = el('div', 'braid-set-card braid-set-proj-card');
    card.setAttribute('data-project-id', traj.id);
    const expanded =
      st.expandedProjs.has(traj.id) || Boolean(q && (projectMatches || visibleGroups.length > 0));
    if (
      expanded &&
      !st.trajJobs.has(traj.id) &&
      !st.trajLoading.has(traj.id) &&
      !st.readErrors.has(traj.id)
    ) {
      void ctx.loadTrajectoryJobs(traj.id);
    }
    const hdr = el('div', 'braid-set-proj-hdr');
    const toggleBtn = el('button', 'braid-set-traj-toggle');
    toggleBtn.type = 'button';
    toggleBtn.setAttribute('data-session-control', 'project-toggle');
    toggleBtn.appendChild(el('span', 'braid-diff-chev', expanded ? '▾' : '▸'));
    toggleBtn.appendChild(svgNode(FOLDER_GLYPH_SVG));
    toggleBtn.appendChild(el('span', 'braid-set-proj-name', projName));
    if (traj.is_active) {
      toggleBtn.appendChild(el('span', 'braid-set-pill is-ok', tr.setSessionsActiveBadge));
    }
    if (traj.workspace_exists === false) {
      toggleBtn.appendChild(el('span', 'braid-set-pill is-warn', tr.setWsMissingBadge));
    } else if (!traj.workspace_root) {
      toggleBtn.appendChild(el('span', 'braid-set-pill is-neutral', tr.setWsUnknownPathBadge));
    }
    const projPathNode = el('span', 'braid-set-proj-path braid-mono', formatWorkspaceLabel(wsPath));
    projPathNode.title = wsPath;
    toggleBtn.appendChild(projPathNode);
    toggleBtn.appendChild(
      el(
        'span',
        'braid-ins-muted braid-set-proj-meta',
        `${tr.setProjItemCount(traj.total || 0)} · ${formatByteSize(traj.bytes)}`
      )
    );
    toggleBtn.addEventListener('click', () => {
      if (st.expandedProjs.has(traj.id)) st.expandedProjs.delete(traj.id);
      else {
        st.expandedProjs.add(traj.id);
        if (!st.trajJobs.has(traj.id)) void ctx.loadTrajectoryJobs(traj.id);
      }
      render();
    });
    hdr.appendChild(toggleBtn);

    const selSet = st.selectedJobs.get(traj.id) || new Set();
    const canSupportWsDel = Boolean(adapter && typeof adapter.deleteTrajectory === 'function');
    const bulkWrap = el('div', 'braid-set-traj-actions');
    const byId = new Map(trajJobs.map((job) => [job.id, job]));
    function bindDelete(button, action, ids, cancelRunning) {
      // 确认范围发生变化（搜索、选中或刷新）时必须重新确认。
      const selections = ids.map((id) => ctx.deleteSelection(traj.id, byId.get(id)));
      button.setAttribute('data-session-control', action);
      if (!adapter?.deleteJobs || selections.includes(null) || byId.size !== trajJobs.length) {
        button.disabled = true;
        button.title = tr.recoveryStale;
        return;
      }
      const key = JSON.stringify([traj.id, action, selections, cancelRunning]);
      const armed = st.deleteConfirmKey === key;
      const busy = ids.some((id) => ctx.deleteBusy(traj.id, id));
      button.disabled = busy;
      if (busy || armed) {
        button.className = 'braid-mini-btn is-danger';
        button.textContent = busy
          ? tr.deletingBtn
          : cancelRunning
            ? tr.deleteStopAndDel
            : tr.deleteConfirmInline;
      }
      if (
        armed &&
        !busy &&
        (ids.length > 1 || action === 'batch' || action === 'clean' || cancelRunning)
      ) {
        const selected = new Set(ids);
        const scope = sessionGroups
          .map((group) => {
            const names = group.jobs.filter((job) => selected.has(job.id)).map((job) => job.id);
            return names.length ? group.title + ': ' + names.join(', ') : '';
          })
          .filter(Boolean);
        const notice = el(
          'div',
          'braid-set-warnbar',
          (cancelRunning ? tr.deleteRunningMsg + ' ' : '') + scope.join(' · ')
        );
        notice.classList.add('braid-set-warnbar-text');
        notice.setAttribute('role', 'alert');
        card.appendChild(notice);
      }
      button.addEventListener('click', () => {
        if (busy || st.destroyed || !ctx.root.contains(button)) return;
        const submit = armed && st.deleteConfirmKey === key;
        ctx.clearDelConfirm();
        if (submit) {
          void ctx.deleteTrajJobs(traj.id, selections, cancelRunning);
          return;
        }
        st.deleteConfirmKey = key;
        st.deleteConfirmTimer = setTimeout(() => {
          ctx.clearDelConfirm();
          if (!st.destroyed && st.activeTab === 'sessions') render();
        }, DELETE_CONFIRM_MS);
        render();
      });
    }
    if (expanded && trajJobs.length > 0) {
      const visible = visibleGroups.flatMap((group) => group.jobs.map((job) => job.id));
      if (visible.length) {
        const all = el('input', 'braid-set-chk');
        all.type = 'checkbox';
        all.setAttribute('data-session-control', 'select-all');
        all.setAttribute('aria-label', tr.setSessionsSelectAll);
        all.title = tr.setSessionsSelectAll;
        all.checked = visible.every((id) => selSet.has(id));
        all.indeterminate = !all.checked && visible.some((id) => selSet.has(id));
        all.addEventListener('change', () => {
          for (const id of visible) {
            if (all.checked) selSet.add(id);
            else selSet.delete(id);
          }
          st.selectedJobs.set(traj.id, selSet);
          render();
        });
        bulkWrap.appendChild(all);
      }
      const canArchive = Boolean(adapter && typeof adapter.archiveJobs === 'function');
      const unarchivedDoneIds = trajJobs
        .filter((j) => !j.archived_at && (j.status === 'done' || j.status === 'canceled'))
        .map((j) => j.id);
      if (canArchive && unarchivedDoneIds.length > 0) {
        const archDoneBtn = el('button', 'braid-mini-btn', tr.setSessionsArchiveDone);
        archDoneBtn.type = 'button';
        archDoneBtn.setAttribute('data-action', 'settings-archive-done');
        archDoneBtn.addEventListener(
          'click',
          () => void ctx.archiveTrajJobs(traj.id, unarchivedDoneIds, true)
        );
        bulkWrap.appendChild(archDoneBtn);
      }
      const finishedIds = trajJobs
        .filter((j) => j.status === 'done' || j.status === 'canceled')
        .map((j) => j.id);
      if (finishedIds.length > 0) {
        const cleanBtn = el('button', 'braid-mini-btn', tr.setSessionsCleanDone);
        cleanBtn.type = 'button';
        bindDelete(cleanBtn, 'clean', finishedIds, false);
        bulkWrap.appendChild(cleanBtn);
      }
      if (selSet.size > 0) {
        if (canArchive) {
          const archSelBtn = el(
            'button',
            'braid-mini-btn',
            tr.setSessionsBatchArchive(selSet.size)
          );
          archSelBtn.type = 'button';
          archSelBtn.setAttribute('data-action', 'settings-batch-archive');
          archSelBtn.addEventListener(
            'click',
            () => void ctx.archiveTrajJobs(traj.id, [...selSet], true)
          );
          bulkWrap.appendChild(archSelBtn);
        }
        const delSelBtn = el(
          'button',
          'braid-mini-btn is-danger',
          tr.setSessionsBatchDel(selSet.size)
        );
        delSelBtn.type = 'button';
        delSelBtn.setAttribute('data-action', 'settings-batch-delete');
        bindDelete(delSelBtn, 'batch', [...selSet], false);
        bulkWrap.appendChild(delSelBtn);
      }
    }
    if (canSupportWsDel) {
      // `can_delete_with_extras` is the explicit-confirm path (config.json / extra files).
      const wsCanDelete = (traj.can_delete_with_extras ?? traj.can_delete) === true;
      const wsKey = `ws:${traj.id}`;
      const wsConfirm = st.deleteConfirmKey === wsKey;
      const extrasList = Array.isArray(traj.extra_files) ? traj.extra_files : [];
      const extrasLabel = extrasList.length ? extrasList : traj.has_config ? ['config.json'] : [];
      const confirmLabel =
        extrasLabel.length > 0
          ? tr.setWsDeleteConfirmExtras(extrasLabel.slice(0, 2).join(', '))
          : tr.setWsDeleteConfirm;
      const delWsBtn = el(
        'button',
        `braid-mini-btn braid-set-ws-del${wsConfirm ? ' is-danger' : ''}`,
        wsConfirm ? confirmLabel : tr.setWsDeleteBtn
      );
      delWsBtn.type = 'button';
      delWsBtn.setAttribute('data-delete-trajectory', traj.id);
      delWsBtn.disabled = !wsCanDelete;
      delWsBtn.title = wsCanDelete
        ? tr.setWsDeleteScopeNote
        : formatWorkspaceBlockTip(
            traj.delete_block_reason || (traj.is_active ? 'active_workspace' : 'not_empty'),
            tr
          );
      delWsBtn.addEventListener('click', () => {
        if (!wsCanDelete) return;
        if (st.deleteConfirmKey === wsKey) {
          ctx.clearDelConfirm();
          void ctx.deleteWorkspaceRecord(traj);
          return;
        }
        ctx.clearDelConfirm();
        st.deleteConfirmKey = wsKey;
        st.deleteConfirmTimer = setTimeout(() => {
          st.deleteConfirmKey = null;
          st.deleteConfirmTimer = null;
          if (!st.destroyed) render();
        }, DELETE_CONFIRM_MS);
        render();
      });
      bulkWrap.appendChild(delWsBtn);
    }
    if (bulkWrap.children.length > 0) hdr.appendChild(bulkWrap);
    card.appendChild(hdr);

    if (expanded) {
      const body = el('div', 'braid-set-proj-body');
      if (st.trajLoading.has(traj.id) && !st.trajJobs.has(traj.id)) {
        body.appendChild(el('div', 'braid-ins-muted', tr.setSessionsLoading));
      } else {
        if (visibleGroups.length === 0) {
          body.appendChild(
            el(
              'div',
              'braid-ins-muted',
              q ? tr.wbSearchNoResults(st.sessionSearch.trim()) : tr.emptyWorkspaceTitle
            )
          );
        } else {
          for (const grp of visibleGroups) {
            const sKey = `${traj.id}::${grp.key}`;
            const sOpen = st.expandedSessions.has(sKey) || Boolean(q);
            const sBox = el('div', `braid-set-sess-group${grp.isCurrent ? ' is-current' : ''}`);
            sBox.setAttribute('data-session-group', grp.key);

            const sHdr = el('div', 'braid-set-sess-hdr');
            const sToggle = el('button', 'braid-set-sess-btn');
            sToggle.type = 'button';
            sToggle.setAttribute('data-session-control', 'session-toggle');
            sToggle.appendChild(el('span', 'braid-diff-chev', sOpen ? '▾' : '▸'));
            const sTitle = el('span', 'braid-set-sess-title', grp.title);
            sTitle.title = grp.fullTitle || grp.title;
            sToggle.appendChild(sTitle);
            if (wsPath) {
              const sessPath = el(
                'span',
                'braid-set-sess-path braid-mono',
                formatWorkspaceLabel(wsPath)
              );
              sessPath.title = wsPath;
              sToggle.appendChild(sessPath);
              sBox.setAttribute('data-session-workspace', wsPath);
            }
            if (grp.isCurrent) {
              sToggle.appendChild(el('span', 'braid-set-pill is-ok', tr.setSessionCurrentBadge));
            }
            if (grp.host) {
              sToggle.appendChild(
                el('span', 'braid-set-pill is-neutral braid-mono', grp.host.toUpperCase())
              );
            }
            sToggle.appendChild(el('span', 'braid-ins-muted', tr.setSessionCount(grp.jobs.length)));
            sToggle.appendChild(el('span', 'braid-ins-muted', formatTimeTag(grp.latestAt, tr)));
            sToggle.addEventListener('click', () => {
              if (st.expandedSessions.has(sKey)) st.expandedSessions.delete(sKey);
              else st.expandedSessions.add(sKey);
              render();
            });
            sHdr.appendChild(sToggle);

            const delSessBtn = el(
              'button',
              'braid-mini-btn braid-set-sess-del',
              tr.setSessionDelBtn
            );
            delSessBtn.type = 'button';
            delSessBtn.setAttribute('data-delete-session', grp.key);
            bindDelete(
              delSessBtn,
              'session',
              grp.jobs.map((job) => job.id),
              grp.jobs.some((job) => job.status === 'running')
            );
            sHdr.appendChild(delSessBtn);
            sBox.appendChild(sHdr);

            if (sOpen) {
              const jList = el('div', 'braid-set-sess-jobs');
              for (const job of grp.jobs) {
                const row = el('div', 'braid-set-job-row');
                row.setAttribute('data-job-id', job.id);
                const chk = el('input', 'braid-set-chk');
                chk.type = 'checkbox';
                chk.setAttribute('data-session-control', 'select');
                chk.setAttribute('aria-label', job.id);
                chk.checked = selSet.has(job.id);
                chk.addEventListener('change', () => {
                  let s = st.selectedJobs.get(traj.id);
                  if (!s) {
                    s = new Set();
                    st.selectedJobs.set(traj.id, s);
                  }
                  if (chk.checked) s.add(job.id);
                  else s.delete(job.id);
                  render();
                });
                row.appendChild(chk);
                row.appendChild(brandIcon(job.target, 14));
                row.appendChild(
                  el(
                    'span',
                    'braid-set-job-model braid-mono',
                    `${job.target} · ${shortModelLabel(job.model, job.effort)}`
                  )
                );
                const promptNode = el('span', 'braid-set-job-prompt', job.prompt_preview || job.id);
                promptNode.title = `${job.id} · ${job.prompt_preview || ''}`;
                row.appendChild(promptNode);
                const timeNode = el(
                  'span',
                  'braid-ins-muted',
                  formatTimeTag(job.finished_at || job.started_at, tr)
                );
                if (job.finished_at || job.started_at) {
                  timeNode.title = String(job.finished_at || job.started_at);
                }
                row.appendChild(timeNode);
                const live = formatLiveStateBadge(job, null, tr);
                if (live) row.appendChild(live);
                row.appendChild(statusIcon(job.status));
                const reason = st.checkingJobs.get(traj.id)?.has(job.id)
                  ? tr.setSessionsChecking
                  : st.deleteReasons.get(`${traj.id}:${job.id}`);
                if (reason) {
                  const note = el(
                    'div',
                    'braid-set-warnbar braid-set-warnbar-text',
                    job.id + ': ' + reason
                  );
                  note.setAttribute('role', 'status');
                  jList.appendChild(note);
                }

                const openBtn = el('button', 'braid-ins-icon-btn');
                openBtn.type = 'button';
                openBtn.title = tr.inspectTip;
                openBtn.setAttribute('data-session-control', 'inspect');
                openBtn.appendChild(svgNode(EXPAND_GLYPH_SVG));
                openBtn.addEventListener('click', () => {
                  ctx.sessionInspector = openInspector({
                    restoreFocus: () => {
                      const rows = ctx.root.querySelectorAll('[data-job-id]');
                      const current = Array.from(rows).find(
                        (node) =>
                          node.dataset.jobId === job.id &&
                          node.closest?.('[data-project-id]')?.dataset.projectId === traj.id
                      );
                      current
                        ?.querySelector('[data-session-control="inspect"]')
                        ?.focus?.({ preventScroll: true });
                    },
                    job,
                    trajectoryId: traj.id,
                    resolveJob: (id) => st.trajJobs.get(traj.id)?.find((j) => j.id === id) || null,
                    adapter,
                    getLang: () => st.lang,
                    getEnabledAgents: () => st.enabledAgents,
                    getUiPrefs: () => st.uiPrefs,
                    deleteSessionJob: (item, running) =>
                      ctx.deleteTrajJobs(traj.id, [ctx.deleteSelection(traj.id, item)], running),
                  });
                });
                row.appendChild(openBtn);

                const delBtn = el('button', 'braid-ins-icon-btn braid-set-row-del');
                delBtn.type = 'button';
                delBtn.title = tr.deleteTip;
                delBtn.appendChild(svgNode(TRASH_GLYPH_SVG));
                bindDelete(delBtn, 'row', [job.id], job.status === 'running');
                row.appendChild(delBtn);
                jList.appendChild(row);
              }
              sBox.appendChild(jList);
            }
            body.appendChild(sBox);
          }
        }
      }
      card.appendChild(body);
    }
    frag.appendChild(card);
  }
  return frag;
}
