/* Shared board/workbench helpers: prefs, formatting, DOM utilities and thread filters. */
function applyBraidAppearance(palette, themeMode, extraNode) {
  const pal = BRAID_PALETTES.some((p) => p.id === palette) ? palette : 'claude';
  const mode = themeMode === 'light' || themeMode === 'dark' ? themeMode : 'system';
  try {
    localStorage.setItem(PALETTE_STORAGE_KEY, pal);
    localStorage.setItem(THEME_STORAGE_KEY, mode);
  } catch {}
  patchSharedUi({ palette: pal, themeMode: mode });
  const node = document.documentElement || extraNode;
  if (!node?.dataset) return;
  node.dataset.braidPalette = pal;
  node.dataset.braidMode = mode;
  syncBraidTheme();
}

function syncBraidTheme() {
  const data = document.documentElement?.dataset;
  if (!data) return;
  const system = globalThis.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  data.braidTheme = data.braidMode === 'system' ? data.braidHostTheme || system : data.braidMode;
}

function watchBraidTheme(host, onChange) {
  const notify = () => {
    if (typeof onChange === 'function') onChange();
  };
  const onMedia = () => {
    syncBraidTheme();
    notify();
  };
  const media = globalThis.matchMedia?.('(prefers-color-scheme: dark)');
  media?.addEventListener?.('change', onMedia);
  let bodyObs;
  if (host === 'dsh' && globalThis.MutationObserver && document.body) {
    const update = (silent) => {
      document.documentElement.dataset.braidHostTheme = document.body.hasAttribute(
        'data-ds-dark-theme'
      )
        ? 'dark'
        : 'light';
      syncBraidTheme();
      if (!silent) notify();
    };
    bodyObs = new globalThis.MutationObserver(() => update(false));
    bodyObs.observe(document.body, { attributeFilter: ['data-ds-dark-theme'] });
    update(true);
  }
  let rootObs;
  if (typeof onChange === 'function' && globalThis.MutationObserver && document.documentElement) {
    rootObs = new globalThis.MutationObserver(notify);
    rootObs.observe(document.documentElement, { attributeFilter: ['data-braid-theme'] });
  }
  return () => {
    media?.removeEventListener?.('change', onMedia);
    bodyObs?.disconnect();
    rootObs?.disconnect();
  };
}

function applyBoardPrefs(state, ui) {
  if (!ui) return;
  const themeChanged = Boolean(ui.theme && ui.theme !== state.uiPrefs.theme);
  const paletteChanged = Boolean(ui.palette && ui.palette !== state.uiPrefs.palette);
  if (themeChanged || paletteChanged) {
    if (ui.theme) state.themeMode = ui.theme;
    if (ui.palette) state.palette = ui.palette;
    applyBraidAppearance(
      state.palette || readSavedPalette(),
      state.themeMode || readSavedThemeMode()
    );
  }
  Object.assign(state.uiPrefs, ui);
}

// UI prefs (config.ui) load on first Settings open, never during the sidebar's first paint.
function loadUiPrefsOnce(state, adapter, onApplied) {
  if (state.uiPrefsRequested || !adapter || typeof adapter.getSettings !== 'function') return;
  state.uiPrefsRequested = true;
  void adapter
    .getSettings({ includeTargets: false })
    .then((res) => {
      if (state.destroyed || !res || !res.ok || !res.config || !res.config.ui) return;
      state.uiPrefs = Object.assign({}, state.uiPrefs, res.config.ui);
      if (typeof onApplied === 'function') onApplied(res.config.ui);
    })
    .catch(() => {});
}

function formatClockDuration(ms) {
  const s = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return `${m}:${String(rem).padStart(2, '0')}`;
}

function formatTimeTag(isoStr, t) {
  if (!isoStr) return '';
  const ms = Date.parse(isoStr);
  if (!Number.isFinite(ms)) return '';
  const now = new Date();
  const d = new Date(ms);
  const diffSec = Math.floor((now.getTime() - ms) / 1000);
  if (diffSec >= 0 && diffSec < 60) return t.justNow;
  if (diffSec >= 60 && diffSec < 3600) return t.minsAgo(Math.floor(diffSec / 60));
  const pad = (n) => String(n).padStart(2, '0');
  const hm = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  if (sameDay) return t.todayAt(hm);
  const yest = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
  const isYest =
    d.getFullYear() === yest.getFullYear() &&
    d.getMonth() === yest.getMonth() &&
    d.getDate() === yest.getDate();
  if (isYest) return t.yesterdayAt(hm);
  if (d.getFullYear() === now.getFullYear()) {
    return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${hm}`;
  }
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function shortModelLabel(model, effort) {
  const base = String(model || '').trim();
  if (!base) return effort ? `default · ${effort}` : 'default';
  // `magpie/workbuddy-ai/deepseek-v4.1-flash`: the namespace would eat the whole crumb and clip
  // the model name plus its effort, so only the leaf after the last `/` is shown.
  const compact = base
    .slice(base.lastIndexOf('/') + 1)
    .replace(/^gemini-/, '')
    .replace(/^deepseek-/, '')
    .replace(/^claude-/, '')
    .replace(/^gpt-/, '')
    .replace(/^grok-/, '');
  if (effort && !compact.endsWith(`-${effort}`)) return `${compact} · ${effort}`;
  return compact;
}

function focusSafe(node) {
  if (node && typeof node.focus === 'function') node.focus();
}

function restoreFocusSafely(trigger, fallback) {
  if (
    trigger?.focus &&
    trigger.isConnected !== false &&
    !trigger.disabled &&
    !trigger.closest?.('[inert]') &&
    trigger.getClientRects?.().length !== 0
  ) {
    trigger.focus();
    return;
  }
  if (typeof fallback === 'function') fallback();
}

// Shell-safe inside a double-quoted argument: escape \ " $ ` and fold newlines.
function shellQuotePrompt(value) {
  return String(value == null ? '' : value)
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\$/g, '\\$')
    .replace(/`/g, '\\`')
    .replace(/\s*\r?\n\s*/g, ' ');
}

// Old/mocked board payloads still carry raw Markdown: never paint it into a compact card.
function cleanCardPreviewText(raw) {
  if (raw === undefined || raw === null) return '';
  return String(raw)
    .replace(/<!--[\s\S]*?(?:-->|$)/gu, ' ')
    .replace(/^[ \t]*status\s*:[^\n]*$/gimu, ' ')
    .replace(/^[ \t]*(?:```+|~~~+)[^\n]*$/gmu, ' ')
    .replace(/\[([^\]]+)\]\([^)]*\)/gu, '$1')
    .replace(/`([^`\n]*)`/gu, '$1')
    .replace(/`/gu, '')
    .replace(/\*\*(.+?)\*\*/gu, '$1')
    .replace(/__(.+?)__/gu, '$1')
    .replace(/^[ \t]*(?:>\s*)+/gmu, '')
    .replace(/^[ \t]*#{1,6}\s+/gmu, '')
    .replace(/^[ \t]*(?:[-*•]\s+|\d+[.)]\s+)(?:\[[ xX]\]\s+)?/gmu, '')
    .replace(/\s+/gu, ' ')
    .trim();
}

// Re-rendering mid-composition destroys the input and kills the IME candidate window.
function bindImeInput(node, handler) {
  let composing = false;
  node.addEventListener('compositionstart', () => {
    composing = true;
  });
  node.addEventListener('compositionend', (ev) => {
    composing = false;
    handler(ev);
  });
  node.addEventListener('input', (ev) => {
    if (!composing) handler(ev);
  });
}

// A hidden container (`display:none`) still polls and holds an SSE stream unless it is watched.
function createVisibilityMonitor(container, onChange) {
  let visible = true;
  let intersecting = true;
  let destroyed = false;
  const read = () => {
    if (destroyed) return false;
    if (!intersecting) return false;
    if (typeof document !== 'undefined' && document.hidden === true) return false;
    if (!container) return true;
    if ('isConnected' in container && !container.isConnected) return false;
    if (typeof container.getClientRects === 'function' && container.getClientRects().length === 0) {
      return false;
    }
    return true;
  };
  // Start from the real state: a board mounted into a hidden tab must not fetch,
  // and the first visibilitychange must still fire onChange.
  visible = read();
  const apply = () => {
    if (destroyed) return;
    const next = read();
    if (next === visible) return;
    visible = next;
    if (typeof onChange === 'function') onChange(next);
  };
  const onDoc = () => apply();
  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    document.addEventListener('visibilitychange', onDoc);
  }
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('resize', onDoc);
    window.addEventListener('focus', onDoc);
  }
  let observer = null;
  if (typeof IntersectionObserver === 'function' && container) {
    observer = new IntersectionObserver(
      (entries) => {
        // A scrolled-away / `content-visibility` container reports no intersection at all.
        const last = entries[entries.length - 1];
        if (last) intersecting = last.isIntersecting !== false;
        apply();
      },
      { threshold: 0 }
    );
    observer.observe(container);
  }
  return {
    isVisible: read,
    apply,
    destroy() {
      if (destroyed) return;
      destroyed = true;
      if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
        document.removeEventListener('visibilitychange', onDoc);
      }
      if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
        window.removeEventListener('resize', onDoc);
        window.removeEventListener('focus', onDoc);
      }
      if (observer) {
        try {
          observer.disconnect();
        } catch {}
      }
    },
  };
}

// VS Code-style trailing throttler: at most one run in flight plus one coalesced trailing run.
function createRefreshThrottler(fn, options) {
  const minIntervalMs = Math.max(0, Number(options && options.minIntervalMs) || 0);
  const leadingDelayMs = Math.max(0, Number(options && options.leadingDelayMs) || 0);
  let timer = null;
  let pending = false;
  let running = false;
  let canceled = false;
  let lastRunAt = 0;

  function clearTimer() {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  }

  function waitForNextRun() {
    if (!lastRunAt) return leadingDelayMs;
    if (minIntervalMs <= 0) return 0;
    return Math.max(0, lastRunAt + minIntervalMs - Date.now());
  }

  function schedule(delay) {
    if (canceled || timer !== null || running) return;
    timer = setTimeout(
      () => {
        timer = null;
        execute();
      },
      Math.max(0, delay)
    );
  }

  function finish() {
    running = false;
    if (canceled) return;
    if (pending) {
      pending = false;
      schedule(waitForNextRun());
    }
  }

  function execute() {
    if (canceled || running) return;
    running = true;
    pending = false;
    lastRunAt = Date.now();
    let result;
    try {
      result = fn();
    } catch (error) {
      finish();
      throw error;
    }
    if (result && typeof result.then === 'function') {
      result.then(finish, finish);
    } else {
      finish();
    }
  }

  return {
    trigger() {
      if (canceled) return;
      if (running) {
        pending = true;
        return;
      }
      if (timer !== null) return;
      schedule(waitForNextRun());
    },
    clear() {
      pending = false;
      lastRunAt = 0;
      clearTimer();
    },
    cancel() {
      canceled = true;
      pending = false;
      lastRunAt = 0;
      clearTimer();
    },
    isPending() {
      return Boolean(timer !== null || running || pending);
    },
  };
}

function setStyleProp(node, prop, val) {
  if (!node || !node.style) return;
  if (typeof node.style.setProperty === 'function') node.style.setProperty(prop, val);
  else node.style[prop] = val;
}

function setNodeAttr(node, name, value) {
  if (!node || !name) return;
  if (value !== null && value !== undefined) {
    node.setAttribute(name, String(value));
    return;
  }
  if (typeof node.removeAttribute === 'function') {
    node.removeAttribute(name);
    return;
  }
  if (node.attributes) delete node.attributes[name];
  if (node.dataset && name.startsWith('data-')) {
    const key = name.slice(5).replace(/-([a-z])/gu, (_match, ch) => ch.toUpperCase());
    delete node.dataset[key];
  }
}

function setActionAttr(node, action) {
  setNodeAttr(node, 'data-action', action || null);
}

function effortFillRatio(idx, count, isInherit) {
  if (isInherit || count <= 0) return 0;
  if (count === 1) return 1;
  const clamped = Math.min(Math.max(0, idx), count - 1);
  return Number((clamped / (count - 1)).toFixed(4));
}

function formatEffortLabel(effort) {
  const raw = String(effort || '').trim();
  if (!raw) return '';
  if (raw.toLowerCase() === 'xhigh') return 'Extra High';
  return raw.charAt(0).toUpperCase() + raw.slice(1);
}

function formatPickerModelLabel(model) {
  const id = String((model && model.id) || '').trim();
  const label = String((model && model.label) || '').trim();
  if (label && label !== id) return label;
  if (id.includes('/')) {
    const parts = id.split('/').filter(Boolean);
    if (parts.length > 1) return parts[parts.length - 1];
  }
  return id;
}

function formatWorkspaceLabel(raw) {
  const s = String(raw || '').trim();
  if (!s) return 'Active workspace';
  const sep = s.includes('\\') && !s.includes('/') ? '\\' : '/';
  const parts = s
    .replace(/[/\\]+$/u, '')
    .split(/[/\\]/u)
    .filter(Boolean);
  if (parts.length <= 2) return s;
  return `…${sep}${parts.slice(-2).join(sep)}`;
}

function formatShortFilePath(rawPath, workspace) {
  const norm = String(rawPath || '').replaceAll('\\', '/');
  if (!norm) return '';
  const ws = String(workspace || '')
    .replaceAll('\\', '/')
    .replace(/\/+$/u, '');
  if (ws && norm.toLowerCase().startsWith(`${ws.toLowerCase()}/`)) {
    return norm.slice(ws.length + 1);
  }
  const parts = norm.split('/').filter(Boolean);
  if (parts.length <= 3) return parts.join('/');
  return parts.slice(-3).join('/');
}

function formatActivityItem(act) {
  if (!act) return '';
  if (typeof act === 'string') return act.trim();
  const tool = String(act.tool || act.kind || act.label || 'step').trim();
  let detail = '';
  const rawPreview = act.input_preview || act.detail || '';
  if (typeof rawPreview === 'string' && rawPreview.trim()) {
    const trimmed = rawPreview.trim();
    if (trimmed.startsWith('{')) {
      try {
        const parsed = JSON.parse(trimmed);
        const candidate =
          parsed.Path ||
          parsed.path ||
          parsed.file_path ||
          parsed.filePath ||
          parsed.target_file ||
          parsed.CommandLine ||
          parsed.command ||
          parsed.query ||
          '';
        if (typeof candidate === 'string' && candidate.trim()) {
          const parts = candidate.trim().split(/[/\\]/);
          detail = parts[parts.length - 1] || candidate.trim();
        }
      } catch {
        /* ignore */
      }
    }
    if (!detail) detail = trimmed.slice(0, 42);
  }
  return detail ? `${tool}: ${detail.slice(0, 42)}` : tool;
}

function collapseActivities(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const act of list) {
    const label = formatActivityItem(act);
    if (!label) continue;
    const prev = out[out.length - 1];
    if (prev && prev.label === label) prev.count += 1;
    else out.push({ label, count: 1 });
  }
  return out.reverse();
}

function isLongBlock(text, maxLines, maxChars) {
  if (!text) return false;
  return text.split(/\r?\n/u).length > maxLines || text.length > maxChars;
}

const HOST_DISPLAY_NAMES = {
  dsh: 'DSH',
  agy: 'Antigravity',
  codex: 'Codex',
  claude: 'Claude',
  grok: 'Grok',
};

function formatDelegatorLabel(job, tr) {
  const hostId = String((job && job.caller_host) || '').toLowerCase();
  const hostName = HOST_DISPLAY_NAMES[hostId] || (job && job.caller_host) || '';
  if (hostName && job && job.caller_match) {
    return tr.delegatorFrom(`${hostName} · ${tr.thisSession}`);
  }
  if (hostName) return tr.delegatorFrom(hostName);
  if (job && job.caller_match) return tr.delegatorFrom(tr.thisSession);
  return tr.delegatorDefault;
}

function defaultEnabledAgents() {
  const map = {};
  for (const id of AGENT_IDS) map[id] = true;
  return map;
}

function showSecondaryAgentsEnabled(uiPrefs) {
  return Boolean(uiPrefs && uiPrefs.showSecondaryAgents === true);
}

function visibleAgentIds(uiPrefs, order = AGENT_IDS, preferred = uiPrefs?.agentOrder) {
  const ids = mergeDisplayOrder(preferred, order);
  return showSecondaryAgentsEnabled(uiPrefs)
    ? ids.slice()
    : ids.filter((id) => PRIMARY_AGENT_IDS.includes(id));
}

function collapseThreadedJobs(jobs, groupThreads, expandedThreadRoots) {
  if (!groupThreads || !Array.isArray(jobs) || jobs.length < 2) return jobs;
  const key = (job, id) => JSON.stringify([job.trajectory_id, id]);
  const byId = new Map(jobs.map((j) => [key(j, j.id), j]));
  const superseded = new Set();
  for (const job of jobs) {
    const parentId = job.continued_from || job.restarted_from || null;
    if (parentId && byId.has(key(job, parentId))) superseded.add(key(job, parentId));
  }
  if (superseded.size === 0) return jobs;
  const rootOf = (job) => {
    let cur = job;
    const seen = new Set();
    while (cur && (cur.continued_from || cur.restarted_from)) {
      const pId = cur.continued_from || cur.restarted_from;
      if (!byId.has(key(job, pId)) || seen.has(pId)) break;
      seen.add(pId);
      cur = byId.get(key(job, pId));
    }
    return cur ? cur.id : job.id;
  };
  return jobs.filter((job) => {
    if (!superseded.has(key(job, job.id))) return true;
    return Boolean(expandedThreadRoots && expandedThreadRoots.has(rootOf(job)));
  });
}

// One status → tone mapping for the board rows, the workbench dots and the inspector pills.
function statusTone(status, fallback = 'is-done') {
  const key = String(status || '').toLowerCase();
  if (key === 'running' || key === 'queued') return 'is-running';
  if (key === 'attention') return 'is-attention';
  if (key === 'error' || key === 'crashed') return 'is-error';
  if (key === 'canceled' || key === 'cancelled') return 'is-canceled';
  return key === 'done' ? 'is-done' : fallback;
}

function formatJobModelTag(job) {
  return shortModelLabel(job && job.model, job && job.effort);
}

// The agents a failed job can be retried or handed off to, minus its own target.
function enabledAgentAlternatives(targetId, enabledAgents, uiPrefs) {
  const enabled = enabledAgents || {};
  return visibleAgentIds(uiPrefs).filter((id) => id !== targetId && enabled[id] !== false);
}

function isNeedsYouThread(thread) {
  if (!thread || thread.archived) return false;
  const s = String(thread.status || '');
  return Boolean(
    thread.waiting_approval ||
    thread.needs_attention ||
    s === 'error' ||
    s === 'crashed' ||
    s === 'attention'
  );
}

function threadBucket(thread) {
  if (thread.archived) return 'ledger';
  if (isNeedsYouThread(thread)) return 'needs_you';
  return isLiveRunning(thread.status) ? 'tasks' : 'completed';
}

function normalizeSearchQuery(query) {
  if (query === undefined || query === null) return '';
  const text = String(query).trim();
  if (!text) return '';
  return text.toLowerCase();
}

function normalizeSearchText(parts) {
  let out = '';
  for (const part of parts || []) {
    if (part === undefined || part === null || part === '') continue;
    const text = String(part);
    if (!text) continue;
    out = out ? `${out} ${text}` : text;
  }
  return out.toLowerCase();
}

function sameSearchSignature(left, right) {
  if (left === right) return true;
  if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
  for (let i = 0; i < left.length; i += 1) {
    if (left[i] !== right[i]) return false;
  }
  return true;
}

// Bounded pre-normalized haystack cache; key-field signature invalidation avoids rebuilding
// concatenated lowercase text on every keystroke or refresh.
function createSearchIndexCache(maxEntries) {
  const limit = Number(maxEntries) > 0 ? Number(maxEntries) : 1000;
  const store = new Map();
  return {
    lookup(key, parts) {
      const source = Array.isArray(parts) ? parts : [];
      if (key === undefined || key === null || key === '') return normalizeSearchText(source);
      const hit = store.get(key);
      if (hit && sameSearchSignature(hit.parts, source)) return hit.haystack;
      const haystack = normalizeSearchText(source);
      store.delete(key);
      store.set(key, { parts: source.slice(), haystack });
      while (store.size > limit) store.delete(store.keys().next().value);
      return haystack;
    },
    clear() {
      store.clear();
    },
    get size() {
      return store.size;
    },
  };
}

function jobSearchParts(job, extraParts) {
  const parts = [job && job.id, job && job.target, job && job.model, job && job.prompt_preview];
  if (Array.isArray(extraParts)) parts.push(...extraParts);
  return parts;
}

function threadPassesStatusFilter(thread, filter) {
  const status = String(thread.status || '');
  if (
    filter === 'running' &&
    status !== 'running' &&
    status !== 'queued' &&
    !thread.waiting_approval
  ) {
    return false;
  }
  if (
    filter === 'attention' &&
    !thread.needs_attention &&
    status !== 'error' &&
    status !== 'crashed' &&
    status !== 'attention'
  ) {
    return false;
  }
  if (filter === 'done' && status !== 'done' && status !== 'canceled') return false;
  return true;
}

function buildThreadSearchHaystack(thread, sessionTitle) {
  const parts = [
    thread.head_job_id,
    thread.target,
    thread.model,
    thread.effort,
    thread.prompt_preview,
    thread.worktree_name,
    thread.worktree_status,
    thread.ws_label,
    thread.workspace_root,
    thread._workspace_root,
  ];
  if (Array.isArray(sessionTitle)) parts.push(...sessionTitle);
  else if (typeof sessionTitle === 'string') parts.push(sessionTitle);
  else if (sessionTitle && typeof sessionTitle === 'object' && Array.isArray(sessionTitle.parts)) {
    parts.push(...sessionTitle.parts);
  }
  return normalizeSearchText(parts);
}

function threadMatchesFilter(thread, filter, query, sessionTitle, precomputedHay) {
  if (!threadPassesStatusFilter(thread, filter)) return false;
  const q = normalizeSearchQuery(query);
  if (!q) return true;
  const hay =
    typeof precomputedHay === 'string'
      ? precomputedHay
      : buildThreadSearchHaystack(thread, sessionTitle);
  return hay.includes(q);
}

function threadMatchesQuery(thread, filter, normalizedQuery, haystack) {
  if (!normalizedQuery) return threadMatchesFilter(thread, filter, '', null, '');
  if (!threadPassesStatusFilter(thread, filter)) return false;
  return typeof haystack === 'string' ? haystack.includes(normalizedQuery) : false;
}

function threadSearchParts(thread, session, title, jobsById) {
  const parts = [
    title,
    session && session.ws_label,
    session && session.workspace,
    session && session.project_name,
    session && session.title,
    session && session.session_id,
    session && session.host,
    thread && thread.head_job_id,
    thread && thread.target,
    thread && thread.model,
    thread && thread.prompt_preview,
    thread && thread.workspace_root,
    thread && thread._workspace_root,
  ];
  const turnIds =
    thread && Array.isArray(thread.turn_ids) && thread.turn_ids.length
      ? thread.turn_ids
      : thread && thread.head_job_id
        ? [thread.head_job_id]
        : [];
  if (thread && Array.isArray(thread.turn_ids)) parts.push(...thread.turn_ids);
  for (const id of turnIds) {
    const job = jobsById && typeof jobsById.get === 'function' ? jobsById.get(id) : null;
    if (!job) continue;
    parts.push(
      job.id,
      job.target,
      job.model,
      job.effort,
      job.prompt_preview,
      job.caller_session_title,
      job.workspace_root,
      job._workspace_root,
      job.cwd
    );
  }
  return parts;
}
