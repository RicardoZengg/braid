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

function buildClientSessionTreeFallback(jobs, sessionTitles, currentSessionId, sessionNotes) {
  const list = Array.isArray(jobs) ? jobs : [];
  const byId = new Map(list.map((j) => [j.id, j]));
  const sessionMap = new Map();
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
        buckets: new Map(),
      };
      sessionMap.set(key, sNode);
    }
    if (job.caller_match) sNode.is_current = true;
    const stamp = job.finished_at || job.started_at || '';
    if (stamp > sNode.latest_at) sNode.latest_at = stamp;

    let rootJob = job;
    const seen = new Set();
    while (rootJob && !seen.has(rootJob.id)) {
      seen.add(rootJob.id);
      const prevId = rootJob.continued_from || rootJob.restarted_from || rootJob.handed_off_from;
      if (prevId && byId.has(prevId)) {
        rootJob = byId.get(prevId);
        if (rootJob.thread_id) break;
        continue;
      }
      break;
    }
    const tKey = rootJob.thread_id
      ? `tid:${rootJob.thread_id}`
      : rootJob.conversation_id && rootJob.target
        ? `conv:${rootJob.target}:${rootJob.conversation_id}`
        : `job:${rootJob.id}`;
    if (!sNode.buckets.has(tKey)) sNode.buckets.set(tKey, []);
    sNode.buckets.get(tKey).push(job);
  }

  // Only the counters the UI reads are kept; the server tree carries the full set.
  const stats = { archived: 0 };
  const sessions = [];
  for (const node of sessionMap.values()) {
    const threads = [];
    for (const [tKey, turns] of node.buckets.entries()) {
      turns.sort((a, b) => String(a.started_at || '').localeCompare(String(b.started_at || '')));
      const head = turns[turns.length - 1];
      const anyRun = turns.some((j) => j.status === 'running' || j.status === 'queued');
      const anyErr =
        !anyRun &&
        (head.status === 'error' ||
          head.status === 'crashed' ||
          head.status === 'attention' ||
          head.workflow_phase === 'waiting_approval');
      const allArch = turns.every((j) => Boolean(j.archived_at));
      const waiting = Boolean(
        head.waiting_approval_count || head.workflow_phase === 'waiting_approval'
      );
      if (allArch) stats.archived += 1;
      threads.push({
        thread_key: tKey,
        head_job_id: head.id,
        target: head.target,
        model: head.model || null,
        effort: head.effort || null,
        status: anyRun ? 'running' : head.status,
        needs_attention: anyErr,
        archived: allArch,
        worktree_name: head.worktree_name || null,
        worktree_status: head.worktree_status ?? null,
        needs_cleanup: head.needs_cleanup ?? null,
        prompt_preview: head.prompt_preview || turns[0].prompt_preview || '',
        latest_at: head.finished_at || head.started_at || '',
        turn_count: turns.length,
        turn_ids: turns.map((j) => j.id),
        waiting_approval: waiting,
        waiting_approval_count: head.waiting_approval_count || 0,
      });
    }
    threads.sort((a, b) => String(b.latest_at || '').localeCompare(String(a.latest_at || '')));
    sessions.push({
      key: node.key,
      kind: node.kind,
      host: node.host,
      session_id: node.session_id,
      title: node.title,
      original_title: node.original_title || null,
      note: node.note || null,
      title_source: node.title_source || 'none',
      is_current: node.is_current,
      latest_at: node.latest_at,
      threads,
    });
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
        th.head_job_id === job.id ||
        (Array.isArray(th.turn_ids) && th.turn_ids.includes(job.id))
      ) {
        return formatParentSessionTitle(s, tr);
      }
    }
  }
  if (job.root_caller && job.root_caller.title_snapshot) return job.root_caller.title_snapshot;
  if (job.caller_session_title) return job.caller_session_title;
  return tr.sessLegacyOrigin;
}
