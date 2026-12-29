/* global window, document, fetch */
window.__ModuleLoader__.load({
  id: 'braid-dsh',
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' });

    const React = require('react');
    const h = React.createElement;
    const TAB_ID = 'braid-dsh';
    const TAB_KIND = 'braid';
    const STYLE_ID = 'braid-dsh/board.css';
    const BRAID_BOARD_CSS = '__BRAID_BOARD_CSS_PLACEHOLDER__';

    /* __BRAID_JS_START__ */
    const BraidBoard = globalThis.BraidBoard;
    /* __BRAID_JS_END__ */

    function ensureStyles() {
      if (typeof document === 'undefined' || !document.head) return;
      let el = document.getElementById(STYLE_ID);
      if (!el) {
        el = document.createElement('style');
        el.id = STYLE_ID;
        document.head.appendChild(el);
      }
      if (el.textContent !== BRAID_BOARD_CSS) el.textContent = BRAID_BOARD_CSS;
    }

    function BraidEmblem(props) {
      const size = (props && props.size) || 15;
      const bg = '#15192A';
      const c1 = '#F07167';
      const c2 = '#2EC4B6';
      const c3 = '#4EA8DE';
      const c4 = '#F4B942';
      const lines = [
        [-16.5, -7.5, 16.5, -7.5, c1, 7.4],
        [-16.5, 7.5, 16.5, 7.5, c2, 7.4],
        [-7.5, -16.5, -7.5, 16.5, c3, 7.4],
        [7.5, -16.5, 7.5, 16.5, c4, 7.4],
        [-13.5, -7.5, -1.5, -7.5, bg, 11.8],
        [-16.5, -7.5, 1.5, -7.5, c1, 7.4],
        [7.5, -13.5, 7.5, -1.5, bg, 11.8],
        [7.5, -16.5, 7.5, 1.5, c4, 7.4],
        [1.5, 7.5, 13.5, 7.5, bg, 11.8],
        [-1.5, 7.5, 16.5, 7.5, c2, 7.4],
        [-7.5, 1.5, -7.5, 13.5, bg, 11.8],
        [-7.5, -1.5, -7.5, 16.5, c3, 7.4],
      ];
      return h(
        'svg',
        {
          width: size,
          height: size,
          viewBox: '0 0 64 64',
          fill: 'none',
          'aria-hidden': 'true',
          style: { flexShrink: 0, display: 'block' },
        },
        h('rect', { width: 64, height: 64, rx: 15, fill: bg }),
        h('rect', {
          x: 1,
          y: 1,
          width: 62,
          height: 62,
          rx: 14,
          stroke: '#FFFFFF',
          strokeOpacity: 0.12,
          strokeWidth: 2,
        }),
        h(
          'g',
          { transform: 'translate(32 32) rotate(45)' },
          ...lines.map(([x1, y1, x2, y2, stroke, strokeWidth], key) =>
            h('line', { key, x1, y1, x2, y2, stroke, strokeWidth, strokeLinecap: 'round' })
          )
        )
      );
    }

    function BraidTabTitle(props) {
      const info = props && typeof props.useTabInfo === 'function' ? props.useTabInfo() : null;
      return h(
        React.Fragment,
        null,
        h(
          'span',
          { style: { display: 'inline-flex', marginRight: 6, alignItems: 'center' } },
          h(BraidEmblem, { size: 15 })
        ),
        (info && info.tab && info.tab.title) || 'braid'
      );
    }

    function createHeaderAction(ctx) {
      return function BraidHeaderAction() {
        const onClick = React.useCallback(() => {
          try {
            const sr = ctx.sidebarRight;
            const t = sr && sr.commandTarget ? sr.commandTarget(null) : undefined;
            if (t !== undefined && sr.openTabFromTarget) sr.openTabFromTarget(TAB_KIND, t);
            else if (sr && sr.openTab) sr.openTab(TAB_KIND);
          } catch {}
        }, []);
        return h(
          'button',
          {
            type: 'button',
            className: 'braid-dsh-header-btn braid-mono',
            onClick,
            title: 'Braid · Cross-harness delegation (agy, codex, claude, dsh, grok)',
          },
          h(BraidEmblem, { size: 15 }),
          h('span', null, 'braid')
        );
      };
    }

    class BraidErrorBoundary extends React.Component {
      constructor(props) {
        super(props);
        this.state = { error: null };
      }
      static getDerivedStateFromError(error) {
        return { error };
      }
      render() {
        if (!this.state.error) return this.props.children;
        const msg = String((this.state.error && this.state.error.message) || this.state.error);
        return h(
          'div',
          { className: 'braid-board', style: { padding: '16px', gap: '8px' } },
          h(
            'div',
            { style: { fontWeight: 600, color: 'var(--braid-error-ink)' } },
            'Braid sidebar error'
          ),
          h('div', { className: 'braid-mono', style: { fontSize: '11px' } }, msg),
          h(
            'button',
            {
              type: 'button',
              className: 'braid-action-btn',
              onClick: () => this.setState({ error: null }),
            },
            'Retry'
          )
        );
      }
    }

    const localEv = new Set();
    const MUTATING = new Set([
      'cancel',
      'delete',
      'archive',
      'continue',
      'steer',
      'restart',
      'handoff',
      'fork',
      'flow:approve',
      'flow:cancel',
      'flow:rerun',
      'callback:retry',
      'send',
      'worktree:cleanup',
      'session:note',
      'config',
      'settings:patch',
      'trajectory:delete',
    ]);

    async function postCtl(sid, payload, opts) {
      if (!sid && !(opts && opts.allowSessionless)) {
        return { ok: false, error: 'No active DSH session' };
      }
      const body = sid ? Object.assign({ sessionId: sid }, payload) : Object.assign({}, payload);
      const res = await fetch('api/braid/ctl', {
        method: 'POST',
        signal: globalThis.AbortSignal?.timeout?.(
          BraidBoard.controlTimeoutMs(payload.action, payload)
        ),
        credentials: 'same-origin',
        cache: 'no-store',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      let data = null;
      try {
        data = await res.json();
      } catch {}
      if (!res.ok) {
        const msg =
          (data && typeof data === 'object' && (data.error || data.message)) ||
          `Braid API request failed (HTTP ${res.status})`;
        if (
          (payload.action === 'steer' || payload.action?.startsWith('steer:')) &&
          [403, 409].includes(res.status) &&
          data?.reason
        )
          return data;
        if (res.status === 404 && Array.isArray(data?.not_found)) return data;
        const err = new Error(msg);
        err.status = res.status;
        if (data && typeof data === 'object' && data.dirty) {
          err.dirty = true;
          err.dirty_count = data.dirty_count || 0;
        }
        if (data && typeof data === 'object' && Array.isArray(data.active_jobs)) {
          err.active_jobs = data.active_jobs;
        }
        throw err;
      }
      if (!data || typeof data !== 'object' || Array.isArray(data)) {
        throw new Error('Unexpected non-JSON response from Braid API');
      }
      if (
        data.ok &&
        payload &&
        MUTATING.has(payload.action) &&
        (payload.action !== 'steer' || data.claimed)
      ) {
        const ev = {
          type: 'board_changed',
          reason: payload.action,
          jobId: payload.id || payload.jobId || payload.flowId || null,
          ts: Date.now(),
        };
        for (const fn of localEv) {
          try {
            fn(ev);
          } catch {}
        }
      }
      return data;
    }

    function buildAdapter(sRef, iRef, lRef, opts) {
      const fb = Boolean(opts && opts.allowFallbackLatest);
      const getSid = () => (sRef && sRef.current) || null;
      const pSid = () => getSid() || pinSid;
      const withFb = (p) => Object.assign(p, fb ? { fallbackLatest: true } : {});
      const ctlO = (s) => ({ allowSessionless: Boolean(s) || fb });
      let pinTraj = null;
      let pinSid = null;
      let reviveSse = null;

      const pin = (res) => {
        if (getSid()) {
          pinTraj = null;
          pinSid = null;
          return res;
        }
        const prevT = pinTraj;
        const prevS = pinSid;
        if (res && res.trajectory_id !== undefined) pinTraj = res.trajectory_id || null;
        if (res) pinSid = res.resolved_session_id || null;
        if (reviveSse && (pinTraj !== prevT || pinSid !== prevS)) reviveSse();
        return res;
      };
      const hasPin = () => Boolean(getSid() || pinSid || pinTraj);
      const pinCtl = (body, explicitTraj) => {
        const switchingTraj = !getSid() && Boolean(explicitTraj) && explicitTraj !== pinTraj;
        const sid = switchingTraj ? null : pSid();
        const traj = explicitTraj || pinTraj || undefined;
        const ws =
          body && typeof body.workspace === 'string' && body.workspace.trim()
            ? body.workspace.trim()
            : '';
        return postCtl(
          sid,
          sid || traj ? Object.assign(body, { trajectoryId: traj }) : withFb(body),
          ctlO(Boolean(traj) || Boolean(ws))
        );
      };

      const invoke = (action, payload, callOpts) => {
        const b = Object.assign({ action }, payload || {});
        if (callOpts && callOpts.global) {
          if (
            (action === 'doctor' ||
              action === 'settings:get' ||
              action === 'routing:status' ||
              action === 'routing:preview') &&
            pinTraj &&
            !b.trajectoryId
          )
            b.trajectoryId = pinTraj;
          if (action === 'usage' && b.days === undefined) b.days = 30;
          const switchingTraj = !getSid() && Boolean(b.trajectoryId) && b.trajectoryId !== pinTraj;
          const sid =
            action === 'doctor' ||
            action === 'open-config' ||
            action === 'trajectory:jobs' ||
            switchingTraj
              ? getSid()
              : pSid();
          return postCtl(sid, b, { allowSessionless: true });
        }
        const t = b.trajectoryId || undefined;
        if (!hasPin() && !t && !fb) {
          if (action === 'diff') return { ok: false, files: [], diff: '' };
          if (action === 'export-markdown') return { ok: false, error: 'No active DSH session.' };
          return { ok: false };
        }
        return pinCtl(b, t);
      };

      const writeInvoke = (action, payload) => {
        const t = (payload && payload.trajectoryId) || undefined;
        const ws = payload && typeof payload.workspace === 'string' && payload.workspace.trim();
        // Version checks/updates are global: usable from Settings before any task is pinned.
        if (action === 'update:check' || action === 'update:apply') {
          return postCtl(getSid(), Object.assign({ action }, payload || {}), {
            allowSessionless: true,
          });
        }
        if (!hasPin() && !t && !ws) {
          return { ok: false, error: 'Open a conversation session to change tasks.' };
        }
        return pinCtl(Object.assign({ action }, payload || {}), t);
      };

      return BraidBoard.createControlAdapter({
        host: 'dsh',
        invoke,
        writeInvoke,
        overrides: {
          getInitialState: () => ({ workspaceLabel: '', sessionId: getSid() }),
          steerScope: () => JSON.stringify([getSid(), pinSid, pinTraj]),
          subscribe(fn) {
            if (!lRef) return () => {};
            lRef.current.add(fn);
            return () => lRef.current.delete(fn);
          },
          prefillInput(text) {
            const act = iRef && iRef.current;
            if (!act) return;
            if (typeof act.setDraft === 'function') act.setDraft(text);
            else if (act.insertText && act.captureInsertion) {
              act.insertText(text, act.captureInsertion());
            }
          },
          async fetchBoard({ scope } = {}) {
            if (!getSid() && !fb) {
              return {
                workspace: '',
                caller_session_id: null,
                jobs: [],
                notice: 'Open a conversation session to view workspace tasks.',
              };
            }
            return pin(await postCtl(getSid(), withFb({ action: 'list', scope }), ctlO(false)));
          },
          subscribeEvents(onChange, onStatus) {
            const cid = `dsh-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
            const unsub = BraidBoard.createSseSubscriber({
              onChange,
              onStatus,
              readyTimeoutMs: 4000,
              onLocalListener(fn) {
                localEv.add(fn);
                return () => localEv.delete(fn);
              },
              isReadyToConnect: () => Boolean(pSid() || (getSid() ? null : pinTraj) || fb),
              buildUrl() {
                const sid = pSid();
                const traj = getSid() ? null : pinTraj;
                const q = new window.URLSearchParams();
                if (sid) q.set('sessionId', sid);
                if (traj) q.set('trajectoryId', traj);
                if (!sid && !traj && fb) q.set('fallbackLatest', '1');
                q.set('clientId', cid);
                return `api/braid/events?${q.toString()}`;
              },
              onConnectedUrlChanged(fn) {
                if (!lRef || !lRef.current) return null;
                lRef.current.add(fn);
                return () => lRef.current.delete(fn);
              },
              onAttachSource(nextEs, st, closeEs, isCur) {
                nextEs.addEventListener('evicted', () => {
                  if (!isCur()) return;
                  st.disabled = true;
                  closeEs();
                });
              },
              onExtraCleanup: () => {
                reviveSse = null;
              },
            });
            reviveSse = unsub.revive || null;
            return unsub;
          },
        },
      });
    }

    const MOUNTS = {
      mount: (node, adapter) => BraidBoard.mount(node, adapter),
      mountWorkbench: (node, adapter) => BraidBoard.mountWorkbench(node, adapter),
      mountSettings: (node, adapter) => BraidBoard.mountSettings(node, adapter),
    };

    function createBraidMount(mountKey, opts) {
      const cfg = opts || {};
      const track = cfg.trackSession !== false;
      const aOpts = cfg.allowFallbackLatest ? { allowFallbackLatest: true } : undefined;
      const style = Object.assign(
        { width: '100%', minHeight: 0, display: 'flex', flexDirection: 'column' },
        cfg.fullHeight ? { height: '100%' } : null
      );

      function BraidMount(props) {
        const ref = React.useRef(null);
        const sid = track ? (props && props.sessionId) || null : null;
        const inp = track ? (props && props.inputActions) || null : null;
        const sRef = React.useRef(sid);
        const iRef = React.useRef(inp);
        iRef.current = inp;
        const lRef = React.useRef(new Set());

        React.useEffect(() => {
          ensureStyles();
          const node = ref.current;
          if (!node || !BraidBoard || typeof BraidBoard[mountKey] !== 'function') return undefined;
          const adapter = buildAdapter(
            track ? sRef : null,
            track ? iRef : null,
            track ? lRef : null,
            aOpts
          );
          const inst = MOUNTS[mountKey](node, adapter);
          return () => inst.destroy();
        }, []);

        React.useEffect(() => {
          if (!track || sRef.current === sid) return;
          sRef.current = sid;
          for (const fn of lRef.current) fn({ sessionId: sid });
        }, [sid]);

        return h('div', { ref, style });
      }

      return function BraidSlotBody(props) {
        return h(BraidErrorBoundary, null, h(BraidMount, props));
      };
    }

    const inject = ['slots', 'sidebarRightTabs', 'sidebarRight'];

    function apply(ctx) {
      ensureStyles();
      const Sidebar = createBraidMount('mount', { fullHeight: true });
      const Settings = createBraidMount('mountSettings', {
        trackSession: false,
        allowFallbackLatest: true,
      });
      const Workbench = createBraidMount('mountWorkbench', {
        fullHeight: true,
        allowFallbackLatest: true,
      });
      const Header = createHeaderAction(ctx);
      const emblem = (owner = {}) => h(BraidEmblem, { size: owner.size ?? 16 });

      ctx.effect(
        () =>
          ctx.sidebarRightTabs.register({
            id: TAB_ID,
            kind: TAB_KIND,
            priority: 'extension',
            title: () => 'braid',
            guide: [
              {
                id: 'braid',
                order: 26,
                title: () => 'braid',
                description: () => 'Cross-harness delegation · agy, codex, claude, dsh & grok',
                icon: BraidEmblem,
              },
            ],
          }),
        'braid: sidebar tab type'
      );

      const slots = [
        [{ name: 'sidebar.right.pane.tab', key: TAB_ID }, Sidebar, 'sidebar tab body'],
        [{ name: 'sidebar.right.pane.tab.title', key: TAB_ID }, BraidTabTitle, 'sidebar tab title'],
        [
          { name: 'conversation.session.header.actions', id: 'braid-header-action', order: 16 },
          Header,
          'session header button',
        ],
        [{ name: 'main', key: 'braid' }, Workbench, 'main workbench view'],
        [
          { name: 'sidebar.panellist', id: 'braid', order: 18, label: () => 'Braid' },
          emblem,
          'left sidebar panel entry',
        ],
        [{ name: 'settings.section.icon', id: 'braid' }, emblem, 'settings section icon'],
        [
          { name: 'settings.section', id: 'braid', order: 26, label: () => 'Braid' },
          Settings,
          'settings section',
        ],
        [
          { name: 'plugins.bundle.config', key: 'braid', label: () => 'Braid' },
          Settings,
          'plugin bundle config',
        ],
      ];
      for (const [meta, comp, label] of slots) {
        ctx.effect(
          () => ctx.slots.inject(meta.name, () => ctx.slots.register(meta, comp)),
          `braid: ${label}`
        );
      }
    }

    exports.apply = apply;
    exports.inject = inject;
    return module.exports;
  },
});
