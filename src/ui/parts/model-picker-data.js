function createModelPickerData(ctx) {
  const { state, adapter, t, onRefreshStateChange } = ctx;

  if (!state.models && adapter && typeof adapter === 'object') {
    const cached = ADAPTER_MODELS_CACHE.get(adapter);
    if (cached && Date.now() - cached.ts < MODELS_CLIENT_CACHE_TTL_MS) {
      state.models = {
        targets: { ...(cached.targets || {}) },
        defaults: cloneModelDefaults(cached.defaults),
        mappings: cached.mappings ? { ...cached.mappings } : {},
      };
      seedConfirmedDefaults(ctx.confirmedModelDefaults, state.models.defaults);
    }
  }

  function setProbe(targetId, status, reason) {
    if (!state.modelProbe) state.modelProbe = {};
    state.modelProbe[targetId] = { status, reason: reason || '' };
  }

  // Three visible states (cached|probing|error) with a compact reason: a failing background probe
  // must never disappear into a silent catch, or the row keeps showing stale models with no Retry.
  function settleProbe(targetId, status, reason) {
    setProbe(targetId, status, reason);
    ctx.bumpModelsRev();
    if (!state.openMenuKey) ctx.renderModels();
  }

  async function refreshPendingTarget(targetId, mySeq) {
    if (!adapter || typeof adapter.listModels !== 'function') return;
    settleProbe(targetId, 'probing', '');
    try {
      const res = await adapter.listModels({ target: targetId, refresh: true });
      if (state.destroyed || mySeq !== ctx.loadSeq) return;
      if (!res || res.ok === false || !res.targets || !res.targets[targetId] || !state.models) {
        settleProbe(targetId, 'error', (res && (res.error || res.message)) || t().setProbeError);
        return;
      }
      state.models.targets = {
        ...state.models.targets,
        [targetId]: res.targets[targetId],
      };
      if (res.defaults && res.defaults[targetId]) {
        const curDef = {
          ...((state.models.defaults && state.models.defaults[targetId]) || {}),
        };
        for (const [k, v] of Object.entries(res.defaults[targetId])) {
          if (!ctx.modelSaveSeq.has(`${targetId}:${k}`)) {
            curDef[k] = v;
            ctx.confirmedModelDefaults.set(`${targetId}:${k}`, { has: true, value: v });
          }
        }
        state.models.defaults = { ...(state.models.defaults || {}), [targetId]: curDef };
      }
      if (res.mappings && typeof res.mappings === 'object') {
        state.models.mappings = { ...(state.models.mappings || {}), ...res.mappings };
      }
      writeAdapterModelsCache(adapter, state.models);
      const info = res.targets[targetId];
      settleProbe(
        targetId,
        info && info.error ? 'error' : 'cached',
        (info && (info.error || info.warning)) || ''
      );
    } catch (err) {
      if (state.destroyed || mySeq !== ctx.loadSeq) return;
      settleProbe(targetId, 'error', (err && err.message) || t().setProbeError);
    }
  }

  async function loadModels(refresh) {
    if (!adapter || typeof adapter.listModels !== 'function') return;
    ctx.hasFetchedThisMount = true;
    const mySeq = (ctx.loadSeq += 1);
    const coldLoad = !state.models;
    if (coldLoad) state.modelsLoading = true;
    else state.modelsRefreshing = true;
    state.modelsError = '';
    if (typeof onRefreshStateChange === 'function') onRefreshStateChange(true);
    ctx.bumpModelsRev();
    if (coldLoad) ctx.renderModels();
    try {
      const reqOpts = refresh ? { refresh: true } : { refresh: false, fast: true };
      const res = await adapter.listModels(reqOpts);
      if (state.destroyed || mySeq !== ctx.loadSeq) return;
      if (!res || res.ok === false) {
        throw new Error((res && (res.error || res.message)) || 'request failed');
      }
      const defaults = res.defaults || {};
      const targets = res.targets || {};
      const mappings = res.mappings || {};
      state.models = { targets, defaults, mappings };
      state.modelProbe = {};
      for (const targetId of Object.keys(targets)) {
        const info = targets[targetId] || {};
        setProbe(
          targetId,
          info.error ? 'error' : info.pending_probe ? 'probing' : 'cached',
          info.error || info.warning || ''
        );
      }
      if (state.modelsNoticeTone === 'error') {
        state.modelsNotice = '';
        state.modelsNoticeTone = '';
      }
      seedConfirmedDefaults(ctx.confirmedModelDefaults, defaults);
      writeAdapterModelsCache(adapter, state.models);
      if (!refresh) {
        for (const targetId of Object.keys(targets)) {
          if (targets[targetId] && targets[targetId].pending_probe) {
            void refreshPendingTarget(targetId, mySeq);
          }
        }
      }
    } catch (err) {
      if (state.destroyed || mySeq !== ctx.loadSeq) return;
      if (!state.models) {
        state.modelsError = `${t().modelsError}: ${err.message}`;
      } else {
        state.modelsNotice = `${t().modelsError}: ${err.message}`;
        state.modelsNoticeTone = 'error';
      }
    } finally {
      if (!state.destroyed && mySeq === ctx.loadSeq) {
        state.modelsLoading = false;
        state.modelsRefreshing = false;
        if (typeof onRefreshStateChange === 'function') onRefreshStateChange(false);
        ctx.bumpModelsRev();
        if (coldLoad || !state.openMenuKey) ctx.renderModels();
      }
    }
  }

  async function saveModelDefault(targetId, key, value) {
    if (!adapter || typeof adapter.saveConfig !== 'function') return;
    const fieldKey = `${targetId}:${key}`;
    const seq = (ctx.modelSaveSeq.get(fieldKey) || 0) + 1;
    ctx.modelSaveSeq.set(fieldKey, seq);

    if (!ctx.confirmedModelDefaults.has(fieldKey)) {
      const existing =
        (state.models && state.models.defaults && state.models.defaults[targetId]) || {};
      const hasExisting = Object.prototype.hasOwnProperty.call(existing, key);
      ctx.confirmedModelDefaults.set(fieldKey, {
        has: hasExisting,
        value: hasExisting ? existing[key] : undefined,
      });
    }
    const fallback = ctx.confirmedModelDefaults.get(fieldKey);

    // Optimistic update before persisting
    if (state.models) {
      const defaults = state.models.defaults || {};
      defaults[targetId] = { ...(defaults[targetId] || {}), [key]: value };
      state.models.defaults = defaults;
    }
    if (state.modelsNoticeTone === 'error') {
      state.modelsNotice = '';
      state.modelsNoticeTone = '';
    }
    ctx.bumpModelsRev();
    ctx.renderModels();

    try {
      const res = await adapter.saveConfig({ target: targetId, key, value });
      if (ctx.modelSaveSeq.get(fieldKey) !== seq) return;
      if (!res || res.ok === false) {
        throw new Error((res && (res.error || res.message)) || 'request failed');
      }
      const cached =
        adapter && typeof adapter === 'object' ? ADAPTER_MODELS_CACHE.get(adapter) : null;
      if (cached) {
        cached.defaults = {
          ...(cached.defaults || {}),
          [targetId]: { ...((cached.defaults && cached.defaults[targetId]) || {}), [key]: value },
        };
        cached.ts = Date.now();
      }
      if (state.destroyed) return;
      ctx.confirmedModelDefaults.set(fieldKey, { has: true, value });
      if (state.models) writeAdapterModelsCache(adapter, state.models);
      state.modelsNotice = t().modelSaved;
      state.modelsNoticeTone = 'ok';
      state.lastSavedTarget = targetId;
      state.lastSavedSeq += 1;
    } catch (err) {
      if (state.destroyed || ctx.modelSaveSeq.get(fieldKey) !== seq) return;
      if (state.models && state.models.defaults) {
        const rolled = { ...(state.models.defaults[targetId] || {}) };
        if (fallback && fallback.has) rolled[key] = fallback.value;
        else delete rolled[key];
        state.models.defaults = { ...state.models.defaults, [targetId]: rolled };
      }
      state.modelsNotice = `${t().modelSaveFailed}: ${err.message}`;
      state.modelsNoticeTone = 'error';
      state.lastSavedTarget = '';
    }
    ctx.bumpModelsRev();
    ctx.renderModels();
  }

  function ensureLoaded(refresh) {
    if (refresh) {
      void loadModels(true);
      return;
    }
    if (
      !state.modelsLoading &&
      !state.modelsRefreshing &&
      (!state.models || !ctx.hasFetchedThisMount)
    ) {
      void loadModels(false);
    }
  }

  function setSlots(nextSlots) {
    ctx.activeSlots = nextSlots || null;
  }

  function retryProbe(targetId) {
    if (!adapter || typeof adapter.listModels !== 'function') return;
    void refreshPendingTarget(targetId, ctx.loadSeq);
  }

  function setSavedSlots(nextSlots) {
    ctx.activeSavedSlots = nextSlots || null;
  }

  return { ensureLoaded, loadModels, retryProbe, saveModelDefault, setSavedSlots, setSlots };
}
