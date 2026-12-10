/* global window, document, fetch, setTimeout, clearTimeout */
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
      const line = (x1, y1, x2, y2, stroke, width) =>
        h('line', { x1, y1, x2, y2, stroke, strokeWidth: width, strokeLinecap: 'round' });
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
        h('rect', { width: 64, height: 64, rx: 15, fill: '#15192A' }),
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
          line(-16.5, -7.5, 16.5, -7.5, '#F07167', 7.4),
          line(-16.5, 7.5, 16.5, 7.5, '#2EC4B6', 7.4),
          line(-7.5, -16.5, -7.5, 16.5, '#4EA8DE', 7.4),
          line(7.5, -16.5, 7.5, 16.5, '#F4B942', 7.4),
          line(-13.5, -7.5, -1.5, -7.5, '#15192A', 11.8),
          line(-16.5, -7.5, 1.5, -7.5, '#F07167', 7.4),
          line(7.5, -13.5, 7.5, -1.5, '#15192A', 11.8),
          line(7.5, -16.5, 7.5, 1.5, '#F4B942', 7.4),
          line(1.5, 7.5, 13.5, 7.5, '#15192A', 11.8),
          line(-1.5, 7.5, 16.5, 7.5, '#2EC4B6', 7.4),
          line(-7.5, 1.5, -7.5, 13.5, '#15192A', 11.8),
          line(-7.5, -1.5, -7.5, 16.5, '#4EA8DE', 7.4)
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
      return function BraidHeaderAction(_props) {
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

    const localEventListeners = new Set();
    const MUTATING_CTL_ACTIONS = new Set([
      'cancel',
      'delete',
      'archive',
      'continue',
      'restart',
      'handoff',
      'worktree:cleanup',
      'workflow:approve',
      'config',
      'settings:patch',
      'trajectory:delete',
    ]);

    function emitLocalBoardChange(payload) {
      for (const fn of localEventListeners) {
        try {
          fn(payload);
        } catch {
          /* ignore listener errors */
        }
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
        const err = new Error(msg);
        // 409 dirty worktree: keep the counts so the caller can offer a forced retry.
        if (parsed && typeof parsed === 'object' && parsed.dirty) {
          err.dirty = true;
          err.dirty_count = parsed.dirty_count || 0;
        }
        throw err;
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('Unexpected non-JSON response from Braid API');
      }
      if (parsed.ok && payload && MUTATING_CTL_ACTIONS.has(payload.action)) {
        emitLocalBoardChange({
          type: 'board_changed',
          reason: payload.action,
          jobId: payload.id || payload.jobId || payload.flowId || null,
          ts: Date.now(),
        });
      }
      return parsed;
    }

    function buildDshAdapter(sessionRef, inputActionsRef, listenersRef, adapterOpts) {
      const allowFallbackLatest = Boolean(adapterOpts && adapterOpts.allowFallbackLatest);
      const getSid = () => (sessionRef && sessionRef.current) || null;
      // Sessionless mounts read the newest live session, but writes must not follow that moving
      // target: the last board response pins the trajectory every mutation operates on.
      const resolveSid = () => getSid();
      // Sessionless views have no live session id, so the pinned one keeps reads and the SSE
      // stream on the workspace they actually rendered.
      const pinnedSid = () => getSid() || pinnedSessionId;
      const fallbackPayload = () => (allowFallbackLatest ? { fallbackLatest: true } : {});
      const withFallback = (payload) => Object.assign(payload, fallbackPayload());
      const ctlOpts = (allowSessionless) => ({
        allowSessionless: Boolean(allowSessionless) || allowFallbackLatest,
      });
      let pinnedTrajectoryId = null;
      let pinnedSessionId = null;
      let reviveSse = null;
      const pinBoard = (res) => {
        if (getSid()) {
          pinnedTrajectoryId = null;
          pinnedSessionId = null;
          return res;
        }
        // Sessionless mounts pin the board they rendered: a newer session must not drift them.
        const prevTraj = pinnedTrajectoryId;
        const prevSid = pinnedSessionId;
        if (res && res.trajectory_id !== undefined) pinnedTrajectoryId = res.trajectory_id || null;
        // A fallback transition must not retain a stale pin.
        if (res) pinnedSessionId = res.resolved_session_id || null;
        // SSE may have been disabled by a 404 before any workspace resolved; retry once pinned.
        if (reviveSse && (pinnedTrajectoryId !== prevTraj || pinnedSessionId !== prevSid))
          reviveSse();
        return res;
      };
      const hasPin = () => Boolean(getSid() || pinnedSessionId || pinnedTrajectoryId);
      // Reads and writes follow the pinned session first, then the pinned trajectory, so an
      // open workbench never silently retargets another workspace.
      const pinnedCtl = (payload, explicitTraj) => {
        const sid = getSid() || pinnedSessionId;
        const traj = explicitTraj || pinnedTrajectoryId || undefined;
        const body =
          sid || traj ? Object.assign(payload, { trajectoryId: traj }) : withFallback(payload);
        return postBraidCtl(sid, body, ctlOpts(Boolean(traj)));
      };
      const postWrite = (p, extra) => {
        if (!hasPin() && !(p && p.trajectoryId)) {
          return { ok: false, error: 'Open a conversation session to change tasks.' };
        }
        return pinnedCtl(Object.assign({}, extra), p && p.trajectoryId);
      };
      return {
        host: 'dsh',
        getInitialState() {
          return { workspaceLabel: '', sessionId: resolveSid() };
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
          if (!resolveSid() && !allowFallbackLatest) {
            return {
              workspace: '',
              caller_session_id: null,
              jobs: [],
              notice: 'Open a conversation session to view workspace tasks.',
            };
          }
          return pinBoard(
            await postBraidCtl(
              resolveSid(),
              withFallback({ action: 'list', scope }),
              ctlOpts(false)
            )
          );
        },
        async fetchDetail(jobId, opts) {
          const p = opts || {};
          const trajId = p.trajectoryId ? p.trajectoryId : undefined;
          if (!hasPin() && !trajId && !allowFallbackLatest) return { ok: false };
          const payload = { action: 'detail', id: jobId, full: Boolean(p.full) };
          // Incremental detail: only the events appended since the client's last snapshot.
          if (p.timelineOnly || Number(p.sinceOffset) > 0) {
            payload.sinceOffset = Math.max(0, Math.floor(Number(p.sinceOffset) || 0));
            payload.timelineOnly = p.timelineOnly !== false;
          }
          return pinnedCtl(payload, trajId);
        },
        async fetchDiff(jobId, opts) {
          const trajId = opts && opts.trajectoryId ? opts.trajectoryId : undefined;
          if (!hasPin() && !trajId && !allowFallbackLatest) {
            return { ok: false, files: [], diff: '' };
          }
          return pinnedCtl({ action: 'diff', id: jobId }, trajId);
        },
        async exportMarkdown(jobId, opts) {
          const trajId = opts && opts.trajectoryId ? opts.trajectoryId : undefined;
          if (!hasPin() && !trajId && !allowFallbackLatest) {
            return { ok: false, error: 'No active DSH session.' };
          }
          return pinnedCtl(
            {
              action: 'export-markdown',
              id: jobId,
              includeThread: !(opts && opts.includeThread === false),
            },
            trajId
          );
        },
        subscribeEvents(onChange, onStatus) {
          if (typeof onChange !== 'function') return () => {};
          localEventListeners.add(onChange);
          let es = null;
          let closed = false;
          let disabled = false;
          let errorStreak = 0;
          let readyTimer = null;
          const clientId = `dsh-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

          const clearReadyTimer = () => {
            if (!readyTimer) return;
            clearTimeout(readyTimer);
            readyTimer = null;
          };

          const closeEs = () => {
            clearReadyTimer();
            if (typeof onStatus === 'function') onStatus(false);
            if (!es) return;
            try {
              es.close();
            } catch {}
            es = null;
          };

          const connectEs = () => {
            closeEs();
            if (
              closed ||
              disabled ||
              (typeof document !== 'undefined' && document.hidden === true) ||
              typeof window === 'undefined' ||
              typeof window.EventSource !== 'function'
            ) {
              return;
            }
            const sid = pinnedSid();
            const traj = getSid() ? null : pinnedTrajectoryId;
            if (!sid && !traj && !allowFallbackLatest) return;
            const q = new window.URLSearchParams();
            if (sid) q.set('sessionId', sid);
            if (traj) q.set('trajectoryId', traj);
            if (!sid && !traj && allowFallbackLatest) q.set('fallbackLatest', '1');
            q.set('clientId', clientId);
            try {
              const nextEs = new window.EventSource(`api/braid/events?${q.toString()}`);
              es = nextEs;
              const markReady = () => {
                if (es !== nextEs) return;
                clearReadyTimer();
                errorStreak = 0;
                if (typeof onStatus === 'function') onStatus(true);
              };
              readyTimer = setTimeout(() => {
                if (es !== nextEs) return;
                disabled = true;
                closeEs();
              }, 4000);
              nextEs.addEventListener('ready', markReady);
              nextEs.addEventListener('board_changed', (ev) => {
                markReady();
                let data = null;
                try {
                  data = ev && ev.data ? JSON.parse(ev.data) : null;
                } catch {}
                onChange(data);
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
                // Degrade cleanly to visibility-gated polling if host proxy doesn't stream SSE.
                if (errorStreak >= 2) {
                  disabled = true;
                  closeEs();
                }
              });
            } catch {
              closeEs();
            }
          };

          const onSessionPatch = () => {
            if (closed || disabled) return;
            errorStreak = 0;
            connectEs();
          };
          reviveSse = () => {
            if (closed || !disabled || es) return;
            disabled = false;
            errorStreak = 0;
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
          if (listenersRef && listenersRef.current) listenersRef.current.add(onSessionPatch);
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
            reviveSse = null;
            localEventListeners.delete(onChange);
            if (listenersRef && listenersRef.current) listenersRef.current.delete(onSessionPatch);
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
            closeEs();
          };
        },
        async runDoctor() {
          return postBraidCtl(
            getSid(),
            {
              action: 'doctor',
              ...(pinnedTrajectoryId ? { trajectoryId: pinnedTrajectoryId } : {}),
            },
            { allowSessionless: true }
          );
        },
        async fetchUsage(opts) {
          return postBraidCtl(
            pinnedSid(),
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
            pinnedSid(),
            { action: 'trajectories:list' },
            { allowSessionless: true }
          );
        },
        async fetchTrajectoryJobs(trajectoryId) {
          return postBraidCtl(
            resolveSid(),
            { action: 'trajectory:jobs', trajectoryId },
            { allowSessionless: true }
          );
        },
        async deleteTrajectory(opts) {
          const p = opts || {};
          return postBraidCtl(
            pinnedSid(),
            {
              action: 'trajectory:delete',
              trajectoryId: p.trajectoryId || p.id || '',
              includeExtras: Boolean(p.includeExtras),
              dryRun: Boolean(p.dryRun),
            },
            { allowSessionless: true }
          );
        },
        async openConfig() {
          return postBraidCtl(getSid(), { action: 'open-config' }, { allowSessionless: true });
        },
        async cancelJob(jobId, opts) {
          return postWrite(opts, { action: 'cancel', id: jobId });
        },
        async deleteJobs(opts) {
          const p = opts || {};
          return postWrite(p, {
            action: 'delete',
            ids: p.ids || (p.id ? [p.id] : []),
            includeThread: Boolean(p.includeThread),
            includeFlowChildren: Boolean(p.includeFlowChildren),
            cancelRunning: Boolean(p.cancelRunning),
          });
        },
        async archiveJobs(opts) {
          const p = opts || {};
          return postWrite(p, {
            action: 'archive',
            ids: p.ids || (p.id ? [p.id] : []),
            includeThread: p.includeThread !== false,
            includeFlowChildren: Boolean(p.includeFlowChildren),
            archived: p.archived !== false,
          });
        },
        async approveWorkflowStage(opts) {
          const p = opts || {};
          return postWrite(p, {
            action: 'workflow:approve',
            flowId: p.flowId,
            stageKey: p.stageKey,
          });
        },
        async continueJob(opts) {
          const p = opts || {};
          return postWrite(p, {
            action: 'continue',
            id: p.id || p.jobId,
            prompt: p.prompt,
            timeout: p.timeout || undefined,
          });
        },
        async restartJob(opts) {
          const p = opts || {};
          return postWrite(p, {
            action: 'restart',
            id: p.id || p.jobId,
            timeout: p.timeout || undefined,
          });
        },
        async handoffJob(opts) {
          const p = opts || {};
          return postWrite(p, {
            action: 'handoff',
            id: p.id || p.jobId,
            to: p.to,
            prompt: p.prompt || '',
            timeout: p.timeout || undefined,
          });
        },
        async cleanupWorktree(opts) {
          const p = opts || {};
          try {
            return await postWrite(p, {
              action: 'worktree:cleanup',
              path: p.path || undefined,
              name: p.name || undefined,
              force: Boolean(p.force),
            });
          } catch (err) {
            return {
              ok: false,
              dirty: Boolean(err && err.dirty),
              dirty_count: (err && err.dirty_count) || 0,
              error: (err && err.message) || 'Worktree cleanup failed.',
            };
          }
        },
        async listModels({ refresh, target, fast } = {}) {
          const payload = {
            action: 'models',
            refresh: Boolean(refresh),
            fast: Boolean(fast),
          };
          if (target) payload.target = target;
          return postBraidCtl(pinnedSid(), payload, { allowSessionless: true });
        },
        async saveConfig({ target, key, value }) {
          return postBraidCtl(
            pinnedSid(),
            { action: 'config', target, key, value },
            { allowSessionless: true }
          );
        },
        async getSettings(opts) {
          return postBraidCtl(
            pinnedSid(),
            {
              action: 'settings:get',
              includeTargets: Boolean(opts && opts.includeTargets),
              ...(pinnedTrajectoryId ? { trajectoryId: pinnedTrajectoryId } : {}),
            },
            { allowSessionless: true }
          );
        },
        async patchSettings(patch) {
          return postBraidCtl(
            pinnedSid(),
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

    function createWorkbenchBody() {
      function BraidWorkbenchMount(props) {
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
          if (!node || !BraidBoard || typeof BraidBoard.mountWorkbench !== 'function') {
            return undefined;
          }
          const adapter = buildDshAdapter(sessionRef, inputActionsRef, listenersRef, {
            allowFallbackLatest: true,
          });
          const instance = BraidBoard.mountWorkbench(node, adapter);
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

      return function BraidWorkbenchBody(props) {
        return h(BraidErrorBoundary, null, h(BraidWorkbenchMount, props));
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
          const adapter = buildDshAdapter(null, null, null, { allowFallbackLatest: true });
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
      const WorkbenchBody = createWorkbenchBody();
      const HeaderAction = createHeaderAction(ctx);
      const renderEmblem = (owner = {}) => h(BraidEmblem, { size: owner.size ?? 16 });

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
          ctx.slots.inject('main', () =>
            ctx.slots.register({ name: 'main', key: 'braid' }, WorkbenchBody)
          ),
        'braid: main workbench view'
      );

      ctx.effect(
        () =>
          ctx.slots.inject('sidebar.panellist', () =>
            ctx.slots.register(
              { name: 'sidebar.panellist', id: 'braid', order: 18, label: () => 'Braid' },
              renderEmblem
            )
          ),
        'braid: left sidebar panel entry'
      );

      ctx.effect(
        () =>
          ctx.slots.inject('settings.section.icon', () =>
            ctx.slots.register({ name: 'settings.section.icon', id: 'braid' }, renderEmblem)
          ),
        'braid: settings section icon'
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
