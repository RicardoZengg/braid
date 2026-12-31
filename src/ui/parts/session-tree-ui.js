/* Shared Parent-Session Tree Presentation Helpers (Workbench + Settings + Narrow Pane) */
function formatParentSessionTitle(sessionNode, tr) {
  if (!sessionNode) return tr.sessLegacyOrigin;
  if (sessionNode.title) return sessionNode.title;
  if (sessionNode.kind === 'cli') return tr.sessCliOrigin;
  const hostUpper = sessionNode.host ? String(sessionNode.host).toUpperCase() : '';
  if (sessionNode.kind === 'session') {
    const shortId = String(sessionNode.session_id || '').slice(0, 8) || '?';
    return tr.sessUnnamed(hostUpper, shortId);
  }
  if (sessionNode.kind === 'unidentified') return tr.sessUnidentified(hostUpper || 'HOST');
  return tr.sessLegacyOrigin;
}

function cleanClientSessionNote(raw) {
  if (typeof raw !== 'string') return '';
  const text = raw
    .replace(/[\p{Cc}]+/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
  return text ? Array.from(text).slice(0, 80).join('').trim() : '';
}

// A legacy or partial snapshot can list jobs, but only the server can supply turn_ids.
function singleJobRow(job) {
  return {
    thread_key: JSON.stringify([job.trajectory_id, job.id]),
    head_job_id: job.id,
    trajectory_id: job.trajectory_id,
    target: job.target,
    model: job.model,
    effort: job.effort,
    status: job.status,
    needs_attention: Boolean(job.recovery?.reasons?.length || isNeedsYouThread(job)),
    archived: Boolean(job.archived_at),
    worktree_name: job.worktree_name,
    worktree_status: job.worktree_status,
    needs_cleanup: job.needs_cleanup,
    prompt_preview: job.prompt_preview || '',
    latest_at: job.recovery?.latest_at || job.finished_at || job.started_at || '',
    turn_count: 1,
    waiting_approval: Boolean(
      job.waiting_approval_count || job.workflow_phase === 'waiting_approval'
    ),
    waiting_approval_count: job.waiting_approval_count || 0,
  };
}

function buildClientSessionTreeFallback(jobs, sessionTitles, currentSessionId, sessionNotes) {
  const list = Array.isArray(jobs) ? jobs : [];
  const sessionMap = new Map();
  const stats = { archived: 0 };
  const titles = sessionTitles && typeof sessionTitles === 'object' ? sessionTitles : {};
  const notes = sessionNotes && typeof sessionNotes === 'object' ? sessionNotes : {};

  for (const job of list) {
    const rc = job.root_caller && typeof job.root_caller === 'object' ? job.root_caller : null;
    const host = (rc && rc.host) || job.caller_host || null;
    const sid = (rc && rc.session_id) || job.caller_session_id || null;
    const snap = (rc && rc.title_snapshot) || job.caller_session_title || null;
    const key =
      host && sid
        ? `${host}:${sid}`
        : host === 'cli'
          ? '__cli__'
          : host
            ? `__unidentified:${host}__`
            : sid
              ? `unknown:${sid}`
              : '__legacy__';
    const kind =
      host && sid
        ? 'session'
        : host === 'cli'
          ? 'cli'
          : host
            ? 'unidentified'
            : sid
              ? 'session'
              : 'legacy';
    let sNode = sessionMap.get(key);
    if (!sNode) {
      const liveTitle = (sid && (titles[key] || titles[sid])) || snap || null;
      const localNote = cleanClientSessionNote(notes[key]);
      sNode = {
        key,
        kind,
        host,
        session_id: sid,
        title: localNote || liveTitle,
        original_title: liveTitle || null,
        note: localNote || null,
        title_source: localNote ? 'note' : 'none',
        is_current: Boolean(job.caller_match || (currentSessionId && sid === currentSessionId)),
        latest_at: '',
        threads: [],
      };
      sessionMap.set(key, sNode);
    }
    if (job.caller_match) sNode.is_current = true;
    const row = singleJobRow(job);
    if (row.latest_at > sNode.latest_at) sNode.latest_at = row.latest_at;
    if (row.archived) stats.archived += 1;
    sNode.threads.push(row);
  }

  const sessions = [...sessionMap.values()];
  for (const { threads } of sessions) {
    threads.sort((a, b) => String(b.latest_at || '').localeCompare(String(a.latest_at || '')));
  }
  sessions.sort((a, b) => {
    if (a.is_current !== b.is_current) return a.is_current ? -1 : 1;
    return String(b.latest_at || '').localeCompare(String(a.latest_at || ''));
  });
  return { sessions, stats };
}

function applySessionNotesToTree(tree, sessionNotes) {
  if (!tree || !Array.isArray(tree.sessions)) return tree;
  const notes = sessionNotes && typeof sessionNotes === 'object' ? sessionNotes : {};
  return {
    ...tree,
    sessions: tree.sessions.map((sess) => {
      if (sess && sess.note) return sess;
      const note = cleanClientSessionNote(notes[sess && sess.key]);
      if (!note) return sess;
      return {
        ...sess,
        original_title:
          sess.original_title !== undefined ? sess.original_title : sess.title || null,
        note,
        title: note,
        title_source: 'note',
      };
    }),
  };
}

function resolveSessionTree(board, fallbackJobs) {
  const notes = (board && board.session_notes) || {};
  // The server already groups sessions and threads; only a legacy payload lacks session_tree.
  if (board && board.session_tree && Array.isArray(board.session_tree.sessions)) {
    return applySessionNotesToTree(board.session_tree, notes);
  }
  const jobs = (board && Array.isArray(board.jobs) ? board.jobs : fallbackJobs) || [];
  return buildClientSessionTreeFallback(
    jobs,
    (board && (board.session_titles || board.host_sessions)) || {},
    (board && board.caller_session_id) || null,
    notes
  );
}

function findParentSessionTitleForJob(sessionTree, job, tr) {
  if (!job) return '';
  const list = (sessionTree && sessionTree.sessions) || [];
  for (const s of list) {
    for (const th of s.threads || []) {
      if (
        (!th.trajectory_id || !job.trajectory_id || th.trajectory_id === job.trajectory_id) &&
        (th.head_job_id === job.id ||
          th.head_job_id === boardJobKey(job) ||
          th.turn_ids?.includes(job.id) ||
          th.turn_ids?.includes(boardJobKey(job)))
      ) {
        return formatParentSessionTitle(s, tr);
      }
    }
  }
  if (job.root_caller && job.root_caller.title_snapshot) return job.root_caller.title_snapshot;
  if (job.caller_session_title) return job.caller_session_title;
  return tr.sessLegacyOrigin;
}

function isRemovedJob(job, change, trajectoryId) {
  const owner = job?._trajectory_id || job?.trajectory_id || trajectoryId;
  return change?.ids.has(job?.id) && (!owner || owner === change.trajectoryId);
}

// 保留服务端会话归属、备注和折叠键，不能把删掉的 head 继续用作操作目标。
function pruneSessionTree(tree, jobs) {
  if (!tree?.sessions) return buildClientSessionTreeFallback(jobs);
  const key = (trajectory, id) => JSON.stringify([trajectory, id]);
  const byId = new Map(jobs.map((job) => [key(job.trajectory_id, job.id), job]));
  const sessions = [];
  for (const session of tree.sessions) {
    const threads = [];
    for (const thread of session.threads) {
      const turns = thread.turn_ids?.length ? thread.turn_ids : [thread.head_job_id];
      const lookup = (id) => byId.get(key(thread.trajectory_id, id));
      const remaining = turns.map(lookup).filter(Boolean);
      if (remaining.length === turns.length && lookup(thread.head_job_id)) {
        threads.push(thread);
      } else {
        // A removed turn invalidates the old scope; never promote another job to head.
        threads.push(...remaining.map(singleJobRow));
      }
    }
    if (!threads.length) continue;
    let latest = '';
    for (const thread of threads) if (thread.latest_at > latest) latest = thread.latest_at;
    sessions.push({ ...session, latest_at: latest, threads });
  }
  return { ...tree, sessions };
}

function mergeBoardPage(board, previous) {
  if (!board.partial && !board.has_more) return board;
  const key = (job) => JSON.stringify([job.trajectory_id || board.trajectory_id, job.id]);
  const jobs = new Map((previous?.jobs || []).map((job) => [key(job), job]));
  for (const job of board.jobs) jobs.set(key(job), job);
  return { ...previous, ...board, jobs: [...jobs.values()], session_tree: null };
}

function omitRemovedJobs(board, changes, trajectoryId) {
  if (!board?.jobs || !changes.length) return board;
  const jobs = board.jobs.filter(
    (job) =>
      !changes.some((change) => isRemovedJob(job, change, trajectoryId || board.trajectory_id))
  );
  if (jobs.length === board.jobs.length) return board;
  return { ...board, jobs, session_tree: pruneSessionTree(resolveSessionTree(board), jobs) };
}
