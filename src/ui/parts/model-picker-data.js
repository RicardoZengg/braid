function createModelPickerData(ctx) {
  const { state, adapter, t, onRefreshStateChange } = ctx;

  if (!state.models && adapter && typeof adapter === 'object') {
    const cached = ADAPTER_MODELS_CACHE.get(adapter);
    if (cached && Date.now() - cached.ts < MODELS_CLIENT_CACHE_TTL_MS) {
      state.models = {
        targets: { ...(cached.targets || {}) },
        defaults: cloneModelDefaults(cached.defaults),
        mappings: cached.mappings ? { ...cached.mappings } : {},
        effective: { ...cached.effective },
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
    if (state.destroyed) return;
    setProbe(targetId, status, reason);
    ctx.bumpModelsRev();
    if (!state.openMenuKey || ctx.order?.active) ctx.renderModels();
  }

  let saveSequence = 0;

  // 刷新启动时仍在保存的字段也可能读到旧值。模型后缀和强度必须一起保留。
  function captureModelChanges() {
    const saved = new Map(ctx.modelSaveSeq);
    for (const key of ctx.inFlightSaves) saved.delete(key);
    return (targetId) => {
      for (const [key, seq] of ctx.modelSaveSeq) {
        if (key.startsWith(targetId + ':') && saved.get(key) !== seq) return true;
      }
      return false;
    };
  }

  async function refreshPendingTarget(targetId, mySeq) {
    if (state.destroyed) return;
    if (!adapter || typeof adapter.listModels !== 'function') return;
    const changed = captureModelChanges();
    settleProbe(targetId, 'probing', '');
    try {
      const res = await adapter.listModels({ target: targetId, refresh: true });
      if (state.destroyed || mySeq !== ctx.loadSeq) return;
      if (!res || res.ok === false || !res.targets || !res.targets[targetId] || !state.models) {
        settleProbe(targetId, 'error', (res && (res.error || res.message)) || t().setProbeError);
        return;
      }
      state.models.targets = { ...state.models.targets, [targetId]: res.targets[targetId] };
      if (!changed(targetId)) {
        if (res.defaults?.[targetId]) {
          const entry = { ...state.models.defaults?.[targetId], ...res.defaults[targetId] };
          state.models.defaults[targetId] = entry;
          for (const [key, value] of Object.entries(entry)) {
            ctx.confirmedModelDefaults.set(targetId + ':' + key, { has: true, value });
          }
        }
        if (res.effective?.[targetId]) state.models.effective[targetId] = res.effective[targetId];
      }
      if (res.mappings && typeof res.mappings === 'object') {
        state.models.mappings = { ...(state.models.mappings || {}), ...res.mappings };
      }
      if (!ctx.inFlightSaves.size) writeAdapterModelsCache(adapter, state.models);
      const info = res.targets[targetId];
      settleProbe(targetId, info?.error ? 'error' : 'cached', info?.error || info?.warning || '');
    } catch (err) {
      if (state.destroyed || mySeq !== ctx.loadSeq) return;
      settleProbe(targetId, 'error', (err && err.message) || t().setProbeError);
    }
  }

  async function loadModels(refresh) {
    if (state.destroyed) return;
    if (!adapter || typeof adapter.listModels !== 'function') return;
    ctx.hasFetchedThisMount = true;
    const mySeq = (ctx.loadSeq += 1);
    const changed = captureModelChanges();
    const coldLoad = !state.models;
    if (coldLoad) state.modelsLoading = true;
    else state.modelsRefreshing = true;
    state.modelsError = '';
    if (typeof onRefreshStateChange === 'function') onRefreshStateChange(true);
    ctx.bumpModelsRev();
    if (coldLoad) ctx.renderModels();
    try {
      const res = await adapter.listModels(
        refresh ? { refresh: true } : { refresh: false, fast: true }
      );
      if (state.destroyed || mySeq !== ctx.loadSeq) return;
      if (!res || res.ok === false) {
        throw new Error((res && (res.error || res.message)) || 'request failed');
      }
      const defaults = cloneModelDefaults(res.defaults);
      const effective = { ...res.effective };
      for (const targetId of Object.keys(state.models?.defaults || {})) {
        if (!changed(targetId)) continue;
        defaults[targetId] = state.models.defaults[targetId];
        effective[targetId] = state.models.effective?.[targetId];
      }
      const targets = res.targets || {};
      state.models = { targets, defaults, mappings: res.mappings || {}, effective };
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
      if (!ctx.inFlightSaves.size) {
        seedConfirmedDefaults(ctx.confirmedModelDefaults, defaults);
        writeAdapterModelsCache(adapter, state.models);
      }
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
        if (coldLoad || !state.openMenuKey || ctx.order?.active) ctx.renderModels();
      }
    }
  }

  async function saveModelDefault(targetId, key, value) {
    if (state.destroyed) return;
    if (ctx.draft) {
      ctx.draft[key] = value;
      ctx.bumpModelsRev();
      ctx.renderModels();
      return;
    }
    if (!adapter || typeof adapter.saveConfig !== 'function') return;
    const fieldKey = `${targetId}:${key}`;
    const seq = ++saveSequence;
    ctx.modelSaveSeq.set(fieldKey, seq);
    ctx.inFlightSaves.add(fieldKey);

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
    const effKind = key.startsWith('ask') ? 'ask' : 'send';
    const rowKey = targetId + ':' + effKind;
    ctx.modelSaveSeq.set(rowKey, seq);
    const effField = key === 'model' || key === 'askModel' ? 'model' : 'effort';
    const hasEffKind = Boolean(state.models?.effective?.[targetId]?.[effKind]);
    const prevEffVal = hasEffKind ? state.models.effective[targetId][effKind][effField] : undefined;

    // Optimistic update before persisting
    if (state.models) {
      const defaults = state.models.defaults || {};
      defaults[targetId] = { ...(defaults[targetId] || {}), [key]: value };
      state.models.defaults = defaults;
      if (hasEffKind) {
        state.models.effective[targetId] = {
          ...state.models.effective[targetId],
          [effKind]: { ...state.models.effective[targetId][effKind], [effField]: value },
        };
      }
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
      const saved = res.defaults?.[targetId]?.[key] ?? value;
      const cached = ADAPTER_MODELS_CACHE.get(adapter);
      const resolved = res.effective?.[targetId];
      // 同一行可能连续保存模型和强度，只采用最新响应的组合值。
      for (const models of [cached, state.models]) {
        if (!models) continue;
        models.defaults[targetId] = { ...models.defaults[targetId], [key]: saved };
        if (resolved?.[effKind] && ctx.modelSaveSeq.get(rowKey) === seq) {
          const current = models.effective?.[targetId];
          models.effective[targetId] = { ...resolved, ...current, [effKind]: resolved[effKind] };
        }
      }
      if (cached) cached.ts = Date.now();
      if (state.destroyed) return;
      ctx.confirmedModelDefaults.set(fieldKey, { has: true, value: saved });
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
      if (hasEffKind && state.models?.effective?.[targetId]?.[effKind]) {
        state.models.effective[targetId] = {
          ...state.models.effective[targetId],
          [effKind]: { ...state.models.effective[targetId][effKind], [effField]: prevEffVal },
        };
      }
      state.modelsNotice = `${t().modelSaveFailed}: ${err.message}`;
      state.modelsNoticeTone = 'error';
      state.lastSavedTarget = targetId;
    } finally {
      if (ctx.modelSaveSeq.get(fieldKey) === seq) ctx.inFlightSaves.delete(fieldKey);
    }
    if (!state.destroyed) {
      ctx.bumpModelsRev();
      ctx.renderModels();
    }
  }

  function ensureLoaded(refresh) {
    if (state.destroyed) return;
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
    if (state.destroyed) return;
    if (!adapter || typeof adapter.listModels !== 'function') return;
    if (
      state.modelsLoading ||
      state.modelsRefreshing ||
      state.modelProbe?.[targetId]?.status === 'probing'
    )
      return;
    if (!state.models) return loadModels(true);
    void refreshPendingTarget(targetId, ctx.loadSeq);
  }

  function setSavedSlots(nextSlots) {
    ctx.activeSavedSlots = nextSlots || null;
  }

  return { ensureLoaded, loadModels, retryProbe, saveModelDefault, setSavedSlots, setSlots };
}
