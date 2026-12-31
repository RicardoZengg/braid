// A drawer can be closed and reopened on the same adapter while a write is still in flight.
const settingsOrderWrites = new WeakMap();

/* Settings data/action factory: config reads, patches, doctor scan and trajectory flows. */
function createSettingsData(ctx) {
  const { st, mpState, adapter, host, root, t, onSettingsChanged } = ctx;
  const render = () => ctx.render();
  let mpInstance = null;
  const order = createSettingsOrder(
    ctx,
    (key) => {
      if (key) mpInstance?.render(true);
      else render();
    },
    () => mpInstance?.flushDeferredDragRender()
  );

  function ensureModelPicker(slotMap, savedSlotMap) {
    if (!mpInstance) {
      mpInstance = createModelPicker({
        state: mpState,
        order,
        adapter,
        host,
        root,
        scrollEl: root,
        slotMap,
        savedSlotMap,
        t,
        isTargetEnabled: (id) => st.enabledAgents[id] !== false,
        onMenuClosed: () => {
          if (!st.pendingRender || st.destroyed) return false;
          st.pendingRender = false;
          render();
          return true;
        },
        onRefreshStateChange: (busy) => {
          if (ctx.refModelsBtnRef) ctx.refModelsBtnRef.disabled = Boolean(busy);
        },
      });
      void mpInstance.ensureLoaded(false);
    } else {
      mpInstance.setSlots(slotMap);
      mpInstance.setSavedSlots(savedSlotMap);
    }
    mpState.lang = st.lang;
    ctx.refreshModel = mpInstance.retryProbe;
    mpInstance.render(true);
  }

  function clearDelConfirm() {
    if (st.deleteConfirmTimer) {
      clearTimeout(st.deleteConfirmTimer);
      st.deleteConfirmTimer = null;
    }
    st.deleteConfirmKey = null;
  }

  async function loadSettings(includeTargets) {
    if (st.destroyed) return null;
    if (!adapter || !adapter.getSettings) {
      st.loading = false;
      render();
      return null;
    }
    const orderRevision = order.beginRead();
    let res = null;
    st.loadError = '';
    try {
      const pending = settingsOrderWrites.get(adapter);
      if (st.loading && pending?.size) {
        await Promise.all(pending.values());
        if (st.destroyed) return null;
      }
      res = await adapter.getSettings({ includeTargets: Boolean(includeTargets) });
      if (st.destroyed) return null;
      if (res && res.ok) {
        st.config = res.config || {};
        st.configPath = res.config_path || '';
        if (res.enabled_agents && typeof res.enabled_agents === 'object') {
          st.enabledAgents = Object.assign(defaultEnabledAgents(), res.enabled_agents);
        }
        order.read(res, orderRevision);
        if (res.config && res.config.ui) {
          st.uiPrefs = Object.assign({}, st.uiPrefs, res.config.ui);
          if (res.config.ui.palette) st.palette = res.config.ui.palette;
          if (res.config.ui.theme) st.themeMode = res.config.ui.theme;
          applyBraidAppearance(st.palette, st.themeMode, root);
        }
        if (res.targets) st.targets = res.targets;
        st.updateInfo = res.update || null;
        patchSharedUi({
          updateAvailable: Boolean(res.update && res.update.update_available),
          latestVersion: (res.update && res.update.latest_version) || null,
        });
      } else if (res) {
        st.loadError = res.error || res.message || t().setLoadFailed;
      }
    } catch (err) {
      // Never leave the panel silently empty: a failed read keeps the reason for the warning bar.
      if (!st.destroyed) st.loadError = (err && err.message) || t().setLoadFailed;
    } finally {
      st.loading = false;
      if (!st.destroyed) {
        if (mpInstance && mpInstance.hasOpenMenu()) {
          st.pendingRender = true;
        } else {
          render();
        }
      }
    }
    return res;
  }

  async function runDoctorScan() {
    if (st.destroyed) return;
    if (st.scanning || !adapter || !adapter.runDoctor) return;
    st.scanning = true;
    render();
    try {
      const res = await adapter.runDoctor();
      if (!st.destroyed && res && res.ok) {
        st.targets = res.targets || st.targets;
        st.contracts = res.contracts || {};
        st.dshConfigDrift = res.dsh_config_drift || null;
        showBraidToast(t().setScanDone, 'ok');
      }
    } catch (err) {
      showBraidToast((err && err.message) || t().setSaveErrToast, 'error');
    } finally {
      st.scanning = false;
      if (!st.destroyed) render();
    }
  }

  async function applyPatch(patch, silent, field) {
    if (st.destroyed) return false;
    if (!adapter || !adapter.patchSettings) return false;
    st.saving = true;
    try {
      const res = await adapter.patchSettings(patch);
      if (st.destroyed) return false;
      if (!res?.ok) throw new Error(res?.error || t().setSaveErrToast);
      if (res.config) st.config = res.config;
      if (res.config && res.config.ui) {
        st.uiPrefs = Object.assign({}, st.uiPrefs, res.config.ui);
      }
      if (res.enabled_agents) {
        st.enabledAgents = Object.assign(defaultEnabledAgents(), res.enabled_agents);
      }
      if (!silent) showBraidToast(t().setSavedToast, 'ok');
      if (typeof onSettingsChanged === 'function') onSettingsChanged(res);
      if (!field) render();
      return true;
    } catch (err) {
      if (field) field.invalidTimeout = /invalid timeouts\.(send|ask)\b/u.test(err?.message);
      else showBraidToast((err && err.message) || t().setSaveErrToast, 'error');
      return false;
    } finally {
      st.saving = false;
    }
  }

  // Each response contains a full config snapshot. Keep writes in edit order.
  let runtimeWrite = Promise.resolve();
  function saveRuntimeField(key, value, patch) {
    const draft = { value, pending: true };
    st.runtimeDrafts.set(key, draft);
    runtimeWrite = runtimeWrite.then(async () => {
      const saved = await applyPatch(patch, false, draft);
      if (st.destroyed || st.runtimeDrafts.get(key) !== draft) return;
      if (saved) st.runtimeDrafts.delete(key);
      else draft.pending = false;
      if (st.activeTab === 'runtime') render();
    });
  }

  function storeUpdateInfo(info) {
    st.updateInfo = info;
    patchSharedUi({
      updateAvailable: Boolean(info && info.update_available),
      latestVersion: (info && info.latest_version) || null,
    });
  }

  async function checkUpdate() {
    if (st.destroyed) return;
    if (!adapter || typeof adapter.checkUpdate !== 'function') return;
    st.updateChecking = true;
    render();
    try {
      const res = await adapter.checkUpdate();
      if (st.destroyed) return;
      const info = res && res.update ? res.update : null;
      if (!info) {
        showBraidToast((res && res.error) || t().setUpdateCheckErrToast, 'error');
        return;
      }
      storeUpdateInfo(info);
      if (info.update_available) {
        showBraidToast(t().setUpdateAvailableToast(info.latest_version), 'ok');
      } else if (info.error) {
        showBraidToast(t().setUpdateCheckErrToast, 'error');
      } else {
        showBraidToast(t().setUpdateUpToDateToast, 'ok');
      }
    } catch (err) {
      if (!st.destroyed)
        showBraidToast((err && err.message) || t().setUpdateCheckErrToast, 'error');
    } finally {
      st.updateChecking = false;
      if (!st.destroyed) render();
    }
  }

  async function applyUpdate() {
    if (st.destroyed) return;
    if (!adapter || typeof adapter.applyUpdate !== 'function') return;
    st.updateApplying = true;
    render();
    try {
      const version = (st.updateInfo && st.updateInfo.latest_version) || null;
      const res = await adapter.applyUpdate({ version });
      if (st.destroyed) return;
      st.updateApplyResult = res || null;
      if (res && res.ok) {
        showBraidToast(t().setUpdateAppliedToast, 'ok');
      } else {
        showBraidToast(t().setUpdateApplyErrToast, 'error');
      }
    } catch (err) {
      if (!st.destroyed) {
        const downgraded = Boolean(err && (err.downgraded || err.status === 409));
        st.updateApplyResult = {
          ok: false,
          downgraded,
          error: (err && err.message) || t().setUpdateApplyErrToast,
        };
        if (downgraded && st.updateInfo) st.updateInfo.can_auto_update = false;
        showBraidToast(
          downgraded ? t().setUpdateDowngradedToast : t().setUpdateApplyErrToast,
          downgraded ? 'info' : 'error'
        );
      }
    } finally {
      st.updateApplying = false;
      if (!st.destroyed) render();
    }
  }

  async function handleOpenConfig() {
    if (adapter && adapter.openConfig) {
      try {
        const res = await adapter.openConfig();
        if (res && res.ok) {
          showBraidToast(res.path || t().setOpenConfigBtn, 'ok');
          return;
        }
      } catch {
        /* fallback to inline JSON view */
      }
    }
    st.activeTab = 'runtime';
    st.showConfigJson = true;
    render();
  }

  function renderSessions() {
    if (!st.destroyed && st.activeTab === 'sessions') render();
  }

  // null 是全局摘要；每个明细有独立的在途请求。写入使旧请求失效，多次写入只补读一次。
  async function readSessions(id, opts = {}) {
    if (st.destroyed || !adapter) return;
    const summary = id === null;
    if (summary ? !adapter.listTrajectories : !adapter.fetchTrajectoryJobs) return;
    const active = st.trajLoading.get(id);
    if (active) {
      if (opts.changed) active.stale = true;
      return;
    }
    const request = { stale: false };
    st.trajLoading.set(id, request);
    if (!opts.silent) renderSessions();
    try {
      const res = summary
        ? await adapter.listTrajectories()
        : await adapter.fetchTrajectoryJobs(id);
      if (st.destroyed || request.stale) return;
      if (!res?.ok || !Array.isArray(summary ? res.trajectories : res.jobs)) {
        throw new Error(res?.error || t().setSessionsRefreshFailed);
      }
      if (res.session_titles) Object.assign(st.sessionTitles, res.session_titles);
      if (summary) {
        const first = !st.trajectories;
        st.trajectories = res.trajectories;
        if (first && res.trajectories.length) {
          const active = res.trajectories.find((x) => x.is_active) || res.trajectories[0];
          st.expandedProjs.add(active.id);
          void loadTrajectoryJobs(active.id, { silent: true });
        } else if (opts.refreshExpanded) {
          for (const traj of res.trajectories) {
            if (st.expandedProjs.has(traj.id) || st.sessionSearch.trim()) {
              void loadTrajectoryJobs(traj.id, { silent: true });
            }
          }
        }
      } else {
        const previous = st.trajJobs.get(id);
        const live = new Set(res.jobs.map((job) => job.id));
        if (res.jobs.some((job) => st.removedJobs.get(id)?.has(job.id))) {
          throw new Error(t().setSessionsRefreshFailed);
        }
        st.removedJobs.delete(id);
        st.checkingJobs.delete(id);
        for (const selected of st.selectedJobs.get(id) || []) {
          if (!live.has(selected)) st.selectedJobs.get(id).delete(selected);
        }
        st.trajJobs.set(id, res.jobs);
        const tree = resolveSessionTree(res, res.jobs);
        st.trajTrees.set(id, tree);
        if (res.caller_session_id) st.currentSessionId = res.caller_session_id;
        if (!previous) {
          const groups = groupJobsBySession(
            res.jobs,
            st.sessionTitles,
            st.currentSessionId,
            t(),
            tree
          );
          if (groups.length) st.expandedSessions.add(`${id}::${groups[0].key}`);
        } else {
          const gone = previous.filter((job) => !live.has(job.id)).map((job) => job.id);
          if (gone.length) notifyRemoved(id, gone);
        }
      }
      st.readErrors.delete(id);
    } catch (err) {
      if (!st.destroyed && !request.stale) st.readErrors.set(id, err?.message);
    } finally {
      st.trajLoading.delete(id);
      if (!st.destroyed && request.stale) {
        if (summary || st.trajectories?.some((traj) => traj.id === id)) {
          void readSessions(id, { silent: true });
        }
      } else renderSessions();
    }
  }

  function loadTrajectories(opts) {
    return readSessions(null, opts);
  }

  function loadTrajectoryJobs(id, opts) {
    return readSessions(id, opts);
  }

  function reconcileJobs(id) {
    const opts = { silent: true, changed: true };
    void loadTrajectoryJobs(id, opts);
    void loadTrajectories(opts);
  }

  async function loadWorktrees(opts) {
    if (st.destroyed) return;
    if (typeof adapter?.listWorktrees !== 'function') return;
    if (st.worktreesLoading) {
      if (opts?.changed) st.worktreesLoading.stale = true;
      return;
    }
    const request = { stale: false };
    st.worktreesLoading = request;
    if (!opts?.silent) renderSessions();
    try {
      const res = await adapter.listWorktrees({ allWorkspaces: true });
      if (st.destroyed || request.stale) return;
      if (!res?.ok || !Array.isArray(res.worktrees)) throw new Error(res?.error);
      st.worktrees = res.worktrees;
      st.worktreesFailed = false;
    } catch {
      if (!st.destroyed && !request.stale) st.worktreesFailed = true;
    } finally {
      st.worktreesLoading = null;
      if (request.stale) void loadWorktrees({ silent: true });
      else renderSessions();
    }
  }

  function notifyRemoved(trajectoryId, ids) {
    for (const id of ids) st.deleteReasons.delete(`${trajectoryId}:${id}`);
    patchSharedUi({ jobsRemoved: { trajectoryId, ids: new Set(ids) } });
    if (st.worktreesLoading || st.worktrees?.some((wt) => wt.trajectory_id === trajectoryId)) {
      void loadWorktrees({ changed: true, silent: true });
    }
  }

  function removeConfirmed(id, deleted) {
    const jobs = st.trajJobs.get(id) || [];
    const removed = jobs.filter((job) => deleted.has(job.id));
    const remaining = jobs.filter((job) => !deleted.has(job.id));
    const pending = st.removedJobs.get(id) || new Set();
    for (const jobId of deleted) {
      pending.add(jobId);
      st.selectedJobs.get(id)?.delete(jobId);
    }
    st.removedJobs.set(id, pending);
    st.trajJobs.set(id, remaining);
    st.trajTrees.set(id, pruneSessionTree(st.trajTrees.get(id), remaining));
    const traj = st.trajectories.find((item) => item.id === id);
    if (traj) {
      const updated = { ...traj, total: Math.max(0, (traj.total ?? jobs.length) - deleted.size) };
      for (const job of removed) {
        if (updated[job.status] > 0) updated[job.status]--;
        if (job.archived_at && updated.archived > 0) updated.archived--;
      }
      st.trajectories = st.trajectories.map((item) => (item === traj ? updated : item));
    }
    if (st.worktrees) {
      st.worktrees = st.worktrees.map((item) => {
        if (item.trajectory_id !== id) return item;
        const gone = removed.filter(
          (job) =>
            job.worktree_name === item.name ||
            (item.path && job.workspace_root === item.path) ||
            job.id === item.latest_job_id ||
            item.running_job_ids?.includes(job.id)
        );
        if (!gone.length) return item;
        return {
          ...item,
          job_count: Math.max(0, item.job_count - gone.length),
          running_count: Math.max(
            0,
            (item.running_count || 0) - gone.filter((j) => j.status === 'running').length
          ),
        };
      });
    }
    notifyRemoved(id, deleted);
  }

  function deleteBusy(id, jobId) {
    return st.deletingJobs.has(`${id}:${jobId}`) || st.checkingJobs.get(id)?.has(jobId);
  }

  function deleteSelection(trajId, job) {
    if (!job || job._ambiguous || job.recovery?.blocked || st.readErrors.has(trajId)) return null;
    const { trajectoryId, executionId, recoveryRevision } = recoveryTarget(job);
    if (
      trajectoryId !== trajId ||
      job.trajectory_id !== trajId ||
      !executionId ||
      !recoveryRevision
    )
      return null;
    return { id: job.id, executionId, recoveryRevision };
  }

  async function deleteTrajJobs(trajId, selections, cancelRunning) {
    if (st.destroyed || !adapter?.deleteJobs || !selections.length) return;
    const ids = selections.map((item) => item?.id);
    const live = new Map((st.trajJobs.get(trajId) || []).map((job) => [job.id, job]));
    const matches = () =>
      selections.every((item) => {
        const current = deleteSelection(trajId, live.get(item?.id));
        return (
          current &&
          current.executionId === item.executionId &&
          current.recoveryRevision === item.recoveryRevision
        );
      });
    if (!matches() || new Set(ids).size !== ids.length) return reconcileJobs(trajId);
    if (ids.some((id) => deleteBusy(trajId, id))) return;
    for (const id of ids) {
      st.deletingJobs.add(`${trajId}:${id}`);
      st.deleteReasons.delete(`${trajId}:${id}`);
    }
    renderSessions();
    let res;
    try {
      const { executionId, recoveryRevision } = selections[0];
      res = await adapter.deleteJobs({
        ids,
        trajectoryId: trajId,
        cancelRunning,
        ...(ids.length === 1 ? { executionId, recoveryRevision } : { selections }),
      });
    } catch (err) {
      // 连接断开或超时不能证明写入失败；等待本轨迹回读后才允许再次取消。
      const rejected = err?.status >= 400 && err.status < 500 && err.status !== 408;
      res = { ok: rejected ? false : undefined, error: err?.message };
    } finally {
      for (const id of ids) st.deletingJobs.delete(`${trajId}:${id}`);
    }
    if (st.destroyed) return;
    // A late receipt belongs to the confirmed executions, not replacements sharing their IDs.
    live.clear();
    for (const job of st.trajJobs.get(trajId) || []) live.set(job.id, job);
    if (!matches()) return reconcileJobs(trajId);
    const tr = t();
    const requested = new Set(ids);
    const deleted = new Set(
      Array.isArray(res?.deleted) ? res.deleted.filter((id) => requested.has(id)) : []
    );
    const skipped = Array.isArray(res?.skipped_running)
      ? res.skipped_running.filter((job) => requested.has(job?.id))
      : [];
    const missing = new Set(
      Array.isArray(res?.not_found) ? res.not_found.filter((id) => requested.has(id)) : []
    );
    if (res?.ok === false && !deleted.size && !skipped.length && !missing.size) {
      showBraidToast(res.error || res.message || tr.diffReviewErrToast, 'error');
      reconcileJobs(trajId);
      renderSessions();
      return;
    }
    if (deleted.size) removeConfirmed(trajId, deleted);
    const checking = st.checkingJobs.get(trajId) || new Set();
    const known = new Set(deleted);
    for (const job of skipped) {
      known.add(job.id);
      if (cancelRunning && job.error) checking.add(job.id);
      st.deleteReasons.set(
        `${trajId}:${job.id}`,
        job.error || job.reason || tr.setSessionsProtected
      );
    }
    const unknown = ids.filter((id) => !known.has(id) && !missing.has(id));
    for (const id of [...missing, ...unknown]) checking.add(id);
    if (checking.size) st.checkingJobs.set(trajId, checking);
    const message = tr.setSessionsDelPartial(deleted.size, skipped.length, missing.size);
    showBraidToast(
      unknown.length
        ? [message, res?.error, tr.setSessionsChecking].filter(Boolean).join(' · ')
        : message,
      deleted.size ? 'ok' : 'error'
    );
    renderSessions();
    reconcileJobs(trajId);
  }

  async function archiveTrajJobs(trajId, ids, archived) {
    if (st.destroyed) return;
    if (!adapter || typeof adapter.archiveJobs !== 'function' || !ids.length) return;
    try {
      const res = await adapter.archiveJobs({
        ids,
        trajectoryId: trajId,
        includeThread: true,
        archived: archived !== false,
      });
      if (st.destroyed) return;
      if (res && res.ok) {
        const updated = Array.isArray(res.updated) ? res.updated : ids;
        const sel = st.selectedJobs.get(trajId);
        if (sel) for (const id of updated) sel.delete(id);
        showBraidToast(
          archived !== false
            ? t().batchArchivedToast(updated.length)
            : t().batchUnarchivedToast(updated.length),
          'ok'
        );
        reconcileJobs(trajId);
      } else {
        showBraidToast((res && res.error) || t().diffReviewErrToast, 'error');
      }
    } catch (err) {
      showBraidToast((err && err.message) || t().diffReviewErrToast, 'error');
    }
  }

  async function deleteWorkspaceRecord(traj) {
    if (st.destroyed) return;
    if (!adapter || typeof adapter.deleteTrajectory !== 'function' || !traj || !traj.id) return;
    const extrasList = Array.isArray(traj.extra_files) ? traj.extra_files : [];
    const includeExtras = Boolean(
      extrasList.length > 0 || traj.has_config || (!traj.can_delete && traj.can_delete_with_extras)
    );
    try {
      const res = await adapter.deleteTrajectory({
        trajectoryId: traj.id,
        includeExtras,
      });
      if (st.destroyed) return;
      if (res && res.ok && res.deleted) {
        st.expandedProjs.delete(traj.id);
        st.trajJobs.delete(traj.id);
        st.trajTrees.delete(traj.id);
        st.selectedJobs.delete(traj.id);
        if (Array.isArray(st.trajectories)) {
          st.trajectories = st.trajectories.filter((item) => item.id !== traj.id);
        }
        showBraidToast(t().setWsDeletedToast, 'ok');
        render();
        const active = st.trajLoading.get(traj.id);
        if (active) active.stale = true;
        st.readErrors.delete(traj.id);
        void loadTrajectories({ changed: true });
      } else {
        showBraidToast((res && res.error) || t().setWsDeleteErr, 'error');
      }
    } catch (err) {
      showBraidToast((err && err.message) || t().setWsDeleteErr, 'error');
    }
  }

  function isModelMenuOpen() {
    return Boolean(mpInstance && mpInstance.hasOpenMenu());
  }

  function closeModelMenu() {
    if (mpInstance) mpInstance.closeMenu();
  }

  function refreshModels() {
    if (mpInstance) mpInstance.ensureLoaded(true);
  }

  function destroyModelPicker() {
    if (mpInstance) {
      mpInstance.destroy();
      mpInstance = null;
    }
  }

  return {
    order,
    ensureModelPicker,
    clearDelConfirm,
    loadSettings,
    runDoctorScan,
    checkUpdate,
    applyUpdate,
    applyPatch,
    saveRuntimeField,
    handleOpenConfig,
    loadTrajectories,
    loadTrajectoryJobs,
    loadWorktrees,
    deleteSelection,
    deleteTrajJobs,
    deleteBusy,
    archiveTrajJobs,
    deleteWorkspaceRecord,
    isModelMenuOpen,
    closeModelMenu,
    refreshModels,
    destroyModelPicker,
  };
}

// A blank key is the card list. Model lists are shared by send and ask for one Agent.
function createSettingsOrder(ctx, redraw, flushPicker) {
  const { st, mpState, adapter, root, t } = ctx;
  const edits = new Map();
  const status = el('div', 'braid-order-status');
  status.setAttribute('role', 'status');
  status.setAttribute('aria-live', 'polite');
  root.parentNode.appendChild(status);
  let revision = 0;
  let lastRead = 0;
  let overrides = {};
  let preferences = st.uiPrefs;
  let pendingFocus = null;
  let deferred = false;
  const reorder = createListReorder(() => {
    if (st.destroyed) return;
    if (deferred) ctx.render();
    flushPicker();
  });

  function read(res, started) {
    if (started < lastRead) return;
    lastRead = started;
    overrides = res.overrides || {};
    preferences = res.config?.ui || {};
    for (const [key, edit] of edits) {
      if (!overrideScope(key)) {
        if (edit.pending || edit.revision > started) continue;
        // 其他窗口已保存新顺序时，旧的重试不能再覆盖它。仅切换主题等操作保留重试。
        if (edit.failed) {
          const saved = savedOrder(key);
          const { confirmed } = edit;
          if (saved.length === confirmed.length && saved.every((id, i) => id === confirmed[i])) {
            continue;
          }
        }
      }
      edits.delete(key);
    }
  }

  function overrideScope(key) {
    const scope = overrides[key ? `ui.modelOrder.${key}` : 'ui.agentOrder']?.scope;
    return scope && !['global', 'legacy_global', 'builtin'].includes(scope) ? scope : null;
  }

  function savedOrder(key) {
    const value = key ? preferences.modelOrder?.[key] : preferences.agentOrder;
    return Array.isArray(value) ? value : [];
  }

  function preference(key) {
    return edits.get(key)?.current ?? savedOrder(key);
  }

  function ids(key, available) {
    return [...new Set([...preference(key), ...available])];
  }

  function models(key, catalog) {
    const byId = new Map();
    for (const model of catalog) {
      if (model?.id && model.id !== 'inherit' && !byId.has(model.id)) byId.set(model.id, model);
    }
    return ids(key, byId.keys())
      .map((id) => byId.get(id))
      .filter(Boolean);
  }

  function save(key, change, id, label) {
    if (st.destroyed || st.loading || st.loadError || !adapter?.patchSettings || overrideScope(key))
      return;
    const { order, position, count } = change;
    const edit = edits.get(key) || { confirmed: preference(key) };
    edits.set(key, edit);
    edit.current = order;
    edit.failed = null;
    edit.revision = ++revision;
    const ui = key ? { modelOrder: { [key]: order } } : { agentOrder: order };
    // Serialize actual writes, even when the user has already moved the next item.
    const write = async () => {
      let result;
      try {
        result = await adapter.patchSettings({ ui });
      } catch {
        // A transport failure follows the same rollback path as a rejected patch.
      }
      const ok = result?.ok;
      if (ok) {
        edit.confirmed = order;
        if (!st.destroyed && edits.get(key) === edit) {
          const saved = key ? { modelOrder: { ...st.uiPrefs.modelOrder, [key]: order } } : ui;
          st.uiPrefs = { ...st.uiPrefs, ...saved };
          st.config = { ...st.config, ui: { ...st.config?.ui, ...saved } };
          mpState.uiPrefs = st.uiPrefs;
          ctx.onSettingsChanged?.({ ...result, config: st.config });
        }
      }
      if (edit.current !== order || st.destroyed || edits.get(key) !== edit) return;
      edit.pending = null;
      edit.revision = ++revision;
      if (!ok) {
        edit.current = edit.confirmed;
        edit.failed = { change, id, label };
        redraw(key);
        status.textContent = t().orderRetry(label);
      }
    };
    const queue = settingsOrderWrites.get(adapter) || new Map();
    settingsOrderWrites.set(adapter, queue);
    const pending = (queue.get(key) || Promise.resolve()).then(write).finally(() => {
      if (queue.get(key) === pending) queue.delete(key);
    });
    edit.pending = pending;
    queue.set(key, pending);
    pendingFocus = { key, id };
    redraw(key);
    status.textContent = t().orderMoved(label, position, count);
  }

  function feedback(parent, key) {
    const edit = edits.get(key);
    const failed = edit?.failed;
    if (!failed) return;
    const retry = el('button', 'braid-mini-btn braid-order-retry', t().orderRetry(failed.label));
    retry.type = 'button';
    retry.addEventListener('click', () => {
      if (edits.get(key)?.failed === failed) save(key, failed.change, failed.id, failed.label);
    });
    parent.appendChild(retry);
  }

  function bind(list, key, enabled) {
    const scope = overrideScope(key);
    const handle = reorder.bind(list, t(), (id, anchor, after, label) => {
      if (st.destroyed || scope || st.activeTab !== 'agents') return;
      const catalog = mpState.models?.targets?.[key]?.models;
      const available = key
        ? models(key, Array.isArray(catalog) ? catalog : []).map((model) => model.id)
        : SETTINGS_AGENT_META.map((meta) => meta.id);
      const all = ids(key, available);
      const visible = key
        ? available
        : visibleAgentIds(st.uiPrefs, available, all).filter(
            (item) => (st.enabledAgents[item] !== false) === enabled
          );
      if (key && (st.enabledAgents[key] === false || !visibleAgentIds(st.uiPrefs).includes(key)))
        return;
      const next = reorder.move(all, visible, id, anchor, after);
      if (next) save(key, next, id, label);
    });
    return (row, id, label) => {
      const button = handle(row, id, label);
      button.dataset.orderList = key;
      button.disabled = Boolean(st.loading || st.loadError || !adapter?.patchSettings || scope);
      if (scope) {
        button.title = t().orderOverride(t().modelScope(scope));
        button.setAttribute('aria-label', label + ' · ' + button.title);
      }
      if (pendingFocus?.key === key && pendingFocus.id === id) pendingFocus.node = button;
      return button;
    };
  }

  function rememberFocus() {
    const data = document.activeElement?.dataset;
    if (data?.orderList && !mpState.openMenuKey?.startsWith(data.orderList + ':')) return;
    if (!pendingFocus && data?.orderId) pendingFocus = { key: data.orderList, id: data.orderId };
  }

  function restoreFocus(pickerOnly = false) {
    if (pickerOnly && !pendingFocus?.key) return;
    if (pendingFocus?.node?.isConnected) focusSafe(pendingFocus.node);
    pendingFocus = null;
  }

  return {
    read,
    ids,
    models,
    bind,
    feedback,
    rememberFocus,
    restoreFocus,
    beginRead() {
      return ++revision;
    },
    get active() {
      return reorder.active;
    },
    deferRender() {
      deferred = reorder.active;
      return deferred;
    },
    cancel: reorder.cancel,
  };
}
