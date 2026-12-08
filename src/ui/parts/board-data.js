/* Board instance actions: detail loading, cancel/delete flows and drawer toggles. */
function createBoardData(ctx) {
  const { state, adapter, modelPicker } = ctx;

  function clearInlineDeleteConfirm() {
    if (state.deleteConfirmTimer) {
      clearTimeout(state.deleteConfirmTimer);
      state.deleteConfirmTimer = null;
    }
    state.deleteConfirmId = null;
  }

  function markCopied(key) {
    state.copiedKeys.add(key);
    ctx.renderAll();
    setTimeout(() => {
      if (state.destroyed) return;
      state.copiedKeys.delete(key);
      ctx.renderAll();
    }, 1500);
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
    markCopied(copyKey);
  }

  function applyScopeSelection(nextScope, pinned) {
    state.scope = nextScope === 'archived' ? 'archived' : 'workspace';
    if (pinned) state.userPinnedScope = true;
    ctx.renderAll();
  }

  // Archive one card in place. The server expands `includeThread`, so every sibling turn of the
  // thread moves with it and the card leaves the workspace column on the next render.
  async function toggleArchiveJob(job) {
    if (!adapter || typeof adapter.archiveJobs !== 'function') return;
    if (state.archivingIds.has(job.id)) return;
    const nextArchived = !job.archived_at;
    state.archivingIds.add(job.id);
    ctx.renderCardById(job.id);
    try {
      const res = await adapter.archiveJobs({
        ids: [job.id],
        includeThread: true,
        archived: nextArchived,
      });
      if (!res || res.ok === false) {
        throw new Error((res && (res.error || res.message)) || 'Failed to update archive state.');
      }
      const updated = new Set(
        Array.isArray(res.updated) && res.updated.length > 0 ? res.updated : [job.id]
      );
      const stamp = nextArchived ? new Date().toISOString() : null;
      state.jobs = state.jobs.map((j) => (updated.has(j.id) ? { ...j, archived_at: stamp } : j));
      state.error = '';
    } catch (err) {
      if (!state.destroyed) {
        state.error = (err && err.message) || 'Failed to update archive state.';
      }
    } finally {
      state.archivingIds.delete(job.id);
    }
    if (!state.destroyed) ctx.renderAll();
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
    state.detailLoading.add(jobId);
    if (wantFull) {
      state.fullLoading.add(jobId);
      ctx.renderCardById(jobId);
    }
    try {
      const existing = state.details.get(jobId);
      const useFull = wantFull || Boolean(existing && existing.full);
      const detail = await adapter.fetchDetail(jobId, useFull ? { full: true } : undefined);
      if (!state.destroyed && detail && detail.ok !== false) {
        state.details.set(jobId, detail);
      }
    } catch {
      /* ignore */
    } finally {
      state.detailLoading.delete(jobId);
      state.fullLoading.delete(jobId);
    }
    if (state.destroyed) return;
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
    if (state.destroyed || !adapter || !adapter.cancelJob || state.canceling.has(jobId)) return;
    state.canceling.add(jobId);
    ctx.renderCardById(jobId);
    try {
      const res = await adapter.cancelJob(jobId);
      if (res && res.ok === false && res.message) state.error = res.message;
    } catch (err) {
      state.error = (err && err.message) || 'Failed to cancel task.';
    } finally {
      state.canceling.delete(jobId);
      await ctx.refresh();
    }
  }

  async function executeDelete(jobId, opts) {
    if (state.destroyed || !adapter || typeof adapter.deleteJobs !== 'function') return;
    if (state.deletingIds.has(jobId)) return;
    clearInlineDeleteConfirm();
    state.cascadeDeleteId = null;
    state.deletingIds.add(jobId);
    ctx.renderCardById(jobId);
    try {
      const res = await adapter.deleteJobs(Object.assign({ ids: [jobId] }, opts || {}));
      if (state.destroyed) return;
      if (!res || res.ok === false) {
        state.error = (res && (res.error || res.message)) || 'Failed to delete task.';
      } else if (Array.isArray(res.deleted) && res.deleted.length > 0) {
        const gone = new Set(res.deleted);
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
        state.error = '';
      } else if (Array.isArray(res.skipped_running) && res.skipped_running.length > 0) {
        state.cascadeDeleteId = jobId;
      }
    } catch (err) {
      if (!state.destroyed) {
        state.error = (err && err.message) || 'Failed to delete task.';
      }
    } finally {
      state.deletingIds.delete(jobId);
      if (!state.destroyed) {
        ctx.renderAll();
        void ctx.refresh({ force: true });
      }
    }
  }

  function requestDeleteJob(job) {
    if (!adapter || typeof adapter.deleteJobs !== 'function' || state.deletingIds.has(job.id)) {
      return;
    }
    const needsCascade =
      job.status === 'running' || (job.thread_size || 1) > 1 || (job.flow_child_count || 0) > 0;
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
    markCopied,
    triggerDraftOrCopy,
    applyScopeSelection,
    toggleArchiveJob,
    toggleAgentEnabled,
    toggleSettingsDrawer,
    loadDetail,
    handleCancel,
    executeDelete,
    requestDeleteJob,
  };
}
