/* Shared UI bridge contract: canonical control-action adapter and SSE stream lifecycle. */
function withTraj(body, opts) {
  for (const key of ['trajectoryId', 'executionId', 'recoveryRevision', 'approvalRevision']) {
    if (opts?.[key]) body[key] = opts[key];
  }
  return body;
}

function createControlAdapter(config) {
  const cfg = config || {};
  const inv = cfg.invoke;
  if (typeof inv !== 'function') {
    throw new Error('createControlAdapter requires an invoke(action, payload, opts) function');
  }
  const wrInv = typeof cfg.writeInvoke === 'function' ? cfg.writeInvoke : inv;
  const gR = { global: true };
  const gW = { global: true, write: true };
  const wR = { read: true };
  const wW = { write: true };
  const rd = (a, p) => inv(a, p, wR);
  const wr = (a, p) => wrInv(a, p, wW);
  const gr = (a, p) => inv(a, p, gR);
  const gw = (a, p) => inv(a, p, gW);
  const ids = (p) => p.ids || (p.id ? [p.id] : []);
  const jid = (p) => p.id || p.jobId;

  const steerKey = (p) => ({
    id: jid(p),
    trajectoryId: p.trajectoryId,
    executionId: p.executionId,
    operationId: p.operationId,
  });

  const adapter = {
    host: cfg.host || 'agy',
    fetchBoard(opts) {
      const p = opts || {};
      const b = withTraj({}, p);
      if (p.scope) b.scope = p.scope;
      return rd('list', b);
    },
    fetchDetail(jobId, opts) {
      const p = opts || {};
      const b = withTraj({ id: jobId, full: Boolean(p.full) }, p);
      if (p.timelineOnly || Number(p.sinceOffset) > 0) {
        b.sinceOffset = Math.max(0, Math.floor(Number(p.sinceOffset) || 0));
        b.timelineOnly = p.timelineOnly !== false;
      }
      return rd('detail', b);
    },
    fetchDiff: (id, o) => rd('diff', withTraj({ id, mode: o && o.mode }, o)),
    exportMarkdown: (id, o) =>
      rd('export-markdown', withTraj({ id, includeThread: !(o && o.includeThread === false) }, o)),
    handoffSummary: (id, o) => rd('handoff-summary', withTraj({ id }, o)),
    runDoctor: (o) => gr('doctor', o || {}),
    fetchUsage(o) {
      const p = o || {};
      const b = { allWorkspaces: Boolean(p.all) };
      if (p.days !== undefined) b.days = p.days;
      return gr('usage', b);
    },
    listTrajectories: () => gr('trajectories:list', {}),
    fetchTrajectoryJobs: (trajectoryId) => gr('trajectory:jobs', { trajectoryId }),
    deleteTrajectory(o) {
      const p = o || {};
      return gw('trajectory:delete', {
        trajectoryId: p.trajectoryId || p.id || '',
        includeExtras: Boolean(p.includeExtras),
        dryRun: Boolean(p.dryRun),
      });
    },
    openConfig: (o) => gr('open-config', o || {}),
    cancelJob: (id, o) =>
      wr('cancel', withTraj({ id, ...(o?.reconcileOnly === true && { reconcileOnly: true }) }, o)),
    deleteJobs(o) {
      const p = o || {};
      return wr(
        'delete',
        withTraj(
          {
            ids: ids(p),
            ...(p.selections !== undefined && { selections: p.selections }),
            includeThread: Boolean(p.includeThread),
            includeFlowChildren: Boolean(p.includeFlowChildren),
            cancelRunning: Boolean(p.cancelRunning),
          },
          p
        )
      );
    },
    archiveJobs(o) {
      const p = o || {};
      return wr(
        'archive',
        withTraj(
          { ids: ids(p), includeThread: p.includeThread !== false, archived: p.archived !== false },
          p
        )
      );
    },
    previewSteer: (p) => rd('steer:preview', { ...steerKey(p), prompt: p.prompt }),
    readSteerReceipt: (p) => rd('steer:receipt', steerKey(p)),
    steerJob: (p) =>
      wr('steer', {
        ...steerKey(p),
        prompt: p.prompt,
        previewId: p.previewId,
        confirmedWorkerId: p.confirmedWorkerId,
      }),
    continueJob(o) {
      const p = o || {};
      return wr(
        'continue',
        withTraj(
          {
            id: jid(p),
            prompt: p.prompt,
            timeout: p.timeout || undefined,
            model: p.model || undefined,
            effort: p.effort || undefined,
          },
          p
        )
      );
    },
    restartJob(o) {
      const p = o || {};
      return wr('restart', withTraj({ id: jid(p), timeout: p.timeout || undefined }, p));
    },
    retryCallback(o) {
      const p = o || {};
      return wr(
        'callback:retry',
        withTraj(
          { id: jid(p), kind: p.kind, ...(p.attemptId ? { attemptId: p.attemptId } : {}) },
          p
        )
      );
    },
    handoffJob(o) {
      const p = o || {};
      return wr(
        'handoff',
        withTraj(
          {
            id: jid(p),
            to: p.to,
            prompt: p.prompt || '',
            timeout: p.timeout || undefined,
            model: p.model || undefined,
            effort: p.effort || undefined,
          },
          p
        )
      );
    },
    forkJob(o) {
      const p = o || {};
      return wr(
        'fork',
        withTraj(
          {
            id: jid(p),
            ...(p.to ? { to: p.to } : {}),
            ...(p.prompt ? { prompt: p.prompt } : {}),
            ...(p.model ? { model: p.model } : {}),
            ...(p.effort ? { effort: p.effort } : {}),
            ...(p.timeout ? { timeout: p.timeout } : {}),
            ...(typeof p.readonly === 'boolean' ? { readonly: p.readonly } : {}),
            ...(p.worktree ? { worktree: p.worktree } : {}),
            ...(p.baseCommit ? { baseCommit: p.baseCommit } : {}),
            ...(p.mirrorEnv ? { mirrorEnv: Boolean(p.mirrorEnv) } : {}),
          },
          p
        )
      );
    },
    approveFlow(o) {
      const p = o || {};
      return wr(
        'flow:approve',
        withTraj(
          {
            flowId: p.flowId || p.id,
            ...(p.stageKey || p.stage ? { stageKey: p.stageKey || p.stage } : {}),
          },
          p
        )
      );
    },
    cancelFlow(o) {
      const p = o || {};
      return wr('flow:cancel', withTraj({ flowId: p.flowId || p.id }, p));
    },
    rerunFlow(o) {
      const p = o || {};
      return wr(
        'flow:rerun',
        withTraj(
          {
            flowId: p.flowId || p.id,
            fromStage: p.fromStage || p.stage || p.from_stage,
          },
          p
        )
      );
    },
    sendJob: (o) => wr('send', Object.assign({}, o || {})),
    setSessionNote: (o) =>
      wr('session:note', withTraj({ sessionKey: o && o.sessionKey, note: o && o.note }, o)),
    listWorktrees: (o) =>
      gr('worktree:list', withTraj({ allWorkspaces: Boolean(o && o.allWorkspaces) }, o)),
    async cleanupWorktree(o) {
      const p = o || {};
      try {
        return await wr(
          'worktree:cleanup',
          withTraj(
            { path: p.path || undefined, name: p.name || undefined, force: Boolean(p.force) },
            p
          )
        );
      } catch (e) {
        const out = {
          ok: false,
          dirty: Boolean(e && e.dirty),
          dirty_count: (e && e.dirty_count) || 0,
          error: (e && e.message) || 'Worktree cleanup failed.',
        };
        if (Array.isArray(e && e.active_jobs) && e.active_jobs.length > 0) {
          out.active_jobs = e.active_jobs;
        }
        return out;
      }
    },
    preflightWorktree(o) {
      const p = o || {};
      return gr(
        'worktree:preflight',
        withTraj(
          {
            name: p.name || undefined,
            path: p.path || undefined,
            target_ref: p.targetRef || p.target_ref || undefined,
          },
          p
        )
      );
    },
    listModels(o) {
      const p = o || {};
      const b = { refresh: Boolean(p.refresh), fast: Boolean(p.fast) };
      if (p.target) b.target = p.target;
      return gr('models', b);
    },
    saveConfig: (o) => {
      const p = o || {};
      return gw('config', { target: p.target, key: p.key, value: p.value });
    },
    getSettings: (o) => gr('settings:get', { includeTargets: Boolean(o && o.includeTargets) }),
    patchSettings: (patch, options) => gw('settings:patch', { ...options, patch }),
    getRoutingStatus: (o) => gr('routing:status', withTraj({}, o)),
    previewRouting: (payload) => gr('routing:preview', payload || {}),
    resetRoutingState: (o) => gw('routing:reset', o || {}),
    checkUpdate: () => wr('update:check', {}),
    applyUpdate: (o) => wr('update:apply', o || {}),
  };

  if (cfg.overrides && typeof cfg.overrides === 'object') Object.assign(adapter, cfg.overrides);
  return adapter;
}

function controlTimeoutMs(action, payload, fallback = 30000) {
  return ['doctor', 'update:apply', 'steer', 'cancel'].includes(action) ||
    (action === 'models' && (payload?.refresh || !payload?.fast))
    ? 90000
    : fallback;
}

function createSseSubscriber(config) {
  const cfg = config || {};
  const { onChange, onStatus } = cfg;
  if (typeof onChange !== 'function') return () => {};
  const ms = Number(cfg.readyTimeoutMs) > 0 ? Number(cfg.readyTimeoutMs) : 4000;
  const rmL = typeof cfg.onLocalListener === 'function' ? cfg.onLocalListener(onChange) : null;
  let es = null;
  let rt = null;
  let lastUrl = null;
  const st = { closed: false, disabled: false, errorStreak: 0 };

  const clr = () => {
    if (!rt) return;
    clearTimeout(rt);
    rt = null;
  };
  const close = () => {
    clr();
    if (!es) return;
    if (typeof onStatus === 'function') onStatus(false);
    try {
      es.close();
    } catch {}
    es = null;
  };
  const retry = () => {
    close();
    if (st.closed || st.disabled) return;
    const delay = Math.min(30000, 1000 * 2 ** Math.min(5, st.errorStreak++));
    rt = setTimeout(open, delay);
  };
  const open = () => {
    close();
    if (st.closed || st.disabled) return;
    if (typeof document !== 'undefined' && document.hidden === true) return;
    if (typeof window === 'undefined' || typeof window.EventSource !== 'function') return;
    if (typeof cfg.isReadyToConnect === 'function' && !cfg.isReadyToConnect()) return;
    const url = typeof cfg.buildUrl === 'function' ? cfg.buildUrl() : '';
    if (!url) return;
    lastUrl = url;
    try {
      const next = new window.EventSource(url);
      es = next;
      const cur = () => es === next;
      const ready = () => {
        // 只在首次就绪或断线恢复时通知，持续的时间线事件不能推迟 worker 复查。
        if (!cur() || (!rt && !st.errorStreak)) return;
        clr();
        st.errorStreak = 0;
        if (typeof onStatus === 'function') onStatus(true);
      };
      rt = setTimeout(() => {
        if (!cur()) return;
        retry();
      }, ms);
      next.addEventListener('ready', ready);
      next.addEventListener('board_changed', (ev) => {
        if (!cur()) return;
        ready();
        let data = null;
        try {
          data = ev && ev.data ? JSON.parse(ev.data) : null;
        } catch {}
        onChange(data);
      });
      if (typeof cfg.onAttachSource === 'function') cfg.onAttachSource(next, st, close, cur);
      else {
        next.addEventListener('evicted', () => {
          if (!cur()) return;
          st.disabled = true;
          close();
        });
      }
      next.addEventListener('error', () => {
        if (!cur()) return;
        if (st.errorStreak || next.readyState === 2) retry();
        else {
          st.errorStreak++;
          onStatus?.(false);
        }
      });
    } catch {
      retry();
    }
  };
  const onVis = () => {
    if (st.closed || st.disabled) return;
    if (typeof document !== 'undefined' && document.hidden === true) close();
    else if (!es) open();
  };
  const onEnd = () => {
    st.closed = true;
    close();
  };
  if (typeof document !== 'undefined' && document.addEventListener) {
    document.addEventListener('visibilitychange', onVis);
  }
  if (typeof window !== 'undefined' && window.addEventListener) {
    window.addEventListener('pagehide', onEnd);
    window.addEventListener('beforeunload', onEnd);
  }
  const rmW =
    typeof cfg.onConnectedUrlChanged === 'function'
      ? cfg.onConnectedUrlChanged(() => {
          if (st.closed || st.disabled) return;
          const nextUrl = typeof cfg.buildUrl === 'function' ? cfg.buildUrl() : '';
          if (nextUrl === lastUrl && es) return;
          st.errorStreak = 0;
          open();
        })
      : null;

  open();

  const off = () => {
    st.closed = true;
    if (typeof rmL === 'function') rmL();
    if (typeof rmW === 'function') rmW();
    if (typeof cfg.onExtraCleanup === 'function') cfg.onExtraCleanup();
    if (typeof document !== 'undefined' && document.removeEventListener) {
      document.removeEventListener('visibilitychange', onVis);
    }
    if (typeof window !== 'undefined' && window.removeEventListener) {
      window.removeEventListener('pagehide', onEnd);
      window.removeEventListener('beforeunload', onEnd);
    }
    const had = Boolean(es);
    close();
    if (!had && typeof onStatus === 'function') onStatus(false);
  };
  off.reconnect = (reset) => {
    if (st.closed || st.disabled) return;
    if (reset) st.errorStreak = 0;
    open();
  };
  off.revive = () => {
    if (st.closed || !st.disabled || es) return;
    st.disabled = false;
    st.errorStreak = 0;
    open();
  };
  return off;
}
