/* Shared Parent-Session Tree Presentation Helpers (Workbench + Settings + Narrow Pane) */
function formatParentSessionTitle(sessionNode, tr) {
  if (!sessionNode) return tr.sessLegacyOrigin;
  if (sessionNode.kind === 'cli') return tr.sessCliOrigin;
  if (sessionNode.title) return sessionNode.title;
  const hostUpper = sessionNode.host ? String(sessionNode.host).toUpperCase() : '';
  if (sessionNode.kind === 'session') {
    const shortId = String(sessionNode.session_id || '').slice(0, 8) || '?';
    return tr.sessUnnamed(hostUpper, shortId);
  }
  if (sessionNode.kind === 'unidentified') return tr.sessUnidentified(hostUpper || 'HOST');
  return tr.sessLegacyOrigin;
}

function buildClientSessionTreeFallback(jobs, sessionTitles, currentSessionId) {
  const list = Array.isArray(jobs) ? jobs : [];
  const byId = new Map(list.map((j) => [j.id, j]));
  const sessionMap = new Map();
  const titles = sessionTitles && typeof sessionTitles === 'object' ? sessionTitles : {};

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
      sNode = {
        key,
        kind,
        host,
        session_id: sid,
        title: liveTitle,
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

  const stats = { total: list.length, active: 0, archived: 0, running: 0, attention: 0 };
  const sessions = [];
  for (const node of sessionMap.values()) {
    const threads = [];
    let runningCount = 0;
    let activeCount = 0;
    let archivedCount = 0;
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
      const waiting = Boolean(head.workflow_phase === 'waiting_approval');
      if (anyRun || waiting) runningCount += 1;
      if (allArch) archivedCount += 1;
      else activeCount += 1;
      if (anyErr && !allArch) stats.attention += 1;
      threads.push({
        thread_key: tKey,
        thread_id: head.thread_id || turns[0].id,
        head_job_id: head.id,
        target: head.target,
        model: head.model || null,
        effort: head.effort || null,
        status: anyRun ? 'running' : head.status,
        needs_attention: anyErr,
        archived: allArch,
        archived_at: allArch ? head.archived_at : null,
        readonly: Boolean(head.readonly),
        worktree_name: head.worktree_name || null,
        worktree_status: null,
        needs_cleanup: false,
        prompt_preview: head.prompt_preview || turns[0].prompt_preview || '',
        latest_at: head.finished_at || head.started_at || '',
        turn_count: turns.length,
        turn_ids: turns.map((j) => j.id),
        flow_id: head.flow_id || null,
        flow_child_count: head.flow_child_count || 0,
        workflow_phase: head.workflow_phase || null,
        waiting_approval: waiting,
      });
    }
    threads.sort((a, b) => String(b.latest_at || '').localeCompare(String(a.latest_at || '')));
    stats.running += runningCount;
    stats.active += activeCount;
    stats.archived += archivedCount;
    sessions.push({
      key: node.key,
      kind: node.kind,
      host: node.host,
      session_id: node.session_id,
      title: node.title,
      is_current: node.is_current,
      latest_at: node.latest_at,
      running_count: runningCount,
      active_count: activeCount,
      archived_count: archivedCount,
      total_count: threads.length,
      threads,
    });
  }
  sessions.sort((a, b) => {
    if (a.is_current !== b.is_current) return a.is_current ? -1 : 1;
    return String(b.latest_at || '').localeCompare(String(a.latest_at || ''));
  });
  return { sessions, stats };
}

function resolveSessionTree(board, fallbackJobs) {
  if (board && board.session_tree && Array.isArray(board.session_tree.sessions)) {
    return board.session_tree;
  }
  const jobs = (board && Array.isArray(board.jobs) ? board.jobs : fallbackJobs) || [];
  return buildClientSessionTreeFallback(
    jobs,
    (board && (board.session_titles || board.host_sessions)) || {},
    (board && board.caller_session_id) || null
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
