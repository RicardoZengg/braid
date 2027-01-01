// Test-local projection of the `board.session_tree` shape the native board returns.
// The legacy `src/session-tree.mjs` module is retired; keep just enough of its shape to
// feed the Workbench UI from fake fixtures in unit tests.
import fs from 'node:fs';

function normalizeHostId(raw) {
  const normalized = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (!normalized) return null;
  const aliases = { antigravity: 'agy', 'claude-code': 'claude', 'grok-build': 'grok' };
  return aliases[normalized] || normalized;
}

function makeParentSessionKey(host, sessionId) {
  const h = normalizeHostId(host);
  const sid = typeof sessionId === 'string' ? sessionId.trim() : '';
  if (h && sid) return `${h}:${sid}`;
  if (h === 'cli') return '__cli__';
  if (h) return `__unidentified:${h}__`;
  if (sid) return `unknown:${sid}`;
  return '__legacy__';
}

export function normalizeSessionNote(raw) {
  if (raw === null || raw === undefined) return '';
  const text = String(raw)
    .replace(/[\p{Cc}]+/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
  if (!text) return '';
  return Array.from(text).slice(0, 80).join('').trim();
}

function classifyWorktreePath(rawPath) {
  const p = typeof rawPath === 'string' ? rawPath.trim() : '';
  if (!p) return 'unknown';
  if (p.startsWith('\\\\') || p.startsWith('//')) return 'unknown';
  try {
    return fs.existsSync(p) ? 'exists' : 'missing';
  } catch {
    return 'unknown';
  }
}

function resolveJobRootCaller(job) {
  const rc = job?.root_caller && typeof job.root_caller === 'object' ? job.root_caller : null;
  const host = normalizeHostId(rc?.host || job?.caller_host || null);
  const sessionId = String(rc?.session_id || job?.caller_session_id || '').trim() || null;
  const titleSnapshot =
    String(rc?.title_snapshot || job?.caller_session_title || '').trim() || null;
  return { host, sessionId, titleSnapshot };
}

function classifyParentSession(job, hostSessionsByKey, currentSessionId, currentHost) {
  const { host, sessionId, titleSnapshot } = resolveJobRootCaller(job);
  const key = makeParentSessionKey(host, sessionId);
  const curNormHost = normalizeHostId(currentHost);
  if (sessionId) {
    const hit = hostSessionsByKey?.[key] || null;
    const effectiveHost = host || normalizeHostId(hit?.host) || null;
    const effectiveKey = makeParentSessionKey(effectiveHost, sessionId);
    const title = hit?.title || titleSnapshot || null;
    const isCurrent =
      Boolean(job.caller_match) ||
      Boolean(
        currentSessionId &&
        sessionId === currentSessionId &&
        (!curNormHost || !effectiveHost || curNormHost === effectiveHost)
      );
    return {
      key: effectiveKey,
      kind: 'session',
      host: effectiveHost,
      session_id: sessionId,
      title,
      title_source: hit?.source || (titleSnapshot ? 'snapshot' : 'none'),
      is_current: isCurrent,
    };
  }
  if (host === 'cli') {
    return {
      key: '__cli__',
      kind: 'cli',
      host: 'cli',
      session_id: null,
      title: null,
      title_source: 'builtin',
      is_current: false,
    };
  }
  if (host) {
    return {
      key: `__unidentified:${host}__`,
      kind: 'unidentified',
      host,
      session_id: null,
      title: null,
      title_source: 'none',
      is_current: false,
    };
  }
  return {
    key: '__legacy__',
    kind: 'legacy',
    host: null,
    session_id: null,
    title: null,
    title_source: 'none',
    is_current: false,
  };
}

function threadNeedsAttention(head) {
  return (
    head.status === 'error' ||
    head.status === 'crashed' ||
    head.status === 'attention' ||
    head.workflow_phase === 'waiting_approval'
  );
}

function buildThreadRecord(threadKey, turns) {
  const ordered = [...turns].sort((a, b) =>
    String(a.started_at || '').localeCompare(String(b.started_at || ''))
  );
  const head = ordered[ordered.length - 1];
  const anyRunning = ordered.some((j) => j.status === 'running' || j.status === 'queued');
  const anyAttention =
    Boolean(head.recovery?.reasons.length) || (!anyRunning && threadNeedsAttention(head));
  const allArchived = ordered.every((j) => Boolean(j.archived_at));
  const latestAt = head.recovery?.latest_at || head.finished_at || head.started_at || '';
  const wtStatus =
    head.worktree_status || (head.worktree_name ? classifyWorktreePath(head.workspace_root) : null);
  const storedCleanup = typeof head.needs_cleanup === 'boolean' ? head.needs_cleanup : null;
  return {
    thread_key: threadKey,
    thread_id: head.thread_id || ordered[0].id,
    head_job_id: head.id,
    trajectory_id: head.trajectory_id,
    target: head.target,
    model: head.model || null,
    effort: head.effort || null,
    status: anyRunning ? 'running' : head.status,
    needs_attention: anyAttention,
    archived: allArchived,
    archived_at: allArchived ? head.archived_at : null,
    readonly: Boolean(head.readonly),
    worktree_name: head.worktree_name || null,
    worktree_status: wtStatus,
    needs_cleanup:
      storedCleanup !== null
        ? storedCleanup
        : Boolean(head.worktree_name && wtStatus === 'exists' && !anyRunning && !allArchived),
    prompt_preview: head.prompt_preview || ordered[0].prompt_preview || '',
    latest_at: latestAt,
    turn_count: ordered.length,
    turn_ids: ordered.map((j) => j.id),
    flow_id: head.flow_id || null,
    flow_child_count: head.flow_child_count || 0,
    workflow_phase: head.workflow_phase || null,
    waiting_approval: Boolean(
      head.waiting_approval_count || head.workflow_phase === 'waiting_approval'
    ),
    waiting_approval_count: head.waiting_approval_count || 0,
  };
}

function compareThreads(a, b) {
  const aRun = a.status === 'running' || a.waiting_approval ? 0 : 1;
  const bRun = b.status === 'running' || b.waiting_approval ? 0 : 1;
  if (aRun !== bRun) return aRun - bRun;
  return String(b.latest_at || '').localeCompare(String(a.latest_at || ''));
}

function compareSessions(a, b) {
  if (a.is_current !== b.is_current) return a.is_current ? -1 : 1;
  const aNamed = a.kind === 'session' ? 0 : a.kind === 'unidentified' ? 1 : 2;
  const bNamed = b.kind === 'session' ? 0 : b.kind === 'unidentified' ? 1 : 2;
  if (aNamed !== bNamed) return aNamed - bNamed;
  if (a.running_count > 0 !== b.running_count > 0) return a.running_count > 0 ? -1 : 1;
  return String(b.latest_at || '').localeCompare(String(a.latest_at || ''));
}

function summarizeSessionNode(node, stats) {
  const threads = [];
  let runningCount = 0;
  let activeCount = 0;
  let archivedCount = 0;
  for (const [tKey, turns] of node.threadBuckets.entries()) {
    const th = buildThreadRecord(tKey, turns);
    threads.push(th);
    if (th.status === 'running' || th.waiting_approval) runningCount += 1;
    if (th.archived) archivedCount += 1;
    else activeCount += 1;
    if (th.needs_attention && !th.archived) stats.attention += 1;
  }
  threads.sort(compareThreads);
  stats.running += runningCount;
  stats.active += activeCount;
  stats.archived += archivedCount;
  const localNote = normalizeSessionNote(node.note);
  return {
    key: node.key,
    kind: node.kind,
    host: node.host,
    session_id: node.session_id,
    title: localNote || node.title,
    title_source: localNote ? 'note' : node.title_source,
    original_title: node.original_title ?? null,
    note: localNote || null,
    is_current: node.is_current,
    latest_at: node.latest_at,
    running_count: runningCount,
    active_count: activeCount,
    archived_count: archivedCount,
    total_count: threads.length,
    threads,
  };
}

function conversationKey(job) {
  if (!job.conversation_id) return null;
  const { host, sessionId } = resolveJobRootCaller(job);
  return JSON.stringify([host, sessionId, job.target, job.conversation_id]);
}

function buildThreadComponents(allJobs) {
  const parent = new Map();
  const find = (x) => {
    let r = x;
    while (parent.get(r) !== r) r = parent.get(r);
    let cur = x;
    while (cur !== r) {
      const next = parent.get(cur);
      parent.set(cur, r);
      cur = next;
    }
    return r;
  };
  const union = (a, b) => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent.set(ra, rb);
  };
  const byId = new Set();
  const convLeader = new Map();
  const tidLeader = new Map();
  for (const j of allJobs) {
    if (!j?.id) continue;
    parent.set(j.id, j.id);
    byId.add(j.id);
  }
  const link = (field) => (j) => {
    const from = j[field];
    if (from && byId.has(from)) union(j.id, from);
  };
  const links = [link('continued_from'), link('handed_off_from'), link('restarted_from')];
  const leader = (map, key) => (j) => {
    const value = key(j);
    if (!value) return;
    const prev = map.get(value);
    if (prev) union(j.id, prev);
    else map.set(value, j.id);
  };
  const leaders = [leader(tidLeader, (j) => j.thread_id), leader(convLeader, conversationKey)];
  for (const j of allJobs) {
    if (!j?.id) continue;
    for (const fn of links) fn(j);
    for (const fn of leaders) fn(j);
  }
  return { byId, find };
}

function componentThreadKey(group) {
  const ordered = [...group].sort(
    (a, b) =>
      String(a.started_at || '').localeCompare(String(b.started_at || '')) ||
      String(a.id).localeCompare(String(b.id))
  );
  const withThread = ordered.find((job) => job.thread_id);
  if (withThread) return `tid:${withThread.thread_id}`;
  const withConv = ordered.find((job) => job.conversation_id && job.target);
  if (withConv) return `conv:${withConv.target}:${withConv.conversation_id}`;
  return `job:${ordered[0].id}`;
}

function buildThreadKeyResolver(allJobs) {
  const { byId, find } = buildThreadComponents(allJobs);
  const members = new Map();
  for (const job of allJobs) {
    if (!job?.id || !byId.has(job.id)) continue;
    const root = find(job.id);
    if (!members.has(root)) members.set(root, []);
    members.get(root).push(job);
  }
  const keys = new Map();
  for (const [root, group] of members) keys.set(root, componentThreadKey(group));
  return (job) => (job?.id && byId.has(job.id) ? keys.get(find(job.id)) : `job:${job?.id}`);
}

export function buildSessionTree(
  jobs,
  { hostSessionsByKey = {}, currentSessionId = null, currentHost = null, sessionNotes = {} } = {}
) {
  const list = Array.isArray(jobs) ? jobs : [];
  const sessionMap = new Map();
  const byTrajectory = new Map();
  for (const job of list) {
    if (!byTrajectory.has(job.trajectory_id)) byTrajectory.set(job.trajectory_id, []);
    byTrajectory.get(job.trajectory_id).push(job);
  }
  const resolvers = new Map();
  for (const [id, turns] of byTrajectory) resolvers.set(id, buildThreadKeyResolver(turns));
  const notes = sessionNotes && typeof sessionNotes === 'object' ? sessionNotes : {};

  for (const job of list) {
    const parent = classifyParentSession(job, hostSessionsByKey, currentSessionId, currentHost);
    let sNode = sessionMap.get(parent.key);
    if (!sNode) {
      sNode = { ...parent, latest_at: '', threadBuckets: new Map() };
      sessionMap.set(parent.key, sNode);
    }
    if (parent.is_current) sNode.is_current = true;
    if (!sNode.title && parent.title) {
      sNode.title = parent.title;
      sNode.title_source = parent.title_source;
    }
    const stamp = job.recovery?.latest_at || job.finished_at || job.started_at || '';
    if (stamp > sNode.latest_at) sNode.latest_at = stamp;

    const threadKeyOf = resolvers.get(job.trajectory_id);
    const tKey = job.trajectory_id
      ? JSON.stringify([job.trajectory_id, threadKeyOf(job)])
      : threadKeyOf(job);
    if (!sNode.threadBuckets.has(tKey)) sNode.threadBuckets.set(tKey, []);
    sNode.threadBuckets.get(tKey).push(job);
  }

  for (const node of sessionMap.values()) {
    const localNote = normalizeSessionNote(notes[node.key]);
    node.original_title = node.title || null;
    node.note = localNote || null;
    if (localNote) {
      node.title = localNote;
      node.title_source = 'note';
    }
  }

  const stats = { total: list.length, active: 0, archived: 0, running: 0, attention: 0 };
  const sessions = [...sessionMap.values()].map((node) => summarizeSessionNode(node, stats));
  sessions.sort(compareSessions);
  return { sessions, stats };
}
