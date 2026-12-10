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

  // Refreshing every workspace at once floods a slow host on a board with many of them, so the
  // list is walked through a small pool. The active workspace and the one holding the selected
  // job jump the queue: they are what the reader is looking at.
  const MAX_CONCURRENT_TRAJ_FETCH = 3;

  function firstTrajectoryIds() {
    const jobs = Array.isArray(st.jobs) ? st.jobs : [];
    const selected = jobs.find((job) => job && job.id === st.selectedId);
    const selectedTraj = selected && (selected._trajectory_id || selected.trajectory_id);
    return selectedTraj ? [selectedTraj] : [];
  }

  function orderForFetch(wanted) {
    const first = new Set(firstTrajectoryIds());
    const head = wanted.filter((traj) => traj.is_active || first.has(traj.id));
    const tail = wanted.filter((traj) => !traj.is_active && !first.has(traj.id));
    return head.concat(tail);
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

  // `trajectory:jobs` returns only the jobs of that one trajectory, so nested repos never repeat
  // the jobs the primary board already aggregated for them.
  async function fetchTrajectoryBoards() {
    if (!supportsWorkspaces()) return [];
    let res = null;
    try {
      res = await adapter.listTrajectories();
    } catch {
      /* a transient list failure keeps the previous workspace list below */
    }
    // A transient list failure keeps the previous workspace list instead of returning [].
    if (!res || !res.ok || !Array.isArray(res.trajectories)) return lastGoodList;
    const wanted = res.trajectories.filter((traj) => traj && traj.id && (traj.total || 0) > 0);
    // A trajectory that really vanished (or emptied) drops out here, so deletions still land.
    const liveIds = new Set(wanted.map((traj) => traj.id));
    for (const id of lastGoodBoards.keys()) if (!liveIds.has(id)) lastGoodBoards.delete(id);
    await runBounded(
      orderForFetch(wanted),
      async (traj) => {
        let board = null;
        try {
          board = await adapter.fetchTrajectoryJobs(traj.id);
        } catch {
          /* transient: fall back to the last good snapshot below */
        }
        if (board && board.ok) lastGoodBoards.set(traj.id, { traj, board });
      },
      MAX_CONCURRENT_TRAJ_FETCH
    );
    // `wanted` order, not fetch order, keeps the workspace list stable across refreshes.
    lastGoodList = wanted.map((traj) => lastGoodBoards.get(traj.id) || null).filter(Boolean);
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

  function newGroup(key, init) {
    const workspace = init.workspace || '';
    return Object.assign({ key, jobs: [], latestAt: '' }, init, {
      label: init.projectName || projectShortName(workspace || key, key),
    });
  }

  function buildGroups(primaryBoard, trajectoryBoards) {
    const primaryJobs = Array.isArray(primaryBoard && primaryBoard.jobs) ? primaryBoard.jobs : [];
    const primaryTrajId =
      primaryBoard && primaryBoard.trajectory_id ? primaryBoard.trajectory_id : null;
    const primaryKey = primaryTrajId || (primaryBoard && primaryBoard.workspace) || '__primary__';
    const groups = new Map();
    const primary = newGroup(primaryKey, {
      trajectoryId: primaryTrajId,
      workspace: (primaryBoard && primaryBoard.workspace) || st.workspace || '',
      projectName: (primaryBoard && primaryBoard.project && primaryBoard.project.name) || '',
      isActive: true,
    });
    groups.set(primaryKey, primary);
    const titles = Object.assign({}, (primaryBoard && primaryBoard.session_titles) || {});
    for (const { traj, board } of trajectoryBoards) {
      Object.assign(titles, (board && board.session_titles) || {});
      if (groups.has(traj.id)) continue;
      const workspace = traj.workspace_root || (board && board.workspace) || '';
      groups.set(
        traj.id,
        newGroup(traj.id, {
          trajectoryId: traj.id,
          workspace,
          projectName: (board && board.project && board.project.name) || '',
          isActive: Boolean(traj.is_active),
        })
      );
    }
    const seen = new Set();
    const place = (group, job) => {
      if (!job || !job.id || seen.has(job.id)) return;
      seen.add(job.id);
      group.jobs.push(job);
    };
    // A family-aggregated primary board lists rows of other trajectories: keep each row in the
    // workspace that owns it so its cards, counts and actions stay scoped.
    for (const job of primaryJobs) place(groups.get(job.trajectory_id) || primary, job);
    for (const { traj, board } of trajectoryBoards) {
      const group = groups.get(traj.id) || primary;
      for (const job of (board && board.jobs) || []) place(group, job);
    }
    return {
      primary,
      groups: [...groups.values()].filter((group) => group.jobs.length > 0),
      titles,
    };
  }

  function buildSessions(groups, primaryBoard, primary, titles) {
    const callerSessionId = (primaryBoard && primaryBoard.caller_session_id) || null;
    const multi = groups.length > 1;
    const sessions = [];
    let archived = 0;
    for (const group of groups) {
      const tree =
        groups.length === 1 && group === primary
          ? resolveSessionTree(primaryBoard, group.jobs)
          : buildClientSessionTreeFallback(group.jobs, titles, callerSessionId);
      for (const sess of tree.sessions || []) {
        for (const th of sess.threads || []) if (th.archived) archived += 1;
        sessions.push(
          Object.assign({}, sess, {
            key: multi ? `${group.key}::${sess.key}` : sess.key,
            ws_key: group.key,
            ws_label: group.label,
          })
        );
      }
    }
    return { sessions, stats: { archived } };
  }

  function mergeBoard(primaryBoard, trajectoryBoards) {
    const { primary, groups, titles } = buildGroups(primaryBoard, trajectoryBoards);
    for (const group of groups) group.latestAt = latestStamp(group.jobs);
    // The current workspace stays pinned on top; the rest follow the newest activity.
    groups.sort((a, b) => {
      if (a.isActive !== b.isActive) return a.isActive ? -1 : 1;
      return String(b.latestAt || '').localeCompare(String(a.latestAt || ''));
    });
    const sessionTree = buildSessions(groups, primaryBoard, primary, titles);
    const jobs = [];
    for (const group of groups) {
      for (const job of group.jobs) {
        jobs.push(
          Object.assign({}, job, {
            _trajectory_id: job._trajectory_id || job.trajectory_id || group.trajectoryId || null,
            _workspace_root: job.workspace_root || group.workspace || '',
          })
        );
      }
    }
    return { workspaceBoards: groups, jobs, sessionTree };
  }

  async function loadBoard(primaryBoard) {
    const boards = await fetchTrajectoryBoards();
    return mergeBoard(primaryBoard, boards);
  }

  function collectBucketThreads(predicate) {
    const out = [];
    for (const sess of (st.sessionTree && st.sessionTree.sessions) || []) {
      for (const th of sess.threads || []) {
        if (predicate(th)) out.push(th);
      }
    }
    out.sort((a, b) => String(b.latest_at || '').localeCompare(String(a.latest_at || '')));
    return out;
  }

  function collectNeedsYouThreads() {
    return collectBucketThreads(isNeedsYouThread);
  }

  function collectVisibleThreads() {
    const isLedger = st.nav === 'ledger';
    const isNeedsYou = st.nav === 'needs_you';
    const isCompleted = st.nav === 'completed';
    const tr = t();
    const groups = [];
    for (const sess of (st.sessionTree && st.sessionTree.sessions) || []) {
      const sTitle = formatParentSessionTitle(sess, tr);
      const threads = (sess.threads || []).filter((th) => {
        if (isLedger) {
          if (!th.archived) return false;
          return threadMatchesFilter(th, st.filter, st.query, sTitle);
        }
        if (isNeedsYou) {
          if (!isNeedsYouThread(th)) return false;
          return threadMatchesFilter(th, 'all', st.query, sTitle);
        }
        if (isCompleted) {
          if (!isCompletedThread(th)) return false;
          return threadMatchesFilter(th, 'all', st.query, sTitle);
        }
        if (!isRunningThread(th)) return false;
        return threadMatchesFilter(th, 'all', st.query, sTitle);
      });
      if (threads.length > 0) groups.push({ sess, title: sTitle, threads });
    }
    return groups;
  }

  // The two-level tree only earns its workspace header once a second workspace has visible work.
  function collectVisibleWorkspaces() {
    if (!Array.isArray(st.workspaceBoards) || st.workspaceBoards.length < 2) return [];
    const groups = new Map();
    for (const visible of collectVisibleThreads()) {
      const key = visible.sess.ws_key;
      let group = groups.get(key);
      if (!group) {
        const meta = st.workspaceBoards.find((board) => board.key === key);
        group = {
          trajectoryId: (meta && meta.trajectoryId) || null,
          key,
          projectName: (meta && meta.label) || visible.sess.ws_label || key,
          workspace: (meta && meta.workspace) || '',
          isActive: Boolean(meta && meta.isActive),
          totalThreads: 0,
          sessions: [],
        };
        groups.set(key, group);
      }
      group.sessions.push(visible);
      group.totalThreads += visible.threads.length;
    }
    return [...groups.values()];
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
    loadBoard,
    collectBucketThreads,
    collectNeedsYouThreads,
    collectVisibleThreads,
    collectVisibleWorkspaces,
    runBatchArchive,
    runBatchDelete,
  };
}
