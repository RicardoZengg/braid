/* global window, document, fetch, URLSearchParams, AbortSignal, setTimeout, clearTimeout */
(function () {
  const params = new URLSearchParams(window.location.search);
  const token = params.get('token') || '';
  if (token && window.history && typeof window.history.replaceState === 'function') {
    try {
      const cleanParams = new URLSearchParams(window.location.search);
      cleanParams.delete('token');
      const qs = cleanParams.toString();
      const nextUrl = `${window.location.pathname}${qs ? `?${qs}` : ''}${window.location.hash || ''}`;
      window.history.replaceState(null, '', nextUrl);
    } catch {}
  }
  const initialConversationId = params.get('conversationId') || null;
  let currentWorkspace = params.get('workspace') || '';
  let currentConversationId = initialConversationId;
  const listeners = new Set();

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
      let explicit = '';
      try {
        explicit = window.localStorage
          ? window.localStorage.getItem('braid-board-theme') || ''
          : '';
      } catch {}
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
        (data.payload && data.payload.conversationId) || currentConversationId || null;
      if (nextWorkspace !== currentWorkspace || nextConv !== currentConversationId) {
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

  async function fetchJson(url, options) {
    const reqOpts = Object.assign({}, options || {});
    if (
      !reqOpts.signal &&
      typeof AbortSignal !== 'undefined' &&
      typeof AbortSignal.timeout === 'function'
    ) {
      reqOpts.signal = AbortSignal.timeout(FETCH_TIMEOUT_MS);
    }
    const res = await fetch(url, reqOpts);
    let data;
    try {
      data = await res.json();
    } catch {
      data = null;
    }
    if (!res.ok) {
      const msg = (data && (data.error || data.message)) || `HTTP ${res.status}`;
      const err = new Error(msg);
      err.status = res.status;
      // 409 dirty worktree: keep the counts so the caller can offer a forced retry.
      if (data && typeof data === 'object' && data.dirty) {
        err.dirty = true;
        err.dirty_count = data.dirty_count || 0;
      }
      throw err;
    }
    return data || {};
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
    const viewMode = params.get('view') || 'pane';

    const adapter = {
      host: 'agy',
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
      fetchBoard({ scope, trajectoryId } = {}) {
        const q = new URLSearchParams();
        if (trajectoryId) q.set('trajectoryId', trajectoryId);
        else if (currentWorkspace) q.set('workspace', currentWorkspace);
        if (currentConversationId) q.set('conversationId', currentConversationId);
        if (scope) q.set('scope', scope);
        return fetchJson(`/api/board?${q.toString()}`, { headers: buildHeaders() });
      },
      fetchDetail(jobId, opts) {
        const p = opts || {};
        const q = new URLSearchParams({ id: jobId });
        if (p.trajectoryId) q.set('trajectoryId', p.trajectoryId);
        else if (currentWorkspace) q.set('workspace', currentWorkspace);
        if (p.full) q.set('full', '1');
        // Incremental detail: only the events appended since the client's last snapshot.
        if (p.timelineOnly || Number(p.sinceOffset) > 0) {
          q.set('sinceOffset', String(Math.max(0, Math.floor(Number(p.sinceOffset) || 0))));
          q.set('timelineOnly', p.timelineOnly === false ? '0' : '1');
        }
        return fetchJson(`/api/job?${q.toString()}`, { headers: buildHeaders() });
      },
      fetchDiff(jobId, opts) {
        const q = new URLSearchParams({ id: jobId });
        if (opts && opts.trajectoryId) q.set('trajectoryId', opts.trajectoryId);
        else if (currentWorkspace) q.set('workspace', currentWorkspace);
        return fetchJson(`/api/diff?${q.toString()}`, { headers: buildHeaders() });
      },
      exportMarkdown(jobId, opts) {
        const q = new URLSearchParams({ id: jobId });
        if (opts && opts.trajectoryId) q.set('trajectoryId', opts.trajectoryId);
        else if (currentWorkspace) q.set('workspace', currentWorkspace);
        if (opts && opts.includeThread === false) q.set('includeThread', '0');
        return fetchJson(`/api/export-markdown?${q.toString()}`, { headers: buildHeaders() });
      },
      runDoctor() {
        const q = new URLSearchParams();
        if (currentWorkspace) q.set('workspace', currentWorkspace);
        return fetchJson(`/api/doctor?${q.toString()}`, { headers: buildHeaders() });
      },
      fetchUsage(opts) {
        const q = new URLSearchParams();
        if (currentWorkspace) q.set('workspace', currentWorkspace);
        if (opts && opts.all) q.set('all', '1');
        if (opts && opts.days !== undefined) q.set('days', String(opts.days));
        return fetchJson(`/api/usage?${q.toString()}`, { headers: buildHeaders() });
      },
      listTrajectories() {
        const q = new URLSearchParams();
        if (currentWorkspace) q.set('workspace', currentWorkspace);
        return fetchJson(`/api/trajectories?${q.toString()}`, { headers: buildHeaders() });
      },
      fetchTrajectoryJobs(trajectoryId) {
        const q = new URLSearchParams({ trajectoryId });
        return fetchJson(`/api/board?${q.toString()}`, { headers: buildHeaders() });
      },
      deleteTrajectory(opts) {
        const p = opts || {};
        return fetchJson('/api/trajectory/delete', {
          method: 'POST',
          headers: buildHeaders({ 'Content-Type': 'application/json' }),
          body: JSON.stringify({
            trajectoryId: p.trajectoryId || p.id || '',
            workspace: currentWorkspace || undefined,
            includeExtras: Boolean(p.includeExtras),
            dryRun: Boolean(p.dryRun),
          }),
        });
      },
      openConfig() {
        return fetchJson('/api/open-config', {
          method: 'POST',
          headers: buildHeaders({ 'Content-Type': 'application/json' }),
          body: JSON.stringify({}),
        });
      },
      cancelJob(jobId, opts) {
        const p = opts || {};
        return fetchJson('/api/cancel', {
          method: 'POST',
          headers: buildHeaders({ 'Content-Type': 'application/json' }),
          body: JSON.stringify({
            workspace: p.trajectoryId ? undefined : currentWorkspace,
            trajectoryId: p.trajectoryId || undefined,
            id: jobId,
          }),
        });
      },
      deleteJobs(opts) {
        const p = opts || {};
        return fetchJson('/api/delete', {
          method: 'POST',
          headers: buildHeaders({ 'Content-Type': 'application/json' }),
          body: JSON.stringify({
            workspace: p.trajectoryId ? undefined : currentWorkspace,
            trajectoryId: p.trajectoryId || undefined,
            ids: p.ids || (p.id ? [p.id] : []),
            includeThread: Boolean(p.includeThread),
            includeFlowChildren: Boolean(p.includeFlowChildren),
            cancelRunning: Boolean(p.cancelRunning),
          }),
        });
      },
      archiveJobs(opts) {
        const p = opts || {};
        return fetchJson('/api/archive', {
          method: 'POST',
          headers: buildHeaders({ 'Content-Type': 'application/json' }),
          body: JSON.stringify({
            workspace: p.trajectoryId ? undefined : currentWorkspace,
            trajectoryId: p.trajectoryId || undefined,
            ids: p.ids || (p.id ? [p.id] : []),
            includeThread: p.includeThread !== false,
            includeFlowChildren: Boolean(p.includeFlowChildren),
            archived: p.archived !== false,
          }),
        });
      },
      approveWorkflowStage(opts) {
        const p = opts || {};
        return fetchJson('/api/workflow/approve', {
          method: 'POST',
          headers: buildHeaders({ 'Content-Type': 'application/json' }),
          body: JSON.stringify({
            workspace: p.trajectoryId ? undefined : currentWorkspace,
            trajectoryId: p.trajectoryId || undefined,
            flowId: p.flowId,
            stageKey: p.stageKey,
          }),
        });
      },
      continueJob(opts) {
        const p = opts || {};
        return fetchJson('/api/continue', {
          method: 'POST',
          headers: buildHeaders({ 'Content-Type': 'application/json' }),
          body: JSON.stringify({
            workspace: p.trajectoryId ? undefined : currentWorkspace,
            trajectoryId: p.trajectoryId || undefined,
            id: p.id || p.jobId,
            prompt: p.prompt,
            timeout: p.timeout || undefined,
            model: p.model || undefined,
            effort: p.effort || undefined,
          }),
        });
      },
      restartJob(opts) {
        const p = opts || {};
        return fetchJson('/api/restart', {
          method: 'POST',
          headers: buildHeaders({ 'Content-Type': 'application/json' }),
          body: JSON.stringify({
            workspace: p.trajectoryId ? undefined : currentWorkspace,
            trajectoryId: p.trajectoryId || undefined,
            id: p.id || p.jobId,
            timeout: p.timeout || undefined,
          }),
        });
      },
      handoffJob(opts) {
        const p = opts || {};
        return fetchJson('/api/handoff', {
          method: 'POST',
          headers: buildHeaders({ 'Content-Type': 'application/json' }),
          body: JSON.stringify({
            workspace: p.trajectoryId ? undefined : currentWorkspace,
            trajectoryId: p.trajectoryId || undefined,
            id: p.id || p.jobId,
            to: p.to,
            prompt: p.prompt || '',
            timeout: p.timeout || undefined,
          }),
        });
      },
      async cleanupWorktree(opts) {
        const p = opts || {};
        try {
          return await fetchJson('/api/worktree/cleanup', {
            method: 'POST',
            headers: buildHeaders({ 'Content-Type': 'application/json' }),
            body: JSON.stringify({
              workspace: p.trajectoryId ? undefined : currentWorkspace,
              trajectoryId: p.trajectoryId || undefined,
              path: p.path || undefined,
              name: p.name || undefined,
              force: Boolean(p.force),
            }),
          });
        } catch (err) {
          // Surface a 409 dirty refusal as data so the UI can confirm and retry with force.
          return {
            ok: false,
            dirty: Boolean(err && err.dirty),
            dirty_count: (err && err.dirty_count) || 0,
            error: (err && err.message) || 'Worktree cleanup failed.',
          };
        }
      },
      subscribeEvents(onChange, onStatus) {
        if (typeof window.EventSource !== 'function' || typeof onChange !== 'function') {
          return () => {};
        }
        let es = null;
        let closed = false;
        let disabled = false;
        let errorStreak = 0;
        let readyTimer = null;
        let connectedWorkspace = null;

        const clearReadyTimer = () => {
          if (!readyTimer) return;
          clearTimeout(readyTimer);
          readyTimer = null;
        };

        const closeEs = () => {
          clearReadyTimer();
          if (!es) return;
          if (typeof onStatus === 'function') onStatus(false);
          try {
            es.close();
          } catch {}
          es = null;
        };

        const connectEs = () => {
          closeEs();
          if (closed || disabled) return;
          if (typeof document !== 'undefined' && document.hidden === true) return;
          connectedWorkspace = currentWorkspace;
          const q = new URLSearchParams();
          if (currentWorkspace) q.set('workspace', currentWorkspace);
          if (token) q.set('token', token);
          q.set('clientId', sseClientId);
          try {
            const nextEs = new window.EventSource(`/api/events?${q.toString()}`);
            es = nextEs;
            const markReady = () => {
              if (es !== nextEs) return;
              clearReadyTimer();
              errorStreak = 0;
              if (typeof onStatus === 'function') onStatus(true);
            };
            // If the host sidecar:// proxy buffers SSE streams instead of streaming, abort within
            // 4s so the socket is freed and Chromium's 6-connection HTTP/1.1 pool never deadlocks.
            readyTimer = setTimeout(() => {
              if (es !== nextEs) return;
              disabled = true;
              closeEs();
            }, SSE_READY_TIMEOUT_MS);
            nextEs.addEventListener('ready', markReady);
            nextEs.addEventListener('board_changed', (ev) => {
              markReady();
              let payload = null;
              try {
                payload = ev && ev.data ? JSON.parse(ev.data) : null;
              } catch {}
              onChange(payload);
            });
            nextEs.addEventListener('evicted', () => {
              if (es !== nextEs) return;
              // Lost the sidecar client pool: degrade to polling instead of reconnect thrash.
              disabled = true;
              closeEs();
            });
            nextEs.addEventListener('error', () => {
              if (es !== nextEs) return;
              errorStreak += 1;
              if (typeof onStatus === 'function') onStatus(false);
              if (errorStreak >= 2) {
                disabled = true;
                closeEs();
              }
            });
          } catch {
            closeEs();
          }
        };

        const onWorkspacePatch = () => {
          if (closed || disabled || currentWorkspace === connectedWorkspace) return;
          connectEs();
        };
        const onVisibilityChange = () => {
          if (closed || disabled) return;
          if (typeof document !== 'undefined' && document.hidden === true) closeEs();
          else if (!es) connectEs();
        };
        const onPageUnload = () => {
          closed = true;
          closeEs();
        };
        listeners.add(onWorkspacePatch);
        if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
          document.addEventListener('visibilitychange', onVisibilityChange);
        }
        if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
          window.addEventListener('pagehide', onPageUnload);
          window.addEventListener('beforeunload', onPageUnload);
        }
        connectEs();

        return () => {
          closed = true;
          listeners.delete(onWorkspacePatch);
          if (
            typeof document !== 'undefined' &&
            typeof document.removeEventListener === 'function'
          ) {
            document.removeEventListener('visibilitychange', onVisibilityChange);
          }
          if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
            window.removeEventListener('pagehide', onPageUnload);
            window.removeEventListener('beforeunload', onPageUnload);
          }
          const hadEs = Boolean(es);
          closeEs();
          if (!hadEs && typeof onStatus === 'function') onStatus(false);
        };
      },
      listModels({ refresh, target, fast } = {}) {
        const q = new URLSearchParams();
        if (currentWorkspace) q.set('workspace', currentWorkspace);
        if (refresh) q.set('refresh', '1');
        if (target) q.set('target', target);
        if (fast) q.set('fast', '1');
        return fetchJson(`/api/models?${q.toString()}`, { headers: buildHeaders() });
      },
      saveConfig({ target, key, value }) {
        return fetchJson('/api/config', {
          method: 'POST',
          headers: buildHeaders({ 'Content-Type': 'application/json' }),
          body: JSON.stringify({ target, key, value }),
        });
      },
      getSettings(opts) {
        const q = new URLSearchParams();
        if (currentWorkspace) q.set('workspace', currentWorkspace);
        if (opts && opts.includeTargets) q.set('targets', '1');
        return fetchJson(`/api/settings?${q.toString()}`, { headers: buildHeaders() });
      },
      patchSettings(patch) {
        return fetchJson('/api/settings', {
          method: 'POST',
          headers: buildHeaders({ 'Content-Type': 'application/json' }),
          body: JSON.stringify({ workspace: currentWorkspace, patch }),
        });
      },
    };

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
