/* global window, document, fetch, URLSearchParams, AbortSignal */
(function () {
  const rawSearch = String(window.location.search || '');
  const normalizedSearch = rawSearch.startsWith('?')
    ? `?${rawSearch.slice(1).replace(/\?/g, '&')}`
    : rawSearch;
  const params = new URLSearchParams(normalizedSearch);
  // Only a reload of the cleaned launch entry can reuse this tab's credential.
  const authKey = 'braid.sidecarToken';
  let token = params.get('token') || '';
  if (token && window.history && typeof window.history.replaceState === 'function') {
    try {
      const cleanParams = new URLSearchParams(normalizedSearch);
      cleanParams.delete('token');
      const qs = cleanParams.toString();
      const nextUrl = `${window.location.pathname}${qs ? `?${qs}` : ''}${window.location.hash || ''}`;
      window.history.replaceState({ ...window.history.state, braidSidecar: true }, '', nextUrl);
      window.sessionStorage.setItem(authKey, token);
    } catch {}
  } else if (!params.has('token') && window.history?.state?.braidSidecar) {
    try {
      token = window.sessionStorage.getItem(authKey) || '';
    } catch {}
  }
  const initialConversationId = params.get('conversationId') || null;
  let currentWorkspace = params.get('workspace') || '';
  let currentConversationId = initialConversationId;
  const listeners = new Set();
  // 仅限当前页面/访问范围；URL 包含工作区或轨迹与宿主会话。
  const boards = new Map();
  window.addEventListener('pagehide', () => boards.clear());

  function parseCssColorLuminance(rawColor) {
    const c = String(rawColor || '').trim();
    const hexMatch = /^#([0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i.exec(c);
    if (hexMatch) {
      const hex = hexMatch[1];
      const full =
        hex.length === 3
          ? hex
              .split('')
              .map((ch) => ch + ch)
              .join('')
          : hex.slice(0, 6);
      const r = parseInt(full.slice(0, 2), 16);
      const g = parseInt(full.slice(2, 4), 16);
      const b = parseInt(full.slice(4, 6), 16);
      return (0.299 * r + 0.587 * g + 0.114 * b) / 255;
    }
    const rgbMatch = /^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i.exec(c);
    if (rgbMatch) {
      const r = Number(rgbMatch[1]);
      const g = Number(rgbMatch[2]);
      const b = Number(rgbMatch[3]);
      return (0.299 * r + 0.587 * g + 0.114 * b) / 255;
    }
    return null;
  }

  function applyThemeVariables(cssVariables) {
    if (!cssVariables || typeof cssVariables !== 'object') return;
    for (const [key, value] of Object.entries(cssVariables)) {
      if (typeof key === 'string' && key.startsWith('--') && typeof value === 'string') {
        document.documentElement.style.setProperty(key, value);
      }
    }
    const bgSample =
      cssVariables['--background'] ||
      cssVariables['--editor-background'] ||
      cssVariables['--vscode-editor-background'] ||
      cssVariables['--vscode-sideBar-background'] ||
      '';
    const lum = parseCssColorLuminance(bgSample);
    if (lum !== null) {
      // Remember the host's polarity so `theme=system` can fall back to it instead of erasing it.
      const hostTheme = lum < 0.5 ? 'dark' : 'light';
      document.documentElement.dataset.braidHostTheme = hostTheme;
      const explicit = document.documentElement.dataset.braidMode;
      if (explicit !== 'light' && explicit !== 'dark') {
        document.documentElement.dataset.braidTheme = hostTheme;
      }
    }
  }

  function notifySubscribers() {
    for (const fn of listeners) {
      try {
        fn({ workspaceLabel: currentWorkspace, sessionId: currentConversationId });
      } catch {
        /* ignore subscriber errors */
      }
    }
  }

  window.addEventListener('message', (event) => {
    const data = event && event.data;
    if (!data || typeof data !== 'object') return;
    if (data.type === 'theme-change') {
      applyThemeVariables(data.payload && data.payload.cssVariables);
      return;
    }
    if (data.type === 'workspace-change') {
      const uris = data.payload && data.payload.workspaceUris;
      const nextWorkspace = Array.isArray(uris) && uris.length > 0 ? String(uris[0] || '') : '';
      const nextConv =
        data.payload?.conversationId === undefined
          ? currentConversationId
          : data.payload.conversationId || null;
      if (nextWorkspace !== currentWorkspace || nextConv !== currentConversationId) {
        boards.clear();
        currentWorkspace = nextWorkspace;
        currentConversationId = nextConv;
        notifySubscribers();
      }
    }
  });

  function buildHeaders(extra) {
    const headers = Object.assign({}, extra || {});
    if (token) headers['X-Sidecar-Token'] = token;
    return headers;
  }

  const FETCH_TIMEOUT_MS = 15_000;
  const SSE_READY_TIMEOUT_MS = 4_000;
  const sseClientId = `agy-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

  async function fetchJson(url, options, retry = false, steer = false, timeout = FETCH_TIMEOUT_MS) {
    const board = url.startsWith('/api/board?');
    let slot;
    if (board) {
      slot = retry ? {} : { ...boards.get(url) };
      boards.delete(url);
      boards.set(url, slot);
      if (boards.size > 32) boards.delete(boards.keys().next().value);
      if (slot.etag && slot.data) options.headers['If-None-Match'] = slot.etag;
    }
    const reqOpts = Object.assign({}, options || {});
    if (
      !reqOpts.signal &&
      typeof AbortSignal !== 'undefined' &&
      typeof AbortSignal.timeout === 'function'
    ) {
      reqOpts.signal = AbortSignal.timeout(timeout);
    }
    const res = await fetch(url, reqOpts);
    if (board && res.status === 304) {
      const current = boards.get(url);
      if (current?.data) return current.data;
      if (current && current !== slot) throw new Error('Board request superseded');
      if (!retry) return fetchJson(url, { headers: buildHeaders() }, true);
      throw new Error('HTTP 304 without board snapshot');
    }
    let data;
    try {
      data = await res.json();
    } catch {
      data = null;
    }
    if (!res.ok) {
      if (res.status === 401 && token) {
        try {
          if (window.sessionStorage.getItem(authKey) === token)
            window.sessionStorage.removeItem(authKey);
        } catch {}
      }
      const msg = (data && (data.error || data.message)) || `HTTP ${res.status}`;
      if (steer && [403, 409].includes(res.status) && data?.reason) return data;
      if (res.status === 404 && Array.isArray(data?.not_found)) return data;
      const err = new Error(msg);
      err.status = res.status;
      // 409 dirty worktree: keep the counts so the caller can offer a forced retry.
      if (data && typeof data === 'object' && data.dirty) {
        err.dirty = true;
        err.dirty_count = data.dirty_count || 0;
      }
      if (data && typeof data === 'object' && Array.isArray(data.active_jobs)) {
        err.active_jobs = data.active_jobs;
      }
      throw err;
    }
    if (board && boards.get(url) === slot) {
      const etag = res.headers?.get('etag');
      if (etag && data?.ok && Array.isArray(data.jobs)) Object.assign(slot, { etag, data });
      else boards.delete(url);
    }
    return data || {};
  }

  const POST_ENDPOINTS = {
    cancel: '/api/cancel',
    delete: '/api/delete',
    'trajectory:delete': '/api/trajectory/delete',
    archive: '/api/archive',
    continue: '/api/continue',
    restart: '/api/restart',
    handoff: '/api/handoff',
    'worktree:cleanup': '/api/worktree/cleanup',
    config: '/api/config',
    'settings:patch': '/api/settings',
    'open-config': '/api/open-config',
  };

  function buildScopeQuery(payload, isGlobal) {
    const q = new URLSearchParams();
    if (payload && payload.trajectoryId) q.set('trajectoryId', payload.trajectoryId);
    else if (currentWorkspace) q.set('workspace', currentWorkspace);
    if (isGlobal && currentWorkspace && !q.has('workspace') && !q.has('trajectoryId')) {
      q.set('workspace', currentWorkspace);
    }
    return q;
  }

  function buildReadUrl(action, payload) {
    const p = payload || {};
    if (action === 'list' || action === 'trajectory:jobs') {
      const q = buildScopeQuery(p, false);
      if (p.scope) q.set('scope', p.scope);
      if (currentConversationId) q.set('conversationId', currentConversationId);
      return `/api/board?${q.toString()}`;
    }
    if (action === 'detail' || action === 'diff' || action === 'export-markdown') {
      const q = buildScopeQuery(p, false);
      if (p.id) q.set('id', p.id);
      if (p.executionId) q.set('executionId', p.executionId);
      if (currentConversationId) q.set('conversationId', currentConversationId);
      if (action === 'detail') {
        if (p.full) q.set('full', '1');
        if (Number(p.sinceOffset) > 0) q.set('sinceOffset', String(p.sinceOffset));
        if (p.timelineOnly) q.set('timelineOnly', '1');
      } else if (action === 'diff' && p.mode) {
        q.set('mode', p.mode);
      } else if (action === 'export-markdown' && p.includeThread === false) {
        q.set('includeThread', '0');
      }
      const base =
        action === 'detail'
          ? '/api/job'
          : action === 'export-markdown'
            ? '/api/export-markdown'
            : '/api/diff';
      return `${base}?${q.toString()}`;
    }
    const q = new URLSearchParams();
    if (currentWorkspace) q.set('workspace', currentWorkspace);
    if (action === 'trajectories:list') return `/api/trajectories?${q.toString()}`;
    if (action === 'doctor') return `/api/doctor?${q.toString()}`;
    if (action === 'usage') {
      if (p.allWorkspaces) q.set('all', '1');
      if (p.days !== undefined) q.set('days', String(p.days));
      return `/api/usage?${q.toString()}`;
    }
    if (action === 'models') {
      if (p.refresh) q.set('refresh', '1');
      if (p.target) q.set('target', p.target);
      if (p.fast) q.set('fast', '1');
      return `/api/models?${q.toString()}`;
    }
    if (action === 'settings:get') {
      if (p.includeTargets) q.set('targets', '1');
      return `/api/settings?${q.toString()}`;
    }
    return null;
  }

  function invokeCtl(action, payload, opts) {
    // Keep reads on GET /api/* so ETag/304 works and read-only views (like the left sidebar)
    // never trip POST CSRF/token checks or 404 against a sidecar process predating /api/ctl.
    const readUrl = buildReadUrl(action, payload);
    const timeout = window.BraidBoard.controlTimeoutMs?.(action, payload, FETCH_TIMEOUT_MS);
    if (readUrl) return fetchJson(readUrl, { headers: buildHeaders() }, false, false, timeout);
    const steer = action === 'steer' || action.startsWith('steer:');
    const legacyPost = POST_ENDPOINTS[action] || null;
    const body = Object.assign(legacyPost ? {} : { action }, payload || {});
    const isGlobal = Boolean(opts && opts.global);
    if (currentWorkspace) {
      if (action === 'trajectory:delete' || isGlobal || (!body.workspace && !body.trajectoryId)) {
        body.workspace = currentWorkspace;
      }
    }
    if (
      currentConversationId &&
      (action === 'send' || action === 'routing:preview' || steer || body.recoveryRevision) &&
      !body.conversationId &&
      !body.sessionId
    ) {
      body.conversationId = currentConversationId;
    }
    return fetchJson(
      legacyPost || '/api/ctl',
      {
        method: 'POST',
        headers: buildHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(body),
      },
      false,
      steer,
      timeout
    ).finally(() => {
      if (!opts?.write) return;
      if (action !== 'steer') return boards.clear();
      for (const [url, slot] of boards) {
        const data = slot.data;
        if (
          new URLSearchParams(url.split('?')[1]).get('trajectoryId') === body.trajectoryId ||
          data?.trajectory_id === body.trajectoryId ||
          data?.jobs?.some((job) => job.trajectory_id === body.trajectoryId)
        )
          boards.delete(url);
      }
    });
  }

  function boot() {
    if (document.body) {
      document.body.style.margin = '0';
      document.body.style.padding = '0';
      document.body.style.height = '100vh';
      document.body.style.overflow = 'hidden';
      document.body.style.background = 'var(--background, transparent)';
    }
    const container = document.getElementById('braid-root');
    if (!container || !window.BraidBoard) return;
    const viewMode =
      params.get('view') || (window.location.pathname === '/sidebar' ? 'sidebar' : 'pane');

    const adapter = window.BraidBoard.createControlAdapter({
      host: 'agy',
      invoke: invokeCtl,
      overrides: {
        getInitialState() {
          return {
            workspaceLabel: currentWorkspace,
            sessionId: currentConversationId,
          };
        },
        subscribe(onUpdate) {
          listeners.add(onUpdate);
          return () => listeners.delete(onUpdate);
        },
        subscribeEvents(onChange, onStatus) {
          return window.BraidBoard.createSseSubscriber({
            onChange,
            onStatus(connected) {
              if (!connected) boards.clear();
              onStatus?.(connected);
            },
            readyTimeoutMs: SSE_READY_TIMEOUT_MS,
            buildUrl() {
              const q = new URLSearchParams();
              if (currentWorkspace) q.set('workspace', currentWorkspace);
              if (token) q.set('token', token);
              q.set('clientId', sseClientId);
              return `/api/events?${q.toString()}`;
            },
            onConnectedUrlChanged(onUrlChange) {
              listeners.add(onUrlChange);
              return () => listeners.delete(onUrlChange);
            },
            onAttachSource(nextEs, sseState, closeEs, isCurrent) {
              nextEs.addEventListener('evicted', () => {
                if (!isCurrent()) return;
                // Lost the sidecar client pool: degrade to polling instead of reconnect thrash.
                sseState.disabled = true;
                closeEs();
              });
            },
          });
        },
      },
    });

    if (viewMode === 'sidebar' && typeof window.BraidBoard.mountWorkbench === 'function') {
      window.BraidBoard.mountWorkbench(container, adapter);
    } else {
      window.BraidBoard.mount(container, adapter);
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }
})();
