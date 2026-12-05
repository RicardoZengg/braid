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
    const STYLE_TAG_ID = 'braid-dsh/board.css';

    const BRAID_BOARD_CSS = '__BRAID_BOARD_CSS_PLACEHOLDER__';

    /* __BRAID_JS_START__ */
    const BraidBoard = globalThis.BraidBoard;
    /* __BRAID_JS_END__ */

    function ensureStyles() {
      if (typeof document === 'undefined' || !document.head) return;
      let styleEl = document.getElementById(STYLE_TAG_ID);
      if (!styleEl) {
        styleEl = document.createElement('style');
        styleEl.id = STYLE_TAG_ID;
        document.head.appendChild(styleEl);
      }
      if (styleEl.textContent !== BRAID_BOARD_CSS) {
        styleEl.textContent = BRAID_BOARD_CSS;
      }
    }

    function BraidEmblem(props) {
      const size = (props && props.size) || 15;
      return h(
        'svg',
        {
          width: size,
          height: size,
          viewBox: '0 0 20 20',
          fill: 'none',
          shapeRendering: 'crispEdges',
          'aria-hidden': 'true',
          style: { flexShrink: 0, display: 'block' },
        },
        h(
          'g',
          { fill: '#3B35B5' },
          h('rect', { x: 3, y: 1, width: 14, height: 1 }),
          h('rect', { x: 2, y: 2, width: 16, height: 1 }),
          h('rect', { x: 0, y: 3, width: 20, height: 4 }),
          h('rect', { x: 5, y: 7, width: 10, height: 1 }),
          h('rect', { x: 7, y: 8, width: 6, height: 1 }),
          h('rect', { x: 8, y: 9, width: 4, height: 1 }),
          h('rect', { x: 9, y: 10, width: 2, height: 1 }),
          h('rect', { x: 0, y: 13, width: 2, height: 1 }),
          h('rect', { x: 18, y: 13, width: 2, height: 1 }),
          h('rect', { x: 0, y: 14, width: 4, height: 1 }),
          h('rect', { x: 16, y: 14, width: 4, height: 1 }),
          h('rect', { x: 0, y: 15, width: 5, height: 1 }),
          h('rect', { x: 15, y: 15, width: 5, height: 1 }),
          h('rect', { x: 0, y: 16, width: 6, height: 1 }),
          h('rect', { x: 14, y: 16, width: 6, height: 1 }),
          h('rect', { x: 1, y: 17, width: 5, height: 1 }),
          h('rect', { x: 14, y: 17, width: 5, height: 1 }),
          h('rect', { x: 2, y: 18, width: 5, height: 1 }),
          h('rect', { x: 13, y: 18, width: 5, height: 1 }),
          h('rect', { x: 3, y: 19, width: 4, height: 1 }),
          h('rect', { x: 13, y: 19, width: 4, height: 1 })
        ),
        h(
          'g',
          { fill: '#4C46CC' },
          h('rect', { x: 3, y: 0, width: 14, height: 1 }),
          h('rect', { x: 2, y: 1, width: 1, height: 1 }),
          h('rect', { x: 17, y: 1, width: 1, height: 1 }),
          h('rect', { x: 1, y: 2, width: 1, height: 1 }),
          h('rect', { x: 18, y: 2, width: 1, height: 1 })
        ),
        h(
          'g',
          { fill: '#00C48C' },
          h('rect', { x: 0, y: 7, width: 5, height: 1 }),
          h('rect', { x: 0, y: 8, width: 7, height: 1 }),
          h('rect', { x: 0, y: 9, width: 8, height: 1 }),
          h('rect', { x: 0, y: 10, width: 9, height: 1 }),
          h('rect', { x: 0, y: 11, width: 10, height: 1 }),
          h('rect', { x: 0, y: 12, width: 9, height: 1 }),
          h('rect', { x: 2, y: 13, width: 6, height: 1 }),
          h('rect', { x: 4, y: 14, width: 4, height: 1 }),
          h('rect', { x: 5, y: 15, width: 3, height: 1 }),
          h('rect', { x: 6, y: 16, width: 1, height: 2 })
        ),
        h(
          'g',
          { fill: '#00B4FF' },
          h('rect', { x: 15, y: 7, width: 5, height: 1 }),
          h('rect', { x: 13, y: 8, width: 7, height: 1 }),
          h('rect', { x: 12, y: 9, width: 8, height: 1 }),
          h('rect', { x: 11, y: 10, width: 9, height: 1 }),
          h('rect', { x: 10, y: 11, width: 10, height: 1 }),
          h('rect', { x: 11, y: 12, width: 9, height: 1 }),
          h('rect', { x: 12, y: 13, width: 6, height: 1 }),
          h('rect', { x: 12, y: 14, width: 4, height: 1 }),
          h('rect', { x: 12, y: 15, width: 3, height: 1 }),
          h('rect', { x: 13, y: 16, width: 1, height: 2 })
        ),
        h(
          'g',
          { fill: '#FFE03D' },
          h('rect', { x: 9, y: 12, width: 2, height: 1 }),
          h('rect', { x: 8, y: 13, width: 4, height: 3 }),
          h('rect', { x: 7, y: 16, width: 6, height: 4 })
        )
      );
    }

    function BraidTabTitle(props) {
      const info = props && typeof props.useTabInfo === 'function' ? props.useTabInfo() : null;
      const label = (info && info.tab && info.tab.title) || 'braid';
      return h(
        React.Fragment,
        null,
        h(
          'span',
          { style: { display: 'inline-flex', marginRight: 6, alignItems: 'center' } },
          h(BraidEmblem, { size: 15 })
        ),
        label
      );
    }

    function createHeaderAction(ctx) {
      return function BraidHeaderAction() {
        const onClick = React.useCallback(() => {
          try {
            const target =
              ctx.sidebarRight && typeof ctx.sidebarRight.commandTarget === 'function'
                ? ctx.sidebarRight.commandTarget(null)
                : undefined;
            if (target !== undefined && ctx.sidebarRight.openTabFromTarget) {
              ctx.sidebarRight.openTabFromTarget(TAB_KIND, target);
              return;
            }
            if (ctx.sidebarRight && typeof ctx.sidebarRight.openTab === 'function') {
              ctx.sidebarRight.openTab(TAB_KIND);
            }
          } catch {
            /* ignore host navigation errors */
          }
        }, []);

        return h(
          'button',
          {
            type: 'button',
            className: 'braid-dsh-header-btn braid-mono',
            onClick,
            title:
              'Braid · Cross-harness delegation & workflows (agy, codex, claude, dsh, grok, flow)',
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
        if (this.state.error) {
          return h(
            'div',
            { className: 'braid-board', style: { padding: '16px', gap: '8px' } },
            h(
              'div',
              { style: { fontWeight: 600, color: 'var(--braid-error-ink)' } },
              'Braid sidebar error'
            ),
            h(
              'div',
              { className: 'braid-mono', style: { fontSize: '11px' } },
              String((this.state.error && this.state.error.message) || this.state.error)
            ),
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
        return this.props.children;
      }
    }

    async function postBraidCtl(sessionId, payload, opts) {
      const allowSessionless = Boolean(opts && opts.allowSessionless);
      if (!sessionId && !allowSessionless) {
        return { ok: false, error: 'No active DSH session' };
      }
      const body = sessionId ? Object.assign({ sessionId }, payload) : Object.assign({}, payload);
      const res = await fetch('api/braid/ctl', {
        method: 'POST',
        credentials: 'same-origin',
        cache: 'no-store',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      let parsed = null;
      try {
        parsed = await res.json();
      } catch {
        /* ignore non-JSON response */
      }
      if (!res.ok) {
        const msg =
          (parsed && typeof parsed === 'object' && (parsed.error || parsed.message)) ||
          `Braid API request failed (HTTP ${res.status})`;
        throw new Error(msg);
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('Unexpected non-JSON response from Braid API');
      }
      return parsed;
    }

    function buildDshAdapter(sessionRef, inputActionsRef, listenersRef) {
      const getSid = () => (sessionRef && sessionRef.current) || null;
      return {
        host: 'dsh',
        getInitialState() {
          return { workspaceLabel: '', sessionId: getSid() };
        },
        subscribe(onUpdate) {
          if (!listenersRef) return () => {};
          listenersRef.current.add(onUpdate);
          return () => listenersRef.current.delete(onUpdate);
        },
        prefillInput(draftText) {
          const actions = inputActionsRef && inputActionsRef.current;
          if (!actions) return;
          if (typeof actions.setDraft === 'function') {
            actions.setDraft(draftText);
          } else if (
            typeof actions.insertText === 'function' &&
            typeof actions.captureInsertion === 'function'
          ) {
            actions.insertText(draftText, actions.captureInsertion());
          }
        },
        async fetchBoard({ scope }) {
          if (!getSid()) {
            return {
              workspace: '',
              caller_session_id: null,
              jobs: [],
              notice: 'Open a conversation session to view workspace tasks.',
            };
          }
          return postBraidCtl(getSid(), { action: 'list', scope });
        },
        async fetchDetail(jobId, opts) {
          const trajId = opts && opts.trajectoryId ? opts.trajectoryId : undefined;
          if (!getSid() && !trajId) return { ok: false };
          return postBraidCtl(
            getSid(),
            {
              action: 'detail',
              id: jobId,
              full: Boolean(opts && opts.full),
              trajectoryId: trajId,
            },
            { allowSessionless: Boolean(trajId) }
          );
        },
        async fetchDiff(jobId, opts) {
          const trajId = opts && opts.trajectoryId ? opts.trajectoryId : undefined;
          if (!getSid() && !trajId) return { ok: false, files: [], diff: '' };
          return postBraidCtl(
            getSid(),
            { action: 'diff', id: jobId, trajectoryId: trajId },
            { allowSessionless: Boolean(trajId) }
          );
        },
        async runDoctor() {
          return postBraidCtl(getSid(), { action: 'doctor' }, { allowSessionless: true });
        },
        async fetchUsage(opts) {
          return postBraidCtl(
            getSid(),
            {
              action: 'usage',
              allWorkspaces: Boolean(opts && opts.all),
              days: opts && opts.days !== undefined ? opts.days : 30,
            },
            { allowSessionless: true }
          );
        },
        async listTrajectories() {
          return postBraidCtl(
            getSid(),
            { action: 'trajectories:list' },
            { allowSessionless: true }
          );
        },
        async fetchTrajectoryJobs(trajectoryId) {
          return postBraidCtl(
            getSid(),
            { action: 'trajectory:jobs', trajectoryId },
            { allowSessionless: true }
          );
        },
        async openConfig() {
          return postBraidCtl(getSid(), { action: 'open-config' }, { allowSessionless: true });
        },
        async cancelJob(jobId, opts) {
          const p = opts || {};
          const trajId = p.trajectoryId || undefined;
          if (!getSid() && !trajId) {
            return { ok: false, message: 'No active DSH session.' };
          }
          return postBraidCtl(
            getSid(),
            { action: 'cancel', id: jobId, trajectoryId: trajId },
            { allowSessionless: Boolean(trajId) }
          );
        },
        async deleteJobs(opts) {
          const p = opts || {};
          const trajId = p.trajectoryId || undefined;
          if (!getSid() && !trajId) {
            return { ok: false, error: 'No active DSH session.' };
          }
          return postBraidCtl(
            getSid(),
            {
              action: 'delete',
              ids: p.ids || (p.id ? [p.id] : []),
              trajectoryId: trajId,
              includeThread: Boolean(p.includeThread),
              includeFlowChildren: Boolean(p.includeFlowChildren),
              cancelRunning: Boolean(p.cancelRunning),
            },
            { allowSessionless: Boolean(trajId) }
          );
        },
        async archiveJobs(opts) {
          const p = opts || {};
          const trajId = p.trajectoryId || undefined;
          if (!getSid() && !trajId) return { ok: false, error: 'No active DSH session.' };
          return postBraidCtl(
            getSid(),
            {
              action: 'archive',
              ids: p.ids || (p.id ? [p.id] : []),
              trajectoryId: trajId,
              includeThread: p.includeThread !== false,
              includeFlowChildren: Boolean(p.includeFlowChildren),
              archived: p.archived !== false,
            },
            { allowSessionless: Boolean(trajId) }
          );
        },
        async approveWorkflowStage(opts) {
          const p = opts || {};
          const trajId = p.trajectoryId || undefined;
          if (!getSid() && !trajId) return { ok: false, error: 'No active DSH session.' };
          return postBraidCtl(
            getSid(),
            {
              action: 'workflow:approve',
              flowId: p.flowId,
              stageKey: p.stageKey,
              trajectoryId: trajId,
            },
            { allowSessionless: Boolean(trajId) }
          );
        },
        async continueJob(opts) {
          const p = opts || {};
          const trajId = p.trajectoryId || undefined;
          if (!getSid() && !trajId) return { ok: false, error: 'No active DSH session.' };
          return postBraidCtl(
            getSid(),
            {
              action: 'continue',
              id: p.id || p.jobId,
              prompt: p.prompt,
              timeout: p.timeout || undefined,
              trajectoryId: trajId,
            },
            { allowSessionless: Boolean(trajId) }
          );
        },
        async restartJob(opts) {
          const p = opts || {};
          const trajId = p.trajectoryId || undefined;
          if (!getSid() && !trajId) return { ok: false, error: 'No active DSH session.' };
          return postBraidCtl(
            getSid(),
            {
              action: 'restart',
              id: p.id || p.jobId,
              timeout: p.timeout || undefined,
              trajectoryId: trajId,
            },
            { allowSessionless: Boolean(trajId) }
          );
        },
        async handoffJob(opts) {
          const p = opts || {};
          const trajId = p.trajectoryId || undefined;
          if (!getSid() && !trajId) return { ok: false, error: 'No active DSH session.' };
          return postBraidCtl(
            getSid(),
            {
              action: 'handoff',
              id: p.id || p.jobId,
              to: p.to,
              prompt: p.prompt || '',
              timeout: p.timeout || undefined,
              trajectoryId: trajId,
            },
            { allowSessionless: Boolean(trajId) }
          );
        },
        async cleanupWorktree(opts) {
          const p = opts || {};
          const trajId = p.trajectoryId || undefined;
          if (!getSid() && !trajId) return { ok: false, error: 'No active DSH session.' };
          return postBraidCtl(
            getSid(),
            {
              action: 'worktree:cleanup',
              path: p.path || undefined,
              name: p.name || undefined,
              force: Boolean(p.force),
              trajectoryId: trajId,
            },
            { allowSessionless: Boolean(trajId) }
          );
        },
        async listModels({ refresh } = {}) {
          return postBraidCtl(
            getSid(),
            { action: 'models', refresh: Boolean(refresh) },
            { allowSessionless: true }
          );
        },
        async saveConfig({ target, key, value }) {
          return postBraidCtl(
            getSid(),
            { action: 'config', target, key, value },
            { allowSessionless: true }
          );
        },
        async getSettings(opts) {
          return postBraidCtl(
            getSid(),
            { action: 'settings:get', includeTargets: Boolean(opts && opts.includeTargets) },
            { allowSessionless: true }
          );
        },
        async patchSettings(patch) {
          return postBraidCtl(
            getSid(),
            { action: 'settings:patch', patch },
            { allowSessionless: true }
          );
        },
      };
    }

    function createSidebarBody() {
      function BraidSidebarMount(props) {
        const sessionId = (props && props.sessionId) || null;
        const inputActions = (props && props.inputActions) || null;
        const containerRef = React.useRef(null);
        const sessionRef = React.useRef(sessionId);
        const inputActionsRef = React.useRef(inputActions);
        inputActionsRef.current = inputActions;
        const listenersRef = React.useRef(new Set());

        React.useEffect(() => {
          ensureStyles();
          const node = containerRef.current;
          if (!node || !BraidBoard || typeof BraidBoard.mount !== 'function') return undefined;

          const adapter = buildDshAdapter(sessionRef, inputActionsRef, listenersRef);
          const instance = BraidBoard.mount(node, adapter);
          return () => instance.destroy();
        }, []);

        React.useEffect(() => {
          if (sessionRef.current === sessionId) return;
          sessionRef.current = sessionId;
          for (const listener of listenersRef.current) {
            listener({ sessionId });
          }
        }, [sessionId]);

        return h('div', {
          ref: containerRef,
          style: {
            height: '100%',
            width: '100%',
            minHeight: 0,
            display: 'flex',
            flexDirection: 'column',
          },
        });
      }

      return function BraidSidebarBody(props) {
        return h(BraidErrorBoundary, null, h(BraidSidebarMount, props));
      };
    }

    function createSettingsBody() {
      function BraidSettingsMount() {
        const containerRef = React.useRef(null);

        React.useEffect(() => {
          ensureStyles();
          const node = containerRef.current;
          if (!node || !BraidBoard || typeof BraidBoard.mountSettings !== 'function') {
            return undefined;
          }
          const adapter = buildDshAdapter(null, null, null);
          const instance = BraidBoard.mountSettings(node, adapter);
          return () => instance.destroy();
        }, []);

        return h('div', {
          ref: containerRef,
          style: { width: '100%', minHeight: 0, display: 'flex', flexDirection: 'column' },
        });
      }

      return function BraidSettingsBody(props) {
        return h(BraidErrorBoundary, null, h(BraidSettingsMount, props));
      };
    }

    const inject = ['slots', 'sidebarRightTabs', 'sidebarRight'];

    function apply(ctx) {
      ensureStyles();
      const SidebarBody = createSidebarBody();
      const SettingsBody = createSettingsBody();
      const HeaderAction = createHeaderAction(ctx);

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
                description: () =>
                  'Cross-harness delegation & workflows · agy, codex, claude, dsh, grok & flow',
                icon: BraidEmblem,
              },
            ],
          }),
        'braid: sidebar tab type'
      );

      ctx.effect(
        () =>
          ctx.slots.inject('sidebar.right.pane.tab', () =>
            ctx.slots.register({ name: 'sidebar.right.pane.tab', key: TAB_ID }, SidebarBody)
          ),
        'braid: sidebar tab body'
      );

      ctx.effect(
        () =>
          ctx.slots.inject('sidebar.right.pane.tab.title', () =>
            ctx.slots.register({ name: 'sidebar.right.pane.tab.title', key: TAB_ID }, BraidTabTitle)
          ),
        'braid: sidebar tab title'
      );

      ctx.effect(
        () =>
          ctx.slots.inject('conversation.session.header.actions', () =>
            ctx.slots.register(
              {
                name: 'conversation.session.header.actions',
                id: 'braid-header-action',
                order: 16,
              },
              HeaderAction
            )
          ),
        'braid: session header button'
      );

      ctx.effect(
        () =>
          ctx.slots.inject('settings.section', () =>
            ctx.slots.register(
              {
                name: 'settings.section',
                id: 'braid',
                order: 26,
                label: () => 'Braid',
              },
              SettingsBody
            )
          ),
        'braid: settings section'
      );

      ctx.effect(
        () =>
          ctx.slots.inject('plugins.bundle.config', () =>
            ctx.slots.register(
              {
                name: 'plugins.bundle.config',
                key: 'braid',
                label: () => 'Braid',
              },
              SettingsBody
            )
          ),
        'braid: plugin bundle config'
      );
    }

    exports.apply = apply;
    exports.inject = inject;
    return module.exports;
  },
});
