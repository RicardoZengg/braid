/* global window, document, fetch, URLSearchParams, AbortSignal */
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

  function invokeCtl(action, payload, opts) {
    const body = Object.assign({ action }, payload || {});
    const isGlobal = Boolean(opts && opts.global);
    if (currentWorkspace) {
      if (action === 'trajectory:delete' || (isGlobal && action !== 'trajectory:jobs')) {
        body.workspace = currentWorkspace;
      } else if (!body.trajectoryId && action !== 'trajectory:jobs') {
        body.workspace = currentWorkspace;
      }
    }
    if (currentConversationId && (action === 'list' || action === 'send')) {
      body.conversationId = currentConversationId;
    }
    return fetchJson('/api/ctl', {
      method: 'POST',
      headers: buildHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify(body),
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
    const viewMode = params.get('view') || 'pane';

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
            onStatus,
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
