// 轨迹内仍使用原始 ID；只有跨轨迹重名时，视图键才需要消歧。
function boardJobKey(job) {
  return job?._boardKey || job?.id;
}

function batchItemKey(item) {
  return `${item?.trajectoryId || item?.trajectory_id || ''}\0${item?.id || ''}`;
}

/* Workbench multi-workspace view: folds the primary board and every isolated trajectory board into
   one workspace list, groups the visible thread tree by workspace and routes batch operations to
   the trajectory that owns each selected job. */
function createWorkbenchWorkspaces(ctx) {
  const { st, t, adapter, onRerender, onRefresh, onBatchResult, getWorkspaceCompare } = ctx;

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
  let primarySnapshot = null;
  let deferredHistory = false;
  let loadFailed = false;
  let scopeGen = 0;

  function accessLost(error) {
    return (
      [401, 403, 404].includes(Number(error?.status)) ||
      ['forbidden', 'permission_denied', 'not_found'].includes(error?.reason || error?.code)
    );
  }

  function reset() {
    scopeGen += 1;
    lastGoodBoards.clear();
    lastGoodList = [];
    primarySnapshot = null;
    deferredHistory = loadFailed = false;
    st.batchInFlight = null;
    st.batchArchiving = false;
    st.batchDeleting = false;
    searchIndex.clear();
  }

  function snapshot(board, previous, trajectoryId) {
    return omitRemovedJobs(mergeBoardPage(board, previous), st.boardRemovals, trajectoryId);
  }

  function removeJobs(change, apply) {
    if (st.inFlight) st.boardRemovals.push(change);
    if (isRemovedJob(st.pinnedRecovery?.job, change)) st.pinnedRecovery = null;
    const primary = omitRemovedJobs(primarySnapshot, [change]);
    const cached = lastGoodBoards.get(change.trajectoryId);
    const before = cached?.board;
    if (cached) cached.board = omitRemovedJobs(before, [change], change.trajectoryId);
    const previous = lastGoodList.find(({ traj }) => traj.id === change.trajectoryId);
    if (previous && previous !== cached) {
      previous.board = omitRemovedJobs(previous.board, [change], change.trajectoryId);
    }
    if (
      !primary ||
      (primary === primarySnapshot &&
        before === cached?.board &&
        !st.jobs.some((job) => isRemovedJob(job, change)))
    )
      return;
    primarySnapshot = primary;
    for (const job of st.jobs) {
      if (!isRemovedJob(job, change)) continue;
      const key = boardJobKey(job);
      st.selectedThreadIds.delete(key);
      st.selectedTurns.delete(key);
      st.expandedTurns.delete(key);
    }
    for (const id of change.ids) {
      for (const key of st.diffCache.keys()) {
        if (key.startsWith(change.trajectoryId + '::' + id + ':')) st.diffCache.delete(key);
      }
    }
    apply(mergeBoard(primary, lastGoodList));
  }
  const searchIndex = createSearchIndexCache(1500);

  // Refreshing every workspace at once floods a slow host on a board with many of them, so the
  // list is walked through a small pool. The active workspace and the one holding the selected
  // job jump the queue: they are what the reader is looking at.
  const MAX_CONCURRENT_TRAJ_FETCH = 3;

  function orderForFetch(wanted, preferredTrajId) {
    const selected =
      preferredTrajId ||
      st.jobs.find((job) => boardJobKey(job) === st.selectedId)?._trajectory_id ||
      null;
    const priority = (traj) =>
      traj.is_active || traj.id === selected
        ? 0
        : traj.running || traj.attention || traj.error
          ? 1
          : 2;
    return wanted.sort((a, b) => priority(a) - priority(b));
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
      .catch((err) => err);
  }

  // `trajectory:jobs` returns only the jobs of that one trajectory, so nested repos never repeat
  // the jobs the primary board already aggregated for them.
  async function fetchTrajectoryBoards(primaryId, prefetched, selected, current, opts) {
    const res = await prefetched;
    if (!current()) return;
    loadFailed = false;
    if (!res?.ok || !Array.isArray(res.trajectories)) {
      if (accessLost(res)) {
        lastGoodBoards.clear();
        lastGoodList = [];
        deferredHistory = false;
      } else {
        loadFailed = true;
        for (const cached of lastGoodList) cached.stale = true;
      }
      return;
    }
    const partial = res.partial || res.has_more;
    const wanted = res.trajectories.filter(
      (traj) =>
        traj?.id &&
        traj.id !== primaryId &&
        (traj.total > 0 || (partial && lastGoodBoards.has(traj.id)))
    );
    const liveIds = new Set(wanted.map((traj) => traj.id));
    if (!partial) {
      for (const id of lastGoodBoards.keys()) if (!liveIds.has(id)) lastGoodBoards.delete(id);
    }
    deferredHistory = false;
    await runBounded(
      orderForFetch(wanted, selected),
      async (traj) => {
        if (!current()) return;
        const previous = lastGoodBoards.get(traj.id);
        const focus = ctx.pendingFocus();
        if (focus?.trajectoryId && focus.trajectoryId !== traj.id) {
          if (!previous && traj.archived === traj.total) deferredHistory = true;
          return;
        }
        if (opts?.history && previous && !previous.stale) return;
        if (
          !previous &&
          traj.total &&
          traj.archived === traj.total &&
          !traj.running &&
          !traj.attention &&
          !traj.is_active &&
          traj.id !== selected &&
          st.nav !== 'ledger' &&
          !st.pendingSelectJobId &&
          !opts?.history &&
          !focus
        ) {
          deferredHistory = true;
          return;
        }
        let board;
        try {
          board = await adapter.fetchTrajectoryJobs(traj.id);
        } catch (err) {
          board = err;
        }
        if (!current()) return;
        if (
          board?.ok &&
          Array.isArray(board.jobs) &&
          (!board.trajectory_id || board.trajectory_id === traj.id)
        ) {
          lastGoodBoards.set(traj.id, { traj, board: snapshot(board, previous?.board, traj.id) });
        } else if (accessLost(board)) lastGoodBoards.delete(traj.id);
        else {
          loadFailed = true;
          if (previous) previous.stale = true;
          else if (traj.archived === traj.total) deferredHistory = true;
        }
      },
      MAX_CONCURRENT_TRAJ_FETCH
    );
    if (current()) lastGoodList = [...lastGoodBoards.values()];
  }

  function latestStamp(jobs) {
    let latest = '';
    for (const job of jobs) {
      const stamp = String(job.recovery?.latest_at || job.finished_at || job.started_at || '');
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
    function addGroup(board, traj, stale = false) {
      const trajectoryId = traj?.id || board.trajectory_id;
      const workspace = traj?.workspace_root || board.workspace || '';
      const key = trajectoryId || workspace || '__primary__';
      const group = {
        key,
        stale,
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
    for (const { traj, board, stale } of trajectoryBoards) {
      if (!groups.has(traj.id)) addGroup(board, traj, stale);
    }
    // 兼容旧宿主：主板未携带 trajectory_id 时，轨迹查询可能再次返回同一批任务。
    // 不能把这类无身份的重复行当作跨轨迹同名任务；有 trajectory_id 的行仍按复合键隔离。
    const unscopedPrimaryIds = new Set(
      (primaryBoard.jobs || []).filter((job) => !job?.trajectory_id).map((job) => job.id)
    );
    // 主工作区可能已经包含同仓 worktree 的任务，按实际轨迹归组并去重。
    const seen = new Set();
    for (const source of [...groups.values()]) {
      for (const job of source.board.jobs || []) {
        if (!job?.id) continue;
        if (
          source !== primary &&
          !primary.trajectoryId &&
          !job.trajectory_id &&
          unscopedPrimaryIds.has(job.id)
        )
          continue;
        const trajectory = job.trajectory_id || source.trajectoryId;
        const key = JSON.stringify([trajectory || source.key, job.id]);
        if (seen.has(key)) continue;
        seen.add(key);
        const owner = !trajectory
          ? source
          : groups.get(trajectory) ||
            addGroup(
              { ...source.board, jobs: [], session_tree: null, project: null },
              { id: trajectory, workspace_root: job.workspace_root },
              source.stale
            );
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
    const counts = new Map();
    for (const group of workspaceBoards) {
      for (const { id } of group.jobs) counts.set(id, (counts.get(id) || 0) + 1);
    }
    const family = new Map();
    if (workspaceBoards.length > 1) {
      for (const sess of primaryBoard.session_tree?.sessions || []) {
        for (const th of sess.threads)
          if (th.worktree_name && counts.get(th.head_job_id) === 1) family.set(th.head_job_id, th);
      }
    }
    for (const group of workspaceBoards) {
      const viewKey = (id) => (counts.get(id) > 1 ? `${group.key}::${id}` : id);
      const groupJobs = group.jobs.map((job) => ({
        ...job,
        _boardKey: viewKey(job.id),
        _trajectory_id: job._trajectory_id || job.trajectory_id || group.trajectoryId || null,
        _workspace_root: job.workspace_root || group.workspace,
        _board_stale: group.stale || Boolean(st.boardError),
      }));
      for (const job of groupJobs) jobs.push(job);
      const jobsById = new Map(groupJobs.map((job) => [job.id, job]));
      const { board } = group;
      // Preserve server threads when splitting a family board. Never infer scope from lineage.
      const tree =
        board.jobs.length === group.jobs.length &&
        board.jobs.every(
          (j) => jobsById.has(j.id) && (!j.trajectory_id || j.trajectory_id === group.trajectoryId)
        )
          ? resolveSessionTree(board, group.jobs)
          : pruneSessionTree(board.session_tree || primaryBoard.session_tree, group.jobs);
      const serverThreads = new Map();
      for (const s of board.session_tree?.sessions || []) {
        for (const th of s.threads || []) {
          if (
            th.trajectory_id === group.trajectoryId ||
            (!th.trajectory_id && counts.get(th.head_job_id) === 1)
          )
            serverThreads.set(th.head_job_id, th);
        }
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
            head_job_id: viewKey(th.head_job_id),
            turn_ids: th.turn_ids?.map(viewKey),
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

  async function loadBoard(primaryBoard, apply, prefetched, current, opts) {
    if (
      primarySnapshot &&
      ((primaryBoard.trajectory_id !== undefined &&
        primarySnapshot.trajectory_id !== primaryBoard.trajectory_id) ||
        (primaryBoard.workspace !== undefined &&
          primarySnapshot.workspace !== primaryBoard.workspace) ||
        (primaryBoard.caller_session_id !== undefined &&
          primarySnapshot.caller_session_id !== primaryBoard.caller_session_id))
    )
      reset();
    primarySnapshot = snapshot(primaryBoard, primarySnapshot);
    const selected = st.jobs.find((job) => boardJobKey(job) === st.selectedId)?._trajectory_id;
    // 首帧也必须包含其他工作区的旧快照，不能卸载正在阅读的卡片。
    if (!prefetched) return apply(mergeBoard(primarySnapshot, []));
    if (primarySnapshot.jobs.length || lastGoodList.length) {
      apply(mergeBoard(primarySnapshot, lastGoodList), { partial: true });
    }
    await fetchTrajectoryBoards(primarySnapshot.trajectory_id, prefetched, selected, current, opts);
    if (current()) apply(mergeBoard(primarySnapshot, lastGoodList));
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
    const jobsById = hasQuery ? new Map(st.jobs.map((job) => [boardJobKey(job), job])) : null;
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
          (typeof getWorkspaceCompare === 'function' ? getWorkspaceCompare(a, b) : 0) ||
          groupStamp(b).localeCompare(groupStamp(a)) ||
          Number(b.isActive) - Number(a.isActive) ||
          String(a.projectName || '').localeCompare(String(b.projectName || ''))
      );
      for (const group of result) {
        group.sessions.sort((a, b) =>
          newestThreadStamp(b.threads).localeCompare(newestThreadStamp(a.threads))
        );
      }
    } else result.sort(getWorkspaceCompare);
    return result;
  }

  function freezeBatchSelection(ids) {
    const frozen = [];
    const seen = new Set();
    const jobsByKey = new Map(st.jobs.map((job) => [boardJobKey(job), job]));
    for (const id of ids || []) {
      const tree = st.sessionTree.byTurn.get(id);
      const thread = tree?.thread;
      const trajectoryId = tree?.sess.trajectory_id;
      const turns = Array.isArray(thread?.turn_ids)
        ? thread.turn_ids.map((key) => jobsByKey.get(key))
        : [];
      if (
        !trajectoryId ||
        thread?.head_job_id !== id ||
        !turns.length ||
        !thread.turn_ids.includes(id) ||
        (thread.trajectory_id && thread.trajectory_id !== trajectoryId) ||
        turns.some(
          (job) =>
            !job ||
            job._board_stale ||
            job._ambiguous ||
            job.recovery?.blocked ||
            job.trajectory_id !== trajectoryId ||
            job._trajectory_id !== trajectoryId ||
            !job.execution_id ||
            !job.recovery?.revision
        )
      ) {
        onRefresh();
        return [];
      }
      const threadIds = turns.map((job) => job.id);
      for (const job of turns) {
        const key = batchItemKey({ trajectoryId, id: job.id });
        if (seen.has(key)) continue;
        seen.add(key);
        frozen.push({
          id: job.id,
          trajectoryId,
          executionId: job.execution_id,
          recoveryRevision: job.recovery.revision,
          parentKey: tree.sess.raw_key,
          status: job.status || null,
          target: job.target || null,
          workspace: job._workspace_root || job.workspace_root || '',
          label: job.prompt_preview || job.id,
          threadIds,
        });
      }
    }
    return frozen;
  }

  function bucketByTrajectory(selection) {
    const buckets = new Map();
    for (const item of selection) {
      const key = item.trajectoryId || '';
      if (!buckets.has(key)) buckets.set(key, []);
      buckets.get(key).push(item);
    }
    return buckets;
  }

  function batchResultEntry(item, status, reason, extra = {}) {
    return {
      id: item.id,
      trajectoryId: item.trajectoryId || '',
      executionId: item.executionId,
      parentKey: item.parentKey,
      workspace: item.workspace || null,
      target: item.target || null,
      label: item.label || item.id,
      requested: extra.requested !== false,
      status,
      reason: reason || null,
      next:
        status === 'success'
          ? 'none'
          : status === 'failed'
            ? 'retry'
            : status === 'pending'
              ? 'recheck'
              : 'review',
      ...extra,
    };
  }

  function classifyBatchResponse({ response, error, items, operation }) {
    const byKey = new Map();
    const add = (raw, fallbackStatus = 'pending') => {
      const id = typeof raw === 'string' ? raw : raw?.id;
      if (!id) return;
      const item = items.find((entry) => entry.id === id);
      if (!item) return;
      const rawStatus = typeof raw === 'object' ? raw.status : fallbackStatus;
      const status = ['success', 'skipped', 'failed', 'pending'].includes(rawStatus)
        ? rawStatus
        : fallbackStatus;
      const extra = {
        requested: typeof raw === 'object' ? raw.requested !== false : true,
        actual: status === 'success',
      };
      if (typeof raw === 'object' && raw.next) extra.next = raw.next;
      byKey.set(
        batchItemKey(item),
        batchResultEntry(
          item,
          status,
          typeof raw === 'object' ? raw.reason || raw.error : null,
          extra
        )
      );
    };
    if (Array.isArray(response?.results)) response.results.forEach((row) => add(row));
    else {
      const successKey = operation === 'delete' ? 'deleted' : 'updated';
      const skippedKey = operation === 'delete' ? 'skipped_running' : 'skipped';
      for (const id of response?.[successKey] || []) add(id, 'success');
      for (const row of response?.[skippedKey] || []) add(row, 'skipped');
      for (const id of response?.not_found || []) add({ id, reason: 'not_found' }, 'skipped');
      for (const row of response?.failed || []) add(row, 'failed');
    }
    if (error) {
      for (const item of items) {
        if (!byKey.has(batchItemKey(item))) add({ id: item.id, reason: error }, 'pending');
      }
    } else if (response?.ok === false && byKey.size === 0) {
      for (const item of items)
        add({ id: item.id, reason: response.error || 'batch_unverified' }, 'pending');
    } else {
      for (const item of items) {
        if (!byKey.has(batchItemKey(item)))
          add({ id: item.id, reason: 'missing_result_detail' }, 'pending');
      }
    }
    return [...byKey.values()];
  }

  async function performBatch(operation, selection, options = {}) {
    const method = operation === 'delete' ? 'deleteJobs' : 'archiveJobs';
    if (!adapter || typeof adapter[method] !== 'function')
      return { count: 0, error: null, results: [] };
    let count = 0;
    let error = null;
    const allResults = [];
    const gen = scopeGen;
    const requests = [...bucketByTrajectory(selection)].map(async ([trajectoryId, items]) => {
      const ids = items.map((item) => item.id);
      const payload = { ids, trajectoryId, includeThread: false };
      if (operation === 'delete') {
        payload.cancelRunning = false;
        payload.selections = items.map(({ id, executionId, recoveryRevision }) => ({
          id,
          executionId,
          recoveryRevision,
        }));
      } else payload.archived = Boolean(options.archived);
      try {
        const response = await adapter[method](payload);
        if (st.destroyed || gen !== scopeGen) return;
        const successKey = operation === 'delete' ? 'deleted' : 'updated';
        const changed = Array.isArray(response?.[successKey])
          ? response[successKey].filter((id) => ids.includes(id))
          : [];
        count += changed.length;
        if (operation === 'delete' && changed.length)
          patchSharedUi({ jobsRemoved: { trajectoryId, ids: new Set(changed) } });
        allResults.push(...classifyBatchResponse({ response, items, operation }));
      } catch (err) {
        const message = (err && err.message) || 'delivery_unknown';
        error = message || error;
        allResults.push(...classifyBatchResponse({ error: message, items, operation }));
      }
    });
    await Promise.all(requests);
    return { count, error, results: allResults };
  }

  function successfulSelection(selection, results) {
    const success = new Set(
      (results || []).filter((item) => item.status === 'success').map(batchItemKey)
    );
    return (selection || []).filter((item) => success.has(batchItemKey(item)));
  }

  function mergeBatchResults(batch, replacements) {
    const replacementByKey = new Map(
      (replacements || []).map((item) => [batchItemKey(item), item])
    );
    const merged = [];
    const seen = new Set();
    for (const item of batch?.results || []) {
      const key = batchItemKey(item);
      if (seen.has(key)) continue;
      seen.add(key);
      merged.push(replacementByKey.get(key) || item);
    }
    for (const item of replacements || []) {
      const key = batchItemKey(item);
      if (seen.has(key)) continue;
      seen.add(key);
      merged.push(item);
    }
    return merged;
  }

  function applyBatchSuccess(operation, changedSelection, archived) {
    if (!changedSelection.length) return;
    const changedKeys = new Set(changedSelection.map(batchItemKey));
    for (const job of st.jobs) {
      const trajectoryId = job._trajectory_id || job.trajectory_id || '';
      if (changedKeys.has(batchItemKey({ trajectoryId, id: job.id }))) {
        st.selectedThreadIds.delete(boardJobKey(job));
        st.selectedTurns.delete(boardJobKey(job));
        st.expandedTurns.delete(boardJobKey(job));
      }
    }
    const visibleSelected = st.jobs.some((job) => st.selectedThreadIds.has(boardJobKey(job)));
    if (!visibleSelected) {
      st.selectMode = false;
      st.selectedThreadIds.clear();
    }
    st.batchDeleteArmed = false;
    st.batchDeleteArmedFor = '';
    if (operation === 'archive') {
      for (const [trajectoryId, items] of bucketByTrajectory(changedSelection)) {
        const affectedIds = items.map((item) => item.id);
        patchSharedUi({
          lastArchiveAt: Date.now(),
          archiveTrajectoryId: trajectoryId,
          archivedIds: archived ? affectedIds : [],
          restoredIds: archived ? [] : affectedIds,
          archiveOrigin: 'workbench',
        });
      }
    }
  }

  function publishBatchResult(operation, selection, outcome, extra = {}) {
    const result = {
      operation,
      initial: selection.map((item) => ({ ...item })),
      results: outcome.results || [],
      created_at: new Date().toISOString(),
      ...extra,
    };
    st.batchResult = result;
    onBatchResult?.(result);
    return result;
  }

  async function runBatchArchive(ids, archived) {
    if (!adapter || typeof adapter.archiveJobs !== 'function' || st.batchInFlight) return;
    const selection = freezeBatchSelection(ids);
    if (selection.length === 0) return;
    const gen = scopeGen;
    const tr = t();
    st.batchArchiving = true;
    st.batchInFlight = 'archive';
    st.batchResult = null;
    onRerender();
    try {
      const outcome = await performBatch('archive', selection, { archived });
      if (gen !== scopeGen || st.destroyed) return;
      applyBatchSuccess('archive', successfulSelection(selection, outcome.results), archived);
      publishBatchResult('archive', selection, outcome, { archived: Boolean(archived) });
      showBraidToast(
        outcome.count > 0
          ? archived
            ? tr.batchArchivedToast(outcome.count)
            : tr.batchUnarchivedToast(outcome.count)
          : outcome.error || tr.diffReviewErrToast,
        outcome.count > 0 ? 'ok' : 'error'
      );
      if (outcome.count > 0) onRefresh();
    } finally {
      if (gen === scopeGen) {
        st.batchArchiving = false;
        st.batchInFlight = null;
        if (!st.destroyed) onRerender();
      }
    }
  }

  async function runBatchDelete(ids) {
    if (!adapter || typeof adapter.deleteJobs !== 'function' || st.batchInFlight) return;
    const selection = freezeBatchSelection(ids);
    if (selection.length === 0) return;
    const gen = scopeGen;
    const tr = t();
    st.batchDeleting = true;
    st.batchInFlight = 'delete';
    st.batchResult = null;
    st.batchDeleteArmed = false;
    onRerender();
    try {
      const outcome = await performBatch('delete', selection);
      if (gen !== scopeGen || st.destroyed) return;
      applyBatchSuccess('delete', successfulSelection(selection, outcome.results));
      publishBatchResult('delete', selection, outcome);
      showBraidToast(
        outcome.count > 0
          ? `${tr.deleteBtn} (${outcome.count}) ✓`
          : outcome.error || tr.diffReviewErrToast,
        outcome.count > 0 ? 'ok' : 'error'
      );
      if (outcome.count > 0) onRefresh();
    } finally {
      if (gen === scopeGen) {
        st.batchDeleting = false;
        st.batchInFlight = null;
        if (!st.destroyed) onRerender();
      }
    }
  }

  function completeTrajectory(board, trajectoryId) {
    return (
      board?.ok === true &&
      !board.partial &&
      !board.has_more &&
      board.trajectory_id === trajectoryId &&
      Array.isArray(board.jobs) &&
      board.jobs.every((job) => job.trajectory_id === trajectoryId)
    );
  }

  function boardThreadIdsByJob(board, trajectoryId) {
    const byJob = new Map();
    for (const sess of board.session_tree?.sessions || []) {
      for (const th of sess.threads || []) {
        if (th.trajectory_id && th.trajectory_id !== trajectoryId) continue;
        if (Array.isArray(th.turn_ids) && th.turn_ids.includes(th.head_job_id)) {
          for (const id of th.turn_ids) byJob.set(id, th.turn_ids);
        }
      }
    }
    return byJob;
  }

  async function retryBatchResult(batch) {
    if (!batch || st.batchInFlight || !adapter?.fetchTrajectoryJobs) return;
    const candidates = [];
    const seen = new Set();
    for (const item of batch.results || []) {
      if (item.status !== 'failed' || item.next !== 'retry') continue;
      const key = batchItemKey(item);
      if (seen.has(key)) continue;
      seen.add(key);
      candidates.push(item);
    }
    if (!candidates.length) return;
    const gen = scopeGen;
    st.batchInFlight = 'retry';
    onRerender();
    try {
      const original = batch.initial || [];
      const fresh = [];
      const blocked = [];
      const grouped = new Map();
      for (const candidate of candidates) {
        const item =
          original.find((entry) => batchItemKey(entry) === batchItemKey(candidate)) || candidate;
        const key = item.trajectoryId || '';
        if (!grouped.has(key)) grouped.set(key, []);
        grouped.get(key).push(item);
      }
      for (const [trajectoryId, items] of grouped) {
        try {
          const board = await adapter.fetchTrajectoryJobs(trajectoryId);
          if (gen !== scopeGen || st.destroyed) return;
          if (!completeTrajectory(board, trajectoryId)) {
            blocked.push(
              ...items.map((item) => batchResultEntry(item, 'pending', 'recheck_failed'))
            );
            continue;
          }
          const jobs = board.jobs;
          const threadIdsByJob = boardThreadIdsByJob(board, trajectoryId);
          for (const item of items) {
            const current = jobs.find((job) => job.id === item.id);
            if (!current) {
              blocked.push(batchResultEntry(item, 'skipped', 'not_found'));
              continue;
            }
            if (
              current._ambiguous ||
              current.recovery?.blocked ||
              item.executionId !== current.execution_id ||
              item.recoveryRevision !== current.recovery?.revision
            ) {
              blocked.push(batchResultEntry(item, 'skipped', 'execution_changed'));
              continue;
            }
            const currentThreadIds = threadIdsByJob.get(item.id);
            if (
              !currentThreadIds ||
              JSON.stringify(item.threadIds) !== JSON.stringify(currentThreadIds)
            ) {
              blocked.push(batchResultEntry(item, 'skipped', 'scope_changed'));
              continue;
            }
            if (batch.operation === 'delete' && ['running', 'queued'].includes(current.status)) {
              blocked.push(batchResultEntry(item, 'skipped', 'skipped_running'));
              continue;
            }
            if (
              batch.operation === 'archive' &&
              Boolean(current.archived_at) === Boolean(batch.archived)
            ) {
              blocked.push(batchResultEntry(item, 'skipped', 'already_at_target'));
              continue;
            }
            fresh.push({ ...item, status: current.status, threadIds: currentThreadIds });
          }
        } catch {
          if (gen !== scopeGen || st.destroyed) return;
          blocked.push(...items.map((item) => batchResultEntry(item, 'pending', 'recheck_failed')));
        }
      }
      if (gen !== scopeGen || st.destroyed) return;
      const checked = [...blocked];
      if (fresh.length) {
        const outcome = await performBatch(batch.operation, fresh, { archived: batch.archived });
        if (gen !== scopeGen || st.destroyed) return;
        checked.push(...outcome.results);
        applyBatchSuccess(
          batch.operation,
          successfulSelection(fresh, outcome.results),
          batch.archived
        );
        if (outcome.count > 0) onRefresh();
        publishBatchResult(
          batch.operation,
          original,
          { ...outcome, results: mergeBatchResults(batch, checked) },
          { archived: batch.archived, retried: true }
        );
      } else {
        publishBatchResult(
          batch.operation,
          original,
          { results: mergeBatchResults(batch, checked) },
          { archived: batch.archived, retried: true }
        );
      }
    } finally {
      if (gen === scopeGen) {
        st.batchInFlight = null;
        if (!st.destroyed) onRerender();
      }
    }
  }

  async function recheckBatchResult(batch) {
    if (!batch || st.batchInFlight || !adapter?.fetchTrajectoryJobs) return;
    const pending = (batch.results || []).filter((item) => item.status === 'pending');
    if (!pending.length) return;
    const gen = scopeGen;
    st.batchInFlight = 'recheck';
    onRerender();
    const checked = [];
    try {
      const original = batch.initial || [];
      const grouped = new Map();
      for (const entry of pending) {
        const item =
          original.find((candidate) => batchItemKey(candidate) === batchItemKey(entry)) || entry;
        if (!grouped.has(item.trajectoryId || '')) grouped.set(item.trajectoryId || '', []);
        grouped.get(item.trajectoryId || '').push(item);
      }
      for (const [trajectoryId, items] of grouped) {
        try {
          const board = await adapter.fetchTrajectoryJobs(trajectoryId);
          if (gen !== scopeGen || st.destroyed) return;
          if (!completeTrajectory(board, trajectoryId)) {
            checked.push(
              ...items.map((item) => batchResultEntry(item, 'pending', 'recheck_failed'))
            );
            continue;
          }
          const jobs = board.jobs;
          for (const item of items) {
            const current = jobs.find((job) => job.id === item.id);
            if (!current && batch.operation === 'delete') {
              checked.push(
                batchResultEntry(item, 'success', 'confirmed_deleted', { actual: true })
              );
              continue;
            }
            if (
              current &&
              batch.operation === 'archive' &&
              Boolean(current.archived_at) === Boolean(batch.archived)
            ) {
              checked.push(
                batchResultEntry(item, 'success', 'confirmed_updated', { actual: true })
              );
              continue;
            }
            checked.push(
              batchResultEntry(item, 'pending', current ? 'still_unverified' : 'not_found')
            );
          }
        } catch {
          if (gen !== scopeGen || st.destroyed) return;
          checked.push(...items.map((item) => batchResultEntry(item, 'pending', 'recheck_failed')));
        }
      }
      if (gen !== scopeGen || st.destroyed) return;
      const checkedByKey = new Map(checked.map((item) => [batchItemKey(item), item]));
      const merged = (batch.results || []).map(
        (item) => checkedByKey.get(batchItemKey(item)) || item
      );
      const confirmed = checked.filter((item) => item.status === 'success');
      applyBatchSuccess(batch.operation, successfulSelection(pending, confirmed), batch.archived);
      publishBatchResult(
        batch.operation,
        batch.initial || [],
        { results: merged },
        {
          archived: batch.archived,
          rechecked: true,
        }
      );
      if (confirmed.length) onRefresh();
    } finally {
      if (gen === scopeGen) {
        st.batchInFlight = null;
        if (!st.destroyed) onRerender();
      }
    }
  }

  return {
    removeJobs,
    prefetchTrajectories,
    loadBoard,
    collectNeedsYouThreads,
    collectVisibleThreads,
    collectVisibleWorkspaces,
    runBatchArchive,
    runBatchDelete,
    retryBatchResult,
    recheckBatchResult,
    accessLost,
    loadFailed: () => loadFailed,
    hasDeferredHistory: () => deferredHistory,
    reset,
    destroy: reset,
  };
}
