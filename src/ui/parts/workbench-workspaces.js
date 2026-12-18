/* Workbench multi-workspace view: folds the primary board and every isolated trajectory board into
   one workspace list, groups the visible thread tree by workspace and routes batch operations to
   the trajectory that owns each selected job. */
function createWorkbenchWorkspaces(ctx) {
  const { st, t, adapter, onRerender, onRefresh } = ctx;

  function supportsWorkspaces() {
    return Boolean(
      adapter &&
      typeof adapter.listTrajectories === 'function' &&
      typeof adapter.fetchTrajectoryJobs === 'function'
    );
  }

  // A transient `trajectory:jobs` failure must not make a whole workspace vanish and bounce the
  // selected job back to the first card, so the last good board per trajectory is kept.
  const lastGoodBoards = new Map();
  let lastGoodList = [];
  const searchIndex = createSearchIndexCache(1500);

  // Refreshing every workspace at once floods a slow host on a board with many of them, so the
  // list is walked through a small pool. The active workspace and the one holding the selected
  // job jump the queue: they are what the reader is looking at.
  const MAX_CONCURRENT_TRAJ_FETCH = 3;

  function orderForFetch(wanted, preferredTrajId) {
    const selected =
      preferredTrajId || st.jobs.find((job) => job.id === st.selectedId)?._trajectory_id || null;
    const priority = (traj) => traj.is_active || traj.id === selected;
    return wanted.filter(priority).concat(wanted.filter((traj) => !priority(traj)));
  }

  // `limit` lanes each pull the next item when their previous one settles: never more in flight.
  async function runBounded(items, work, limit) {
    let next = 0;
    const lanes = Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const item = items[next];
        next += 1;
        await work(item);
      }
    });
    await Promise.all(lanes);
  }

  function prefetchTrajectories() {
    if (!supportsWorkspaces()) return null;
    return Promise.resolve()
      .then(() => adapter.listTrajectories())
      .catch(() => null);
  }

  // `trajectory:jobs` returns only the jobs of that one trajectory, so nested repos never repeat
  // the jobs the primary board already aggregated for them.
  async function fetchTrajectoryBoards(primaryId, prefetched = null, preferredTrajId = null) {
    let res;
    try {
      res = prefetched ? await prefetched : await adapter.listTrajectories();
    } catch {}
    if (!res?.ok || !Array.isArray(res.trajectories)) return lastGoodList;
    const wanted = res.trajectories.filter(
      (traj) => traj?.id && traj.id !== primaryId && traj.total > 0
    );
    const liveIds = new Set(wanted.map((traj) => traj.id));
    for (const id of lastGoodBoards.keys()) if (!liveIds.has(id)) lastGoodBoards.delete(id);
    await runBounded(
      orderForFetch(wanted, preferredTrajId),
      async (traj) => {
        if (st.destroyed) return;
        try {
          const board = await adapter.fetchTrajectoryJobs(traj.id);
          if (board?.ok) lastGoodBoards.set(traj.id, { traj, board });
        } catch {
          // 短暂失败沿用该工作区上次成功的快照。
        }
      },
      MAX_CONCURRENT_TRAJ_FETCH
    );
    lastGoodList = wanted.map((traj) => lastGoodBoards.get(traj.id)).filter(Boolean);
    return lastGoodList;
  }

  function latestStamp(jobs) {
    let latest = '';
    for (const job of jobs) {
      const stamp = String(job.finished_at || job.started_at || '');
      if (stamp > latest) latest = stamp;
    }
    return latest;
  }

  function newestThreadStamp(threads) {
    let latest = '';
    for (const thread of threads || []) {
      const stamp = String(thread.latest_at || '');
      if (stamp > latest) latest = stamp;
    }
    return latest;
  }

  function buildGroups(primaryBoard, trajectoryBoards) {
    const groups = new Map();
    function addGroup(board, traj) {
      const trajectoryId = traj?.id || board.trajectory_id;
      const workspace = traj?.workspace_root || board.workspace || '';
      const key = trajectoryId || workspace || '__primary__';
      const group = {
        key,
        board,
        trajectoryId,
        workspace,
        jobs: [],
        label: board.project?.name || projectShortName(workspace || key, key),
        isActive: !traj || traj.is_active,
      };
      groups.set(key, group);
      return group;
    }
    const primary = addGroup(primaryBoard);
    for (const { traj, board } of trajectoryBoards) {
      if (!groups.has(traj.id)) addGroup(board, traj);
    }
    // 主工作区可能已经包含同仓 worktree 的任务，按实际轨迹归组并去重。
    const seen = new Set();
    for (const source of groups.values()) {
      for (const job of source.board.jobs || []) {
        if (!job?.id || seen.has(job.id)) continue;
        seen.add(job.id);
        const owner = source === primary ? groups.get(job.trajectory_id) || primary : source;
        owner.jobs.push(job);
      }
    }
    const active = [...groups.values()].filter((g) => g.jobs.length);
    for (const group of active) group.latestAt = latestStamp(group.jobs);
    return active.sort(
      (a, b) => Number(b.isActive) - Number(a.isActive) || b.latestAt.localeCompare(a.latestAt)
    );
  }

  function mergeBoard(primaryBoard, trajectoryBoards) {
    const workspaceBoards = buildGroups(primaryBoard, trajectoryBoards);
    const jobs = [];
    const sessions = [];
    const stats = { tasks: 0, needs_you: 0, completed: 0, ledger: 0 };
    const byTurn = new Map();
    const family = new Map();
    if (workspaceBoards.length > 1) {
      for (const sess of primaryBoard.session_tree?.sessions || []) {
        for (const th of sess.threads) if (th.worktree_name) family.set(th.head_job_id, th);
      }
    }
    for (const group of workspaceBoards) {
      const groupJobs = group.jobs.map((job) => ({
        ...job,
        _trajectory_id: job._trajectory_id || job.trajectory_id || group.trajectoryId || null,
        _workspace_root: job.workspace_root || group.workspace,
      }));
      for (const job of groupJobs) jobs.push(job);
      const jobsById = new Map(groupJobs.map((job) => [job.id, job]));
      const { board } = group;
      // 跨工作区拆分后只在本组任务上重建，老客户端也走这条兼容路径。
      const tree =
        board.jobs.length === group.jobs.length
          ? resolveSessionTree(board, group.jobs)
          : buildClientSessionTreeFallback(
              group.jobs,
              board.session_titles,
              primaryBoard.caller_session_id,
              board.session_notes
            );
      const serverThreads = new Map();
      for (const s of board.session_tree?.sessions || []) {
        for (const th of s.threads || []) serverThreads.set(th.head_job_id, th);
      }
      for (const node of tree.sessions) {
        const threads = node.threads.map((th) => {
          const src = serverThreads.get(th.head_job_id) || {};
          const familyThread = family.get(th.head_job_id) || {};
          const head = jobsById.get(th.head_job_id) || {};
          const wtStatus =
            th.worktree_status ??
            src.worktree_status ??
            familyThread.worktree_status ??
            head.worktree_status ??
            null;
          const needsCleanup =
            th.needs_cleanup ??
            src.needs_cleanup ??
            familyThread.needs_cleanup ??
            head.needs_cleanup ??
            null;
          return {
            ...src,
            ...familyThread,
            ...th,
            workspace_root: th.workspace_root || group.workspace,
            _workspace_root: group.workspace,
            ws_label: group.label,
            project_name: group.label,
            worktree_status: wtStatus,
            needs_cleanup: needsCleanup === null ? null : Boolean(needsCleanup),
          };
        });
        const sess = {
          ...node,
          raw_key: node.key,
          trajectory_id: group.trajectoryId || null,
          key: workspaceBoards.length > 1 ? group.key + '::' + node.key : node.key,
          ws_key: group.key,
          ws_label: group.label,
          workspace: group.workspace,
          project_name: group.label,
          threads,
        };
        for (const thread of sess.threads) {
          const nav = threadBucket(thread);
          stats[nav]++;
          const entry = { thread, sess, nav };
          byTurn.set(thread.head_job_id, entry);
          for (const id of thread.turn_ids || []) byTurn.set(id, entry);
        }
        sessions.push(sess);
      }
    }
    return { workspaceBoards, jobs, sessionTree: { sessions, stats, byTurn } };
  }

  async function loadBoard(primaryBoard, apply, prefetched = null) {
    const multi = supportsWorkspaces();
    const hasPrimaryJobs = Boolean(primaryBoard.jobs?.length);
    // Paint the primary board immediately so a slow/limited secondary fetch never blocks it.
    const early = hasPrimaryJobs && (!st.lastRefreshAt || st.jobs.length > 0);
    const selectedTraj = st.jobs.find((job) => job.id === st.selectedId)?._trajectory_id || null;
    // Status transitions must be compared against the pre-refresh snapshot, even when the
    // primary board paints first and the full multi-workspace merge lands later.
    const refreshState = {
      prevStatuses: new Map(st.jobs.map((job) => [job.id, job.status])),
      notified: new Set(),
    };
    if (early || !multi) {
      apply(
        mergeBoard(primaryBoard, []),
        multi && early ? Object.assign({ partial: true }, refreshState) : null
      );
    }
    if (!multi) return;
    const boards = await fetchTrajectoryBoards(
      primaryBoard.trajectory_id,
      prefetched,
      selectedTraj
    );
    if (!st.destroyed && (!early || boards.length)) {
      apply(mergeBoard(primaryBoard, boards), refreshState);
    }
  }

  function collectNeedsYouThreads() {
    const pending = st.sessionTree.sessions.flatMap((sess) =>
      sess.threads.filter(isNeedsYouThread)
    );
    return pending.sort((a, b) =>
      String(b.latest_at || '').localeCompare(String(a.latest_at || ''))
    );
  }

  function collectVisibleThreads() {
    const tr = t();
    const groups = [];
    const filter = st.nav === 'ledger' ? st.filter : 'all';
    const query = normalizeSearchQuery(st.searchQuery);
    const hasQuery = Boolean(query);
    const jobsById = hasQuery ? new Map(st.jobs.map((job) => [job.id, job])) : null;
    for (const sess of st.sessionTree.sessions) {
      const title = formatParentSessionTitle(sess, tr);
      const threads = sess.threads.filter((th) => {
        if (st.sessionTree.byTurn.get(th.head_job_id).nav !== st.nav) return false;
        if (!hasQuery) return threadMatchesQuery(th, filter, '', '');
        const haystack = searchIndex.lookup(
          `${sess.key}::${th.head_job_id}`,
          threadSearchParts(th, sess, title, jobsById)
        );
        return threadMatchesQuery(th, filter, query, haystack);
      });
      if (threads.length) groups.push({ sess, title, threads });
    }
    // In "Needs You" the freshest failure/blocker decides the reading order, across projects too.
    if (st.nav === 'needs_you') {
      groups.sort((a, b) =>
        newestThreadStamp(b.threads).localeCompare(newestThreadStamp(a.threads))
      );
    }
    return groups;
  }

  function collectVisibleWorkspaces(visible) {
    if (st.workspaceBoards.length < 2) return [];
    const groups = new Map();
    for (const { key, label, workspace, isActive } of st.workspaceBoards) {
      groups.set(key, {
        key,
        projectName: label,
        workspace,
        isActive,
        totalThreads: 0,
        sessions: [],
      });
    }
    for (const entry of visible) {
      const group = groups.get(entry.sess.ws_key);
      group.sessions.push(entry);
      group.totalThreads += entry.threads.length;
    }
    const result = [...groups.values()].filter((group) => group.sessions.length);
    if (st.nav === 'needs_you') {
      const groupStamp = (group) =>
        group.sessions.reduce((latest, entry) => {
          const stamp = newestThreadStamp(entry.threads);
          return stamp > latest ? stamp : latest;
        }, '');
      result.sort(
        (a, b) =>
          groupStamp(b).localeCompare(groupStamp(a)) ||
          Number(b.isActive) - Number(a.isActive) ||
          String(a.projectName || '').localeCompare(String(b.projectName || ''))
      );
      for (const group of result) {
        group.sessions.sort((a, b) =>
          newestThreadStamp(b.threads).localeCompare(newestThreadStamp(a.threads))
        );
      }
    }
    return result;
  }

  function bucketByTrajectory(ids) {
    const buckets = new Map();
    for (const id of ids) {
      const job = st.jobs.find((entry) => entry.id === id);
      const key = (job && job._trajectory_id) || '';
      if (!buckets.has(key)) buckets.set(key, []);
      buckets.get(key).push(id);
    }
    return buckets;
  }

  async function archiveSelected(ids, archived) {
    if (!adapter || typeof adapter.archiveJobs !== 'function') return { count: 0, error: null };
    let count = 0;
    let error = null;
    for (const [trajectoryId, bucketIds] of bucketByTrajectory(ids)) {
      try {
        const res = await adapter.archiveJobs({
          ids: bucketIds,
          trajectoryId: trajectoryId || undefined,
          includeThread: true,
          archived: Boolean(archived),
        });
        if (res && res.ok) {
          count += Array.isArray(res.updated) ? res.updated.length : bucketIds.length;
        } else {
          error = (res && res.error) || error;
        }
      } catch (err) {
        error = (err && err.message) || error;
      }
    }
    return { count, error };
  }

  // `cancelRunning` stays false: a running job is skipped instead of being killed by a batch click.
  async function deleteSelected(ids) {
    if (!adapter || typeof adapter.deleteJobs !== 'function') return { count: 0, error: null };
    let count = 0;
    let error = null;
    for (const [trajectoryId, bucketIds] of bucketByTrajectory(ids)) {
      try {
        const res = await adapter.deleteJobs({
          ids: bucketIds,
          trajectoryId: trajectoryId || undefined,
          includeThread: true,
          cancelRunning: false,
        });
        if (res && res.ok) {
          count += Array.isArray(res.deleted) ? res.deleted.length : bucketIds.length;
        } else {
          error = (res && res.error) || error;
        }
      } catch (err) {
        error = (err && err.message) || error;
      }
    }
    return { count, error };
  }

  async function runBatchArchive(ids, archived) {
    if (!adapter || typeof adapter.archiveJobs !== 'function' || st.batchArchiving) return;
    const cleanIds = [...new Set((ids || []).filter(Boolean))];
    if (cleanIds.length === 0) return;
    const tr = t();
    st.batchArchiving = true;
    onRerender();
    try {
      const { count, error } = await archiveSelected(cleanIds, archived);
      if (count > 0) {
        st.selectMode = false;
        st.selectedThreadIds.clear();
        st.batchDeleteArmed = false;
        const affectedIds = new Set(cleanIds);
        for (const sess of st.sessionTree.sessions) {
          for (const thread of sess.threads || []) {
            if (!cleanIds.includes(thread.head_job_id)) continue;
            for (const id of thread.turn_ids || []) affectedIds.add(id);
          }
        }
        // Notify every mounted session sidebar in this host: archived cards leave immediately.
        patchSharedUi({
          lastArchiveAt: Date.now(),
          archivedIds: archived ? [...affectedIds] : [],
          restoredIds: archived ? [] : [...affectedIds],
          archiveOrigin: 'workbench',
        });
        showBraidToast(
          archived ? tr.batchArchivedToast(count) : tr.batchUnarchivedToast(count),
          'ok'
        );
        onRefresh();
      } else {
        showBraidToast(error || tr.diffReviewErrToast, 'error');
      }
    } finally {
      st.batchArchiving = false;
      if (!st.destroyed) onRerender();
    }
  }

  async function runBatchDelete(ids) {
    if (!adapter || typeof adapter.deleteJobs !== 'function' || st.batchDeleting) return;
    const cleanIds = [...new Set((ids || []).filter(Boolean))];
    if (cleanIds.length === 0) return;
    const tr = t();
    st.batchDeleting = true;
    st.batchDeleteArmed = false;
    onRerender();
    try {
      const { count, error } = await deleteSelected(cleanIds);
      if (count > 0) {
        st.selectMode = false;
        st.selectedThreadIds.clear();
        for (const id of cleanIds) {
          st.expandedTurns.delete(id);
          st.selectedTurns.delete(id);
        }
        showBraidToast(`${tr.deleteBtn} (${count}) ✓`, 'ok');
        onRefresh();
      } else {
        showBraidToast(error || tr.diffReviewErrToast, 'error');
      }
    } finally {
      st.batchDeleting = false;
      if (!st.destroyed) onRerender();
    }
  }

  return {
    prefetchTrajectories,
    loadBoard,
    collectNeedsYouThreads,
    collectVisibleThreads,
    collectVisibleWorkspaces,
    runBatchArchive,
    runBatchDelete,
    destroy() {
      lastGoodBoards.clear();
      lastGoodList = [];
      searchIndex.clear();
    },
  };
}
