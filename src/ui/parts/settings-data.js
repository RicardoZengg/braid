/* Settings data/action factory: config reads, patches, doctor scan and trajectory flows. */
function createSettingsData(ctx) {
  const { st, mpState, adapter, host, root, t, onSettingsChanged } = ctx;
  const render = () => ctx.render();
  let mpInstance = null;

  function ensureModelPicker(slotMap, savedSlotMap) {
    if (!mpInstance) {
      mpInstance = createModelPicker({
        state: mpState,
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
    let res = null;
    st.loadError = '';
    try {
      res = await adapter.getSettings({ includeTargets: Boolean(includeTargets) });
      if (st.destroyed) return null;
      if (res && res.ok) {
        st.config = res.config || {};
        st.configPath = res.config_path || '';
        if (res.enabled_agents && typeof res.enabled_agents === 'object') {
          st.enabledAgents = Object.assign(defaultEnabledAgents(), res.enabled_agents);
        }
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

  async function applyPatch(patch, silent) {
    if (st.destroyed) return false;
    if (!adapter || !adapter.patchSettings) return false;
    st.saving = true;
    try {
      const res = await adapter.patchSettings(patch);
      if (st.destroyed) return false;
      if (res && res.ok) {
        if (res.config) st.config = res.config;
        if (res.config && res.config.ui) {
          st.uiPrefs = Object.assign({}, st.uiPrefs, res.config.ui);
        }
        if (res.enabled_agents) {
          st.enabledAgents = Object.assign(defaultEnabledAgents(), res.enabled_agents);
        }
        if (!silent) showBraidToast(t().setSavedToast, 'ok');
        if (typeof onSettingsChanged === 'function') onSettingsChanged(res);
        render();
        return true;
      }
      showBraidToast((res && res.error) || t().setSaveErrToast, 'error');
      return false;
    } catch (err) {
      showBraidToast((err && err.message) || t().setSaveErrToast, 'error');
      return false;
    } finally {
      st.saving = false;
    }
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

  async function loadTrajectories(opts) {
    if (st.destroyed) return;
    if (!adapter || !adapter.listTrajectories || st.trajectoriesLoading) return;
    const silent = Boolean(opts && opts.silent && st.trajectories);
    const refreshExpanded = Boolean(opts && opts.refreshExpanded);
    st.trajectoriesLoading = true;
    if (!silent) render();
    try {
      const res = await adapter.listTrajectories();
      if (!st.destroyed && res && res.ok) {
        st.trajectories = Array.isArray(res.trajectories) ? res.trajectories : [];
        if (res.session_titles && typeof res.session_titles === 'object') {
          Object.assign(st.sessionTitles, res.session_titles);
        }
        if (st.expandedProjs.size === 0 && st.trajectories.length > 0) {
          const active = st.trajectories.find((x) => x.is_active) || st.trajectories[0];
          if (active && active.id) {
            st.expandedProjs.add(active.id);
            void loadTrajectoryJobs(active.id);
          }
        } else if (refreshExpanded) {
          const validIds = new Set(st.trajectories.map((x) => x.id));
          for (const id of st.expandedProjs) {
            if (validIds.has(id)) void loadTrajectoryJobs(id, { silent });
          }
        }
      }
    } finally {
      st.trajectoriesLoading = false;
      if (!st.destroyed) render();
    }
  }

  async function loadTrajectoryJobs(trajId, opts) {
    if (st.destroyed) return;
    if (!adapter || !adapter.fetchTrajectoryJobs || st.trajLoading.has(trajId)) return;
    const silent = Boolean(opts && opts.silent && st.trajJobs.has(trajId));
    st.trajLoading.add(trajId);
    if (!silent) render();
    try {
      const res = await adapter.fetchTrajectoryJobs(trajId);
      if (!st.destroyed && res && res.ok) {
        const list = Array.isArray(res.jobs) ? res.jobs : [];
        st.trajJobs.set(trajId, list);
        if (res.session_titles && typeof res.session_titles === 'object') {
          Object.assign(st.sessionTitles, res.session_titles);
        }
        const resolvedTree = resolveSessionTree(res, list);
        st.trajTrees.set(trajId, resolvedTree);
        if (res.caller_session_id) st.currentSessionId = res.caller_session_id;
        // Auto-expand the top session group of this project
        const groups = groupJobsBySession(
          list,
          st.sessionTitles,
          st.currentSessionId,
          t(),
          resolvedTree
        );
        if (groups.length > 0) st.expandedSessions.add(`${trajId}::${groups[0].key}`);
      }
    } finally {
      st.trajLoading.delete(trajId);
      if (!st.destroyed) render();
    }
  }

  async function loadWorktrees(opts) {
    if (st.destroyed) return;
    if (!adapter || typeof adapter.listWorktrees !== 'function' || st.worktreesLoading) return;
    const silent = Boolean(opts && opts.silent && st.worktrees);
    st.worktreesLoading = true;
    if (!silent) render();
    try {
      const res = await adapter.listWorktrees({ allWorkspaces: true });
      if (!st.destroyed && res && res.ok) {
        st.worktrees = Array.isArray(res.worktrees) ? res.worktrees : [];
      }
    } catch {
      if (!st.destroyed) st.worktrees = st.worktrees || [];
    } finally {
      st.worktreesLoading = false;
      if (!st.destroyed) render();
    }
  }

  async function deleteTrajJobs(trajId, ids, cancelRunning) {
    if (st.destroyed) return;
    if (!adapter || !adapter.deleteJobs || !ids.length) return;
    try {
      const res = await adapter.deleteJobs({
        ids,
        trajectoryId: trajId,
        cancelRunning: Boolean(cancelRunning),
      });
      if (st.destroyed) return;
      if (res && res.ok) {
        const deletedIds = Array.isArray(res.deleted) ? res.deleted : [];
        const skippedCount = Array.isArray(res.skipped_running) ? res.skipped_running.length : 0;
        const missingCount = Array.isArray(res.not_found) ? res.not_found.length : 0;
        const sel = st.selectedJobs.get(trajId);
        if (sel) for (const id of deletedIds) sel.delete(id);
        if (deletedIds.length > 0 && skippedCount === 0 && missingCount === 0) {
          showBraidToast(`${t().deleteBtn} (${deletedIds.length}) ✓`, 'ok');
        } else if (deletedIds.length > 0) {
          showBraidToast(
            t().setSessionsDelPartial(deletedIds.length, skippedCount, missingCount),
            'ok'
          );
        } else if (skippedCount > 0) {
          showBraidToast(t().setSessionsDelSkippedRunning(skippedCount), 'error');
        } else {
          showBraidToast((res && res.error) || 'Delete failed', 'error');
        }
        await Promise.all([loadTrajectoryJobs(trajId), loadTrajectories()]);
      } else {
        showBraidToast((res && res.error) || 'Delete failed', 'error');
      }
    } catch (err) {
      showBraidToast((err && err.message) || 'Delete failed', 'error');
    }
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
        await Promise.all([loadTrajectoryJobs(trajId), loadTrajectories()]);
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
        void loadTrajectories();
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
    ensureModelPicker,
    clearDelConfirm,
    loadSettings,
    runDoctorScan,
    checkUpdate,
    applyUpdate,
    applyPatch,
    handleOpenConfig,
    loadTrajectories,
    loadTrajectoryJobs,
    loadWorktrees,
    deleteTrajJobs,
    archiveTrajJobs,
    deleteWorkspaceRecord,
    isModelMenuOpen,
    closeModelMenu,
    refreshModels,
    destroyModelPicker,
  };
}
