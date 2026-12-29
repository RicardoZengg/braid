/* Board instance actions: detail loading, cancel/delete flows and drawer toggles. */
function createBoardData(ctx) {
  const { state, t, adapter, modelPicker } = ctx;
  const copyTimers = new Map();

  function clearInlineDeleteConfirm() {
    if (state.deleteConfirmTimer) {
      clearTimeout(state.deleteConfirmTimer);
      state.deleteConfirmTimer = null;
    }
    state.deleteConfirmId = null;
  }

  function markCopied(key) {
    if (state.destroyed) return;
    state.copiedKeys.add(key);
    ctx.renderAll();
    if (copyTimers.has(key)) clearTimeout(copyTimers.get(key));
    const timer = setTimeout(() => {
      copyTimers.delete(key);
      if (state.destroyed) return;
      state.copiedKeys.delete(key);
      ctx.renderAll();
    }, 1500);
    copyTimers.set(key, timer);
  }

  function clearCopyTimers() {
    for (const timer of copyTimers.values()) clearTimeout(timer);
    copyTimers.clear();
  }

  async function triggerDraftOrCopy(text, copyKey) {
    if (adapter && typeof adapter.prefillInput === 'function') {
      try {
        await adapter.prefillInput(text);
      } catch {
        /* ignore */
      }
    }
    await copyTextSafe(text);
    if (state.destroyed) return;
    markCopied(copyKey);
  }

  // Archive one card in place. The server expands `includeThread`, so every sibling turn of the
  // thread moves with it and the card leaves this session's list on the next render.
  async function toggleArchiveJob(job) {
    if (!job || state.destroyed || state.boardStale || job._ambiguous) return;
    if (!adapter || typeof adapter.archiveJobs !== 'function') return;
    if (state.archivingIds.has(job.id)) return;
    const nextArchived = !job.archived_at;
    const trajectoryId = job.trajectory_id || state.trajectoryId;
    const rev = state.scopeRev;
    state.archivingIds.add(job.id);
    ctx.renderCardById(job.id);
    try {
      const res = await adapter.archiveJobs({
        ids: [job.id],
        ...(trajectoryId && { trajectoryId }),
        includeThread: true,
        archived: nextArchived,
      });
      if (state.destroyed || rev !== state.scopeRev) return;
      if (!res || res.ok === false) {
        throw new Error((res && (res.error || res.message)) || 'Failed to update archive state.');
      }
      const updated = new Set(
        Array.isArray(res.updated) && res.updated.length > 0 ? res.updated : [job.id]
      );
      const entry =
        state.sessionTree && state.sessionTree.byTurn && state.sessionTree.byTurn.get(job.id);
      const threadIds =
        entry && entry.thread && Array.isArray(entry.thread.turn_ids) ? entry.thread.turn_ids : [];
      for (const id of threadIds) updated.add(id);
      if (
        threadIds.length === 0 &&
        state.sessionTree &&
        Array.isArray(state.sessionTree.sessions)
      ) {
        for (const sess of state.sessionTree.sessions) {
          for (const th of sess.threads || []) {
            if (
              th.head_job_id === job.id ||
              (Array.isArray(th.turn_ids) && th.turn_ids.includes(job.id))
            ) {
              for (const id of th.turn_ids || []) updated.add(id);
            }
          }
        }
      }
      const stamp = nextArchived ? new Date().toISOString() : null;
      state.jobs = state.jobs.map((j) => (updated.has(j.id) ? { ...j, archived_at: stamp } : j));
      state.error = '';
      patchSharedUi({
        lastArchiveAt: Date.now(),
        archiveTrajectoryId: trajectoryId,
        archivedIds: nextArchived ? [...updated] : [],
        restoredIds: nextArchived ? [] : [...updated],
        archiveOrigin: 'sidebar',
      });
    } catch (err) {
      if (!state.destroyed && rev === state.scopeRev) {
        state.error = (err && err.message) || 'Failed to update archive state.';
      }
    } finally {
      if (rev === state.scopeRev) state.archivingIds.delete(job.id);
    }
    if (!state.destroyed) ctx.renderAll();
  }

  // Host overrides win; otherwise mount the shared dispatch panel when `sendJob` is available.
  function openDispatchModal(triggerEl) {
    if (state.destroyed) return false;
    const tr = t();
    const payload = {
      workspace: state.workspace,
      sessionId: state.callerSessionId,
      source: 'sidebar',
    };
    const handler =
      adapter && (adapter.openDispatch || adapter.openDispatchModal || adapter.onOpenDispatch);
    if (typeof handler === 'function') {
      try {
        const announce = (res) => {
          if (res && res.job_id) {
            patchSharedUi({ lastDispatchAt: Date.now(), lastDispatchJobId: res.job_id });
          }
        };
        const res = handler(payload);
        if (res === false) {
          showBraidToast(tr.wbDispatchNotReady, 'info');
          return false;
        }
        if (res && typeof res.then === 'function') {
          res.then(announce).catch(() => {
            if (!state.destroyed) showBraidToast(tr.wbDispatchNotReady, 'error');
          });
        } else announce(res);
        return true;
      } catch {
        showBraidToast(tr.wbDispatchNotReady, 'error');
        return false;
      }
    }
    if (adapter && typeof adapter.sendJob === 'function') {
      const trigger =
        triggerEl ||
        (typeof document !== 'undefined' && document.activeElement ? document.activeElement : null);
      if (ctx.dispatchPanel && typeof ctx.dispatchPanel.close === 'function') {
        ctx.dispatchPanel.close();
        ctx.dispatchPanel = null;
      }
      let panel = null;
      panel = openDispatchPanel({
        adapter,
        host: ctx.host,
        source: 'sidebar',
        workspace: state.workspace,
        projectName: '',
        sessionId: state.callerSessionId,
        enabledAgents: state.enabledAgents,
        uiPrefs: state.uiPrefs,
        lang: state.lang,
        trigger,
        onDispatched: (res) => {
          if (state.destroyed || !res || !res.job_id) return;
          state.lastDispatchedJobId = res.job_id;
          state.expanded.add(res.job_id);
          void ctx.refresh({ force: true }).then(() => {
            if (state.destroyed) return;
            const card = ctx.cardRecords.get(res.job_id)?.card;
            if (card && typeof card.scrollIntoView === 'function') {
              card.scrollIntoView({ block: 'nearest' });
            }
          });
        },
        onClose: () => {
          if (ctx.dispatchPanel === panel) ctx.dispatchPanel = null;
        },
      });
      ctx.dispatchPanel = panel && panel !== false ? panel : null;
      return panel !== false;
    }
    showBraidToast(tr.wbDispatchNotReady, 'info');
    return false;
  }

  async function handleCardRetry(job) {
    if (
      !job ||
      state.destroyed ||
      recoveryBlock(job, state.details.get(job.id), 'restart', state.boardStale)
    )
      return;
    const tr = t();
    if (adapter && typeof adapter.restartJob === 'function') {
      try {
        const res = await adapter.restartJob({ id: job.id, ...recoveryTarget(job) });
        if (res && res.ok) {
          showBraidToast(tr.directRestartSentToast, 'ok');
          if (typeof ctx.refresh === 'function') await ctx.refresh({ force: true });
        } else {
          showBraidToast((res && res.error) || tr.diffReviewErrToast, 'error');
        }
      } catch (err) {
        showBraidToast((err && err.message) || tr.diffReviewErrToast, 'error');
      }
      return;
    }
    if (adapter && typeof adapter.prefillInput === 'function') {
      try {
        await adapter.prefillInput(`braid restart ${job.id}`);
        showBraidToast(tr.insertedInline, 'ok');
      } catch {
        showBraidToast(tr.diffReviewErrToast, 'error');
      }
      return;
    }
    showBraidToast(tr.diffReviewErrToast, 'error');
  }

  async function handleCardHandoff(job, targetId) {
    if (
      !job ||
      !targetId ||
      state.destroyed ||
      recoveryBlock(job, state.details.get(job.id), 'handoff', state.boardStale)
    )
      return;
    const tr = t();
    state.handoffMenuJobId = null;
    if (adapter && typeof adapter.handoffJob === 'function') {
      try {
        const res = await adapter.handoffJob({ id: job.id, to: targetId, ...recoveryTarget(job) });
        if (res && res.ok) {
          showBraidToast(tr.handoffSentToast(targetId), 'ok');
          if (typeof ctx.refresh === 'function') await ctx.refresh({ force: true });
        } else {
          showBraidToast((res && res.error) || tr.diffReviewErrToast, 'error');
        }
      } catch (err) {
        showBraidToast((err && err.message) || tr.diffReviewErrToast, 'error');
      }
      return;
    }
    if (adapter && typeof adapter.prefillInput === 'function') {
      try {
        await adapter.prefillInput(`braid handoff ${job.id} --to ${targetId}`);
        showBraidToast(tr.insertedInline, 'ok');
      } catch {
        showBraidToast(tr.diffReviewErrToast, 'error');
      }
      return;
    }
    showBraidToast(tr.diffReviewErrToast, 'error');
  }

  async function toggleAgentEnabled(agentId) {
    if (!adapter || typeof adapter.patchSettings !== 'function') return;
    const prev = state.enabledAgents[agentId] !== false;
    const nextVal = !prev;
    state.enabledAgents = { ...state.enabledAgents, [agentId]: nextVal };
    ctx.renderHeaderAndCaps();
    try {
      const res = await adapter.patchSettings({ agents: { [agentId]: { enabled: nextVal } } });
      if (state.destroyed) return;
      if (!res || res.ok === false) {
        throw new Error((res && res.error) || 'Failed to save agent toggle.');
      }
      if (res.enabled_agents) {
        state.enabledAgents = { ...defaultEnabledAgents(), ...res.enabled_agents };
      }
    } catch (err) {
      if (!state.destroyed) {
        state.enabledAgents = { ...state.enabledAgents, [agentId]: prev };
        state.error = (err && err.message) || 'Failed to update agent setting.';
      }
    }
    if (!state.destroyed) ctx.renderHeaderAndCaps();
  }

  function toggleSettingsDrawer() {
    state.settingsOpen = !state.settingsOpen;
    if (!state.settingsOpen) {
      modelPicker.closeMenu();
    } else {
      if (adapter && typeof adapter.listModels === 'function') {
        state.modelsExpanded = true;
        modelPicker.ensureLoaded(false);
      }
      if (adapter && typeof adapter.getSettings === 'function') {
        void adapter
          .getSettings()
          .then((res) => {
            if (!state.destroyed && res && res.enabled_agents) {
              state.enabledAgents = { ...defaultEnabledAgents(), ...res.enabled_agents };
              ctx.renderHeaderAndCaps();
            }
          })
          .catch(() => {});
      }
    }
    ctx.renderHeaderAndCaps();
  }

  async function loadDetail(jobId, force, opts) {
    if (state.destroyed || !adapter || !adapter.fetchDetail) return;
    const wantFull = Boolean(opts && opts.full);
    if (state.detailLoading.has(jobId)) {
      if (force || wantFull) state.detailQueued.add(jobId);
      return;
    }
    const rev = state.scopeRev;
    const source = state.jobs.find((job) => job.id === jobId);
    if (!source || source._ambiguous) return;
    const round = source.execution_seq;
    const current = () =>
      !state.destroyed &&
      rev === state.scopeRev &&
      state.jobs.some(
        (j) =>
          !j._ambiguous &&
          j.id === jobId &&
          j.trajectory_id === source.trajectory_id &&
          j.execution_id === source.execution_id &&
          j.execution_seq === round &&
          j.recovery?.revision === source.recovery?.revision
      );
    const markUnavailable = () => {
      if (!current()) return;
      const previous = state.details.get(jobId);
      state.details.set(jobId, {
        ...previous,
        ok: false,
        recovery: { checked_at: previous?.recovery?.checked_at, blocked: 'stale_snapshot' },
      });
    };
    state.detailLoading.add(jobId);
    if (wantFull) {
      state.fullLoading.add(jobId);
      ctx.renderCardById(jobId);
    }
    try {
      const existing = state.details.get(jobId);
      const useFull = wantFull || Boolean(existing && existing.full);
      const detail = await adapter.fetchDetail(jobId, {
        full: useFull,
        trajectoryId: source.trajectory_id,
        executionId: source.execution_id,
      });
      if (
        !state.destroyed &&
        rev === state.scopeRev &&
        detail &&
        detail.ok !== false &&
        current() &&
        (!source.execution_id || detail.job?.execution_id === source.execution_id) &&
        (!source.trajectory_id || detail.job?.trajectory_id === source.trajectory_id) &&
        (!detail.job?.execution_seq || !round || detail.job.execution_seq === round)
      ) {
        state.details.set(jobId, detail);
      } else markUnavailable();
    } catch {
      markUnavailable();
    } finally {
      if (rev === state.scopeRev) {
        state.detailLoading.delete(jobId);
        state.fullLoading.delete(jobId);
      }
    }
    if (state.destroyed || rev !== state.scopeRev) return;
    ctx.renderCardById(jobId);
    if (state.detailQueued.has(jobId)) {
      const stillRelevant = state.expanded.has(jobId) && state.jobs.some((j) => j.id === jobId);
      if (!stillRelevant) {
        state.detailQueued.delete(jobId);
      } else if (ctx.isVisible()) {
        state.detailQueued.delete(jobId);
        void loadDetail(jobId, false);
      }
    }
  }

  async function handleCancel(jobId) {
    const job = state.jobs.find((j) => j.id === jobId);
    if (!job || recoveryBlock(job, state.details.get(jobId), 'cancel', state.boardStale)) return;
    if (state.boardStale) return;
    if (state.destroyed || !adapter || !adapter.cancelJob || state.canceling.has(jobId)) return;
    state.canceling.add(jobId);
    ctx.renderCardById(jobId);
    try {
      const res = await adapter.cancelJob(jobId, recoveryTarget(job));
      if (state.destroyed) return;
      if (res && res.ok === false && res.message) state.error = res.message;
    } catch (err) {
      state.error = (err && err.message) || 'Failed to cancel task.';
    } finally {
      state.canceling.delete(jobId);
      await ctx.refresh();
    }
  }

  function removeJobs(gone) {
    state.jobs = state.jobs.filter((j) => !gone.has(j.id));
    for (const id of gone) {
      state.expanded.delete(id);
      state.details.delete(id);
      state.expandedBlocks.delete(`${id}:q`);
      state.expandedBlocks.delete(`${id}:r`);
      state.expandedEnvelopes.delete(id);
      state.expandedTraces.delete(id);
      state.rawReplyMode.delete(id);
    }
    state.sessionTree = pruneSessionTree(state.sessionTree, state.jobs);
  }

  async function executeDelete(jobId, opts) {
    const job = state.jobs.find((j) => j.id === jobId);
    const action = opts?.cancelRunning ? 'cancel' : 'delete';
    if (!job || recoveryBlock(job, state.details.get(jobId), action, state.boardStale)) return;
    const trajectoryId = job.trajectory_id || state.trajectoryId;
    const rev = state.scopeRev;
    if (state.destroyed || !adapter || typeof adapter.deleteJobs !== 'function') return;
    if (state.deletingIds.has(jobId)) return;
    clearInlineDeleteConfirm();
    state.cascadeDeleteId = null;
    state.deletingIds.add(jobId);
    ctx.renderCardById(jobId);
    try {
      const res = await adapter.deleteJobs({ ids: [jobId], ...opts, trajectoryId });
      if (res?.deleted?.length && Array.isArray(res.deleted))
        patchSharedUi({ jobsRemoved: { trajectoryId, ids: new Set(res.deleted) } });
      if (state.destroyed || rev !== state.scopeRev) return;
      if (!res || res.ok === false) {
        state.error = (res && (res.error || res.message)) || 'Failed to delete task.';
      } else if (Array.isArray(res.deleted) && res.deleted.length > 0) {
        state.error = '';
      } else if (Array.isArray(res.skipped_running) && res.skipped_running.length > 0) {
        state.cascadeDeleteId = jobId;
      }
    } catch (err) {
      if (!state.destroyed && rev === state.scopeRev) {
        state.error = (err && err.message) || 'Failed to delete task.';
      }
    } finally {
      if (!state.destroyed && rev === state.scopeRev) {
        state.deletingIds.delete(jobId);
        ctx.renderAll();
        void ctx.refresh({ force: true });
      }
    }
  }

  function requestDeleteJob(job) {
    if (state.boardStale) return;
    if (!adapter || typeof adapter.deleteJobs !== 'function' || state.deletingIds.has(job.id)) {
      return;
    }
    const needsCascade = job.status === 'running' || (job.thread_size || 1) > 1;
    if (needsCascade) {
      clearInlineDeleteConfirm();
      state.cascadeDeleteId = state.cascadeDeleteId === job.id ? null : job.id;
      ctx.renderAll();
      return;
    }
    state.cascadeDeleteId = null;
    if (state.deleteConfirmId === job.id) {
      void executeDelete(job.id, {});
      return;
    }
    clearInlineDeleteConfirm();
    state.deleteConfirmId = job.id;
    state.deleteConfirmTimer = setTimeout(() => {
      if (state.destroyed) return;
      const prev = state.deleteConfirmId;
      clearInlineDeleteConfirm();
      if (prev) ctx.renderCardById(prev);
    }, DELETE_CONFIRM_MS);
    ctx.renderAll();
  }

  return {
    clearInlineDeleteConfirm,
    clearCopyTimers,
    closeDispatchPanel() {
      if (ctx.dispatchPanel && typeof ctx.dispatchPanel.close === 'function') {
        ctx.dispatchPanel.close();
      }
      ctx.dispatchPanel = null;
    },
    markCopied,
    triggerDraftOrCopy,
    openDispatchModal,
    toggleArchiveJob,
    toggleAgentEnabled,
    toggleSettingsDrawer,
    loadDetail,
    handleCancel,
    removeJobs,
    executeDelete,
    requestDeleteJob,
    handleCardRetry,
    handleCardHandoff,
  };
}
