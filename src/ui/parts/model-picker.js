const ADAPTER_MODELS_CACHE = new WeakMap();
const MODELS_CLIENT_CACHE_TTL_MS = 5 * 60 * 1000;

function cloneModelDefaults(defaults) {
  const out = {};
  for (const [k, v] of Object.entries(defaults || {})) {
    out[k] = v && typeof v === 'object' ? { ...v } : v;
  }
  return out;
}

function stripAgyEffortSuffix(modelId) {
  return String(modelId || '').replace(/-(low|medium|high|xhigh)$/iu, '');
}

function matchModelChoice(targetId, choices, rawModel, targetMappings) {
  const raw = String(rawModel || '').trim();
  if (!raw || raw === 'inherit') return choices[0];
  const findExact = (id) =>
    id ? choices.find((c) => !c.isInherit && c.value === id) || null : null;
  const findByBase = (id) => {
    if (!id || id.includes('/')) return null;
    const suffix = `/${id}`;
    const hits = choices.filter((c) => !c.isInherit && c.value.endsWith(suffix));
    return hits.length === 1 ? hits[0] : null;
  };
  const matchCandidate = (id) => {
    const exact = findExact(id);
    if (exact) return exact;
    if (targetId === 'agy') {
      const stripped = stripAgyEffortSuffix(id);
      if (stripped && stripped !== id) {
        const hit = findExact(stripped);
        if (hit) return hit;
      }
    }
    return findByBase(id);
  };
  const direct = matchCandidate(raw);
  if (direct) return direct;
  if (targetMappings && typeof targetMappings === 'object') {
    const mapped = targetMappings[raw] || targetMappings[raw.toLowerCase()];
    if (typeof mapped === 'string' && mapped.trim()) {
      const mappedHit = matchCandidate(mapped.trim());
      if (mappedHit) return mappedHit;
    }
  }
  return null;
}

function createModelPicker({
  state,
  adapter,
  host,
  root,
  scrollEl,
  mountHost,
  slotMap,
  savedSlotMap,
  t,
  isTargetEnabled,
  onMenuClosed,
  onRefreshStateChange,
}) {
  let activeSlots = slotMap || null;
  let activeSavedSlots = savedSlotMap || null;
  let modelSection = null;
  let modelToggle = null;
  let modelChevron = null;
  let modelTitle = null;
  let modelCollapse = null;
  let modelBody = null;
  let modelNotice = null;
  let lastModelsSig = '';
  let pendingModelFocus = null;
  let deferredFocusEl = null;
  let openTriggerEl = null;
  let openPopoverEl = null;
  let openMenuSource = null;
  let renderedMenuKey = null;
  let hoverCloseTimer = null;
  let hoverSuppressUntil = 0;
  let effortDragging = false;
  let menuListenersAttached = false;
  let isRendering = false;
  let needsRerender = false;
  let tearingDown = false;
  let teardownSeq = 0;
  let deferredDragRender = false;
  let loadSeq = 0;
  let hasFetchedThisMount = false;
  const ownedPopovers = new Set();
  const exitingPopovers = new Set();
  const confirmedModelDefaults = new Map();
  const modelSaveSeq = new Map();

  function canAnimateDom() {
    return Boolean(
      typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function'
    );
  }

  function removeNodeSafe(node) {
    if (!node) return;
    if (typeof node.remove === 'function') node.remove();
    else if (node.parentNode && typeof node.parentNode.removeChild === 'function') {
      node.parentNode.removeChild(node);
    }
  }

  function flushExitingPopovers() {
    for (const entry of exitingPopovers) {
      clearTimeout(entry.timer);
      detachPopoverNode(entry.node);
    }
    exitingPopovers.clear();
  }

  // Detaching a focused <input type="range"> can fire `change` synchronously, which re-enters
  // renderModels() while the outer pass is still tearing down. Suppress those phantom events.
  function detachPopoverNode(node) {
    if (!node) return;
    ownedPopovers.delete(node);
    teardownSeq += 1;
    tearingDown = true;
    try {
      removeNodeSafe(node);
    } finally {
      tearingDown = false;
    }
  }

  // Every popover this instance created is tracked, so a stale one can never survive a re-render.
  function sweepOwnedPopovers(keep) {
    for (const node of [...ownedPopovers]) {
      if (keep && node === keep) continue;
      detachPopoverNode(node);
    }
    flushExitingPopovers();
  }

  function cancelHoverClose() {
    if (hoverCloseTimer) {
      clearTimeout(hoverCloseTimer);
      hoverCloseTimer = null;
    }
  }

  function clearMenuTimers() {
    cancelHoverClose();
  }

  function scheduleHoverClose() {
    cancelHoverClose();
    if (state.destroyed || !state.openMenuKey || effortDragging) return;
    if (openMenuSource !== 'hover') return;
    hoverCloseTimer = setTimeout(() => {
      hoverCloseTimer = null;
      if (state.destroyed || !state.openMenuKey || effortDragging) return;
      if (openMenuSource === 'hover') closeModelMenu(false);
    }, HOVER_CLOSE_MS);
  }

  function bumpModelsRev() {
    state.modelsRenderRev += 1;
  }

  function flushDeferredDragRender() {
    if (!deferredDragRender) return;
    deferredDragRender = false;
    if (state.destroyed) return;
    renderModels(true);
  }

  function canPortalPopover(trigger) {
    return Boolean(
      typeof document !== 'undefined' &&
      document.body &&
      typeof document.body.appendChild === 'function' &&
      trigger &&
      typeof trigger.getBoundingClientRect === 'function'
    );
  }

  function positionPopover(popover, trigger) {
    if (!popover || !trigger || typeof trigger.getBoundingClientRect !== 'function') return;
    const rect = trigger.getBoundingClientRect();
    const win = typeof window !== 'undefined' ? window : null;
    const docEl = typeof document !== 'undefined' ? document.documentElement : null;
    const vw =
      (win && Number.isFinite(win.innerWidth) && win.innerWidth > 0 ? win.innerWidth : 0) ||
      (docEl && Number.isFinite(docEl.clientWidth) && docEl.clientWidth > 0
        ? docEl.clientWidth
        : 0);
    const vh =
      (win && Number.isFinite(win.innerHeight) && win.innerHeight > 0 ? win.innerHeight : 0) ||
      (docEl && Number.isFinite(docEl.clientHeight) && docEl.clientHeight > 0
        ? docEl.clientHeight
        : 0);

    const triggerW = Number.isFinite(rect.width) ? rect.width : 0;
    const desiredW = Math.min(POPOVER_MAX_WIDTH, Math.max(triggerW, POPOVER_MIN_WIDTH));
    const maxW = vw > POPOVER_EDGE_PAD * 2 ? vw - POPOVER_EDGE_PAD * 2 : 0;
    const width = maxW > 0 ? Math.min(desiredW, maxW) : desiredW;

    let left = Number.isFinite(rect.left) ? rect.left : POPOVER_EDGE_PAD;
    if (vw > 0) {
      if (left + width > vw - POPOVER_EDGE_PAD) left = vw - POPOVER_EDGE_PAD - width;
      if (left < POPOVER_EDGE_PAD) left = POPOVER_EDGE_PAD;
    }

    const topBelow = (Number.isFinite(rect.bottom) ? rect.bottom : 0) + POPOVER_GAP;
    const availBelow = vh > 0 ? vh - topBelow - POPOVER_EDGE_PAD : 0;
    const availAbove =
      vh > 0 ? (Number.isFinite(rect.top) ? rect.top : 0) - POPOVER_GAP - POPOVER_EDGE_PAD : 0;
    const flipAbove = vh > 0 && availBelow < 180 && availAbove > availBelow;

    popover.style.position = 'fixed';
    popover.style.width = `${Math.round(width)}px`;
    popover.style.left = `${Math.round(left)}px`;
    popover.dataset.placement = flipAbove ? 'top' : 'bottom';
    if (flipAbove) {
      popover.style.top = '';
      popover.style.bottom = `${Math.round(vh - rect.top + POPOVER_GAP)}px`;
      popover.style.maxHeight = `${Math.max(120, Math.round(availAbove))}px`;
    } else {
      popover.style.bottom = '';
      popover.style.top = `${Math.round(topBelow)}px`;
      popover.style.maxHeight = vh > 0 ? `${Math.max(120, Math.round(availBelow))}px` : '';
    }
  }

  function removePopover(animate) {
    const node = openPopoverEl;
    openPopoverEl = null;
    openTriggerEl = null;
    // Sweep first: any popover this instance ever mounted must go, animated or not.
    for (const stale of [...ownedPopovers]) {
      if (stale !== node) detachPopoverNode(stale);
    }
    if (!node) return;
    if (animate && node.dataset && node.dataset.portal === 'true' && canAnimateDom()) {
      // Hand off to the exiting set so the next render does not cut the animation short.
      ownedPopovers.delete(node);
      node.dataset.state = 'closing';
      const entry = { node, timer: null };
      entry.timer = setTimeout(() => {
        exitingPopovers.delete(entry);
        detachPopoverNode(node);
      }, POPOVER_EXIT_MS);
      exitingPopovers.add(entry);
    } else {
      detachPopoverNode(node);
    }
  }

  function openModelMenu(menuKey, source, focusSpec) {
    clearMenuTimers();
    flushExitingPopovers();
    effortDragging = false;
    state.openMenuKey = menuKey;
    openMenuSource = source;
    if (focusSpec) pendingModelFocus = focusSpec;
    syncModelMenuListeners();
    bumpModelsRev();
    renderModels();
  }

  function closeModelMenu(restoreFocus) {
    clearMenuTimers();
    effortDragging = false;
    hoverSuppressUntil = Date.now() + HOVER_SUPPRESS_MS;
    const prevKey = state.openMenuKey;
    renderedMenuKey = null;
    if (!prevKey) {
      removePopover(false);
      syncModelMenuListeners();
      return;
    }
    state.openMenuKey = null;
    openMenuSource = null;
    removePopover(true);
    syncModelMenuListeners();
    if (restoreFocus) pendingModelFocus = { kind: 'trigger', key: prevKey };
    bumpModelsRev();
    if (!notifyMenuClosed()) renderModels();
  }

  function onModelMenuKeyDown(ev) {
    if (state.destroyed || !state.openMenuKey) return;
    if (ev && ev.key === 'Escape') {
      if (typeof ev.preventDefault === 'function') ev.preventDefault();
      // Closing the popover must not also close the Settings / Quick Settings modal behind it.
      if (typeof ev.stopPropagation === 'function') ev.stopPropagation();
      closeModelMenu(true);
    }
  }

  function onModelMenuPointerDown(ev) {
    if (state.destroyed || !state.openMenuKey) return;
    const target = ev && ev.target;
    const insideTrigger =
      openTriggerEl &&
      target &&
      typeof openTriggerEl.contains === 'function' &&
      openTriggerEl.contains(target);
    const insidePopover =
      openPopoverEl &&
      target &&
      typeof openPopoverEl.contains === 'function' &&
      openPopoverEl.contains(target);
    if (insideTrigger || insidePopover) return;
    closeModelMenu(false);
  }

  function onModelMenuPointerMove(ev) {
    if (state.destroyed || !state.openMenuKey || effortDragging) return;
    if (openMenuSource !== 'hover') return;
    const target = ev && ev.target;
    const insideTrigger =
      openTriggerEl &&
      target &&
      typeof openTriggerEl.contains === 'function' &&
      openTriggerEl.contains(target);
    const insidePopover =
      openPopoverEl &&
      target &&
      typeof openPopoverEl.contains === 'function' &&
      openPopoverEl.contains(target);
    if (insideTrigger || insidePopover) {
      cancelHoverClose();
    } else if (!hoverCloseTimer) {
      scheduleHoverClose();
    }
  }

  function onModelMenuWindowBlur() {
    if (state.destroyed || !state.openMenuKey || effortDragging) return;
    closeModelMenu(false);
  }

  function onModelMenuReposition(ev) {
    if (state.destroyed || !state.openMenuKey || !openPopoverEl || !openTriggerEl) return;
    // Scrolling inside the portaled popover itself must never close or move it.
    const evTarget = ev && ev.target;
    if (
      evTarget &&
      evTarget.nodeType &&
      typeof openPopoverEl.contains === 'function' &&
      openPopoverEl.contains(evTarget)
    ) {
      return;
    }
    if (
      typeof scrollEl.getBoundingClientRect === 'function' &&
      typeof openTriggerEl.getBoundingClientRect === 'function'
    ) {
      const scRect = scrollEl.getBoundingClientRect();
      const trRect = openTriggerEl.getBoundingClientRect();
      if (
        Number.isFinite(scRect.height) &&
        scRect.height > 0 &&
        (trRect.bottom < scRect.top || trRect.top > scRect.bottom)
      ) {
        closeModelMenu(false);
        return;
      }
    }
    if (openPopoverEl.dataset.portal === 'true') {
      positionPopover(openPopoverEl, openTriggerEl);
    }
  }

  function syncModelMenuListeners() {
    if (typeof document === 'undefined') return;
    const shouldAttach = Boolean(state.openMenuKey && !state.destroyed);
    if (shouldAttach && !menuListenersAttached) {
      if (typeof document.addEventListener === 'function') {
        document.addEventListener('keydown', onModelMenuKeyDown, true);
        document.addEventListener('pointerdown', onModelMenuPointerDown, true);
        document.addEventListener('pointermove', onModelMenuPointerMove, { passive: true });
        if (
          document.documentElement &&
          typeof document.documentElement.addEventListener === 'function'
        ) {
          document.documentElement.addEventListener('mouseleave', scheduleHoverClose);
        }
        if (typeof scrollEl.addEventListener === 'function') {
          scrollEl.addEventListener('scroll', onModelMenuReposition);
        }
        // Portaled popovers live outside scrollEl; catch page/modal scrolls in the capture phase.
        document.addEventListener('scroll', onModelMenuReposition, true);
        if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
          window.addEventListener('resize', onModelMenuReposition);
          window.addEventListener('blur', onModelMenuWindowBlur);
        }
        menuListenersAttached = true;
      }
    } else if (!shouldAttach && menuListenersAttached) {
      if (typeof document.removeEventListener === 'function') {
        document.removeEventListener('keydown', onModelMenuKeyDown, true);
        document.removeEventListener('pointerdown', onModelMenuPointerDown, true);
        document.removeEventListener('pointermove', onModelMenuPointerMove);
        document.removeEventListener('scroll', onModelMenuReposition, true);
      }
      if (
        document.documentElement &&
        typeof document.documentElement.removeEventListener === 'function'
      ) {
        document.documentElement.removeEventListener('mouseleave', scheduleHoverClose);
      }
      if (typeof scrollEl.removeEventListener === 'function') {
        scrollEl.removeEventListener('scroll', onModelMenuReposition);
      }
      if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
        window.removeEventListener('resize', onModelMenuReposition);
        window.removeEventListener('blur', onModelMenuWindowBlur);
      }
      menuListenersAttached = false;
    }
  }

  function notifyMenuClosed() {
    if (typeof onMenuClosed === 'function') return Boolean(onMenuClosed());
    return false;
  }

  function writeAdapterModelsCache(payload) {
    if (!adapter || typeof adapter !== 'object' || !payload) return;
    ADAPTER_MODELS_CACHE.set(adapter, {
      targets: { ...(payload.targets || {}) },
      defaults: cloneModelDefaults(payload.defaults),
      mappings: payload.mappings ? { ...payload.mappings } : {},
      ts: Date.now(),
    });
  }

  function seedConfirmedDefaults(defaults) {
    confirmedModelDefaults.clear();
    const map = defaults || {};
    for (const targetId of Object.keys(map)) {
      const entry = map[targetId];
      if (!entry || typeof entry !== 'object') continue;
      for (const key of ['model', 'effort', 'askModel', 'askEffort']) {
        if (Object.prototype.hasOwnProperty.call(entry, key)) {
          confirmedModelDefaults.set(`${targetId}:${key}`, { has: true, value: entry[key] });
        }
      }
    }
  }

  if (!state.models && adapter && typeof adapter === 'object') {
    const cached = ADAPTER_MODELS_CACHE.get(adapter);
    if (cached && Date.now() - cached.ts < MODELS_CLIENT_CACHE_TTL_MS) {
      state.models = {
        targets: { ...(cached.targets || {}) },
        defaults: cloneModelDefaults(cached.defaults),
        mappings: cached.mappings ? { ...cached.mappings } : {},
      };
      seedConfirmedDefaults(state.models.defaults);
    }
  }

  function ensureModelSection() {
    if (modelSection) return;
    modelSection = el('div', 'braid-model-section');
    const header = el('div', 'braid-model-header');
    modelToggle = el('button', 'braid-model-toggle');
    modelToggle.type = 'button';
    modelChevron = createDisclosureEl(false, 'sm');
    modelTitle = el('span', 'braid-model-title');
    modelToggle.append(modelChevron, modelTitle);
    header.appendChild(modelToggle);
    modelCollapse = el('div', 'braid-collapse');
    modelCollapse.dataset.open = 'false';
    modelCollapse.setAttribute('aria-hidden', 'true');
    const modelCollapseInner = el('div', 'braid-collapse-inner');
    modelBody = el('div', 'braid-model-body');
    modelCollapseInner.appendChild(modelBody);
    modelCollapse.appendChild(modelCollapseInner);
    modelNotice = el('div', 'braid-model-notice');
    modelNotice.hidden = true;
    modelSection.append(header, modelCollapse, modelNotice);
    mountHost.appendChild(modelSection);
    modelToggle.addEventListener('click', () => {
      state.modelsExpanded = !state.modelsExpanded;
      if (!state.modelsExpanded && state.openMenuKey) {
        clearMenuTimers();
        effortDragging = false;
        state.openMenuKey = null;
        openMenuSource = null;
        renderedMenuKey = null;
        removePopover(true);
        syncModelMenuListeners();
      }
      if (state.modelsExpanded && !state.models && !state.modelsLoading) {
        void loadModels(false);
      }
      bumpModelsRev();
      renderModels();
    });
  }

  async function refreshPendingTarget(targetId, mySeq) {
    if (!adapter || typeof adapter.listModels !== 'function') return;
    try {
      const res = await adapter.listModels({ target: targetId, refresh: true });
      if (state.destroyed || mySeq !== loadSeq) return;
      if (!res || res.ok === false || !res.targets || !res.targets[targetId] || !state.models) {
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
          if (!modelSaveSeq.has(`${targetId}:${k}`)) {
            curDef[k] = v;
            confirmedModelDefaults.set(`${targetId}:${k}`, { has: true, value: v });
          }
        }
        state.models.defaults = { ...(state.models.defaults || {}), [targetId]: curDef };
      }
      if (res.mappings && typeof res.mappings === 'object') {
        state.models.mappings = { ...(state.models.mappings || {}), ...res.mappings };
      }
      writeAdapterModelsCache(state.models);
      bumpModelsRev();
      if (!state.openMenuKey) renderModels();
    } catch {
      /* ignore silent background probe errors */
    }
  }

  async function loadModels(refresh) {
    if (!adapter || typeof adapter.listModels !== 'function') return;
    hasFetchedThisMount = true;
    const mySeq = (loadSeq += 1);
    const coldLoad = !state.models;
    if (coldLoad) state.modelsLoading = true;
    else state.modelsRefreshing = true;
    state.modelsError = '';
    if (typeof onRefreshStateChange === 'function') onRefreshStateChange(true);
    bumpModelsRev();
    if (coldLoad) renderModels();
    try {
      const reqOpts = refresh ? { refresh: true } : { refresh: false, fast: true };
      const res = await adapter.listModels(reqOpts);
      if (state.destroyed || mySeq !== loadSeq) return;
      if (!res || res.ok === false) {
        throw new Error((res && (res.error || res.message)) || 'request failed');
      }
      const defaults = res.defaults || {};
      const targets = res.targets || {};
      const mappings = res.mappings || {};
      state.models = { targets, defaults, mappings };
      if (state.modelsNoticeTone === 'error') {
        state.modelsNotice = '';
        state.modelsNoticeTone = '';
      }
      seedConfirmedDefaults(defaults);
      writeAdapterModelsCache(state.models);
      if (!refresh) {
        for (const targetId of Object.keys(targets)) {
          if (targets[targetId] && targets[targetId].pending_probe) {
            void refreshPendingTarget(targetId, mySeq);
          }
        }
      }
    } catch (err) {
      if (state.destroyed || mySeq !== loadSeq) return;
      if (!state.models) {
        state.modelsError = `${t().modelsError}: ${err.message}`;
      } else {
        state.modelsNotice = `${t().modelsError}: ${err.message}`;
        state.modelsNoticeTone = 'error';
      }
    } finally {
      if (!state.destroyed && mySeq === loadSeq) {
        state.modelsLoading = false;
        state.modelsRefreshing = false;
        if (typeof onRefreshStateChange === 'function') onRefreshStateChange(false);
        bumpModelsRev();
        if (coldLoad || !state.openMenuKey) renderModels();
      }
    }
  }

  async function saveModelDefault(targetId, key, value) {
    if (!adapter || typeof adapter.saveConfig !== 'function') return;
    const fieldKey = `${targetId}:${key}`;
    const seq = (modelSaveSeq.get(fieldKey) || 0) + 1;
    modelSaveSeq.set(fieldKey, seq);

    if (!confirmedModelDefaults.has(fieldKey)) {
      const existing =
        (state.models && state.models.defaults && state.models.defaults[targetId]) || {};
      const hasExisting = Object.prototype.hasOwnProperty.call(existing, key);
      confirmedModelDefaults.set(fieldKey, {
        has: hasExisting,
        value: hasExisting ? existing[key] : undefined,
      });
    }
    const fallback = confirmedModelDefaults.get(fieldKey);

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
    bumpModelsRev();
    renderModels();

    try {
      const res = await adapter.saveConfig({ target: targetId, key, value });
      if (modelSaveSeq.get(fieldKey) !== seq) return;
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
      confirmedModelDefaults.set(fieldKey, { has: true, value });
      if (state.models) writeAdapterModelsCache(state.models);
      state.modelsNotice = t().modelSaved;
      state.modelsNoticeTone = 'ok';
      state.lastSavedTarget = targetId;
      state.lastSavedSeq += 1;
    } catch (err) {
      if (state.destroyed || modelSaveSeq.get(fieldKey) !== seq) return;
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
    bumpModelsRev();
    renderModels();
  }

  function buildModelListbox(
    targetId,
    choices,
    effectiveModel,
    effortMeta,
    menuKey,
    listboxId,
    ariaLabel,
    onSelect
  ) {
    const listbox = el('div', 'braid-model-listbox');
    listbox.id = listboxId;
    listbox.setAttribute('role', 'listbox');
    listbox.setAttribute('aria-label', ariaLabel);

    let selectedEffortEl = null;
    const optionEls = [];
    choices.forEach((choice, idx) => {
      const isSelected = choice.value === effectiveModel;
      const family = choice.isInherit
        ? 'inherit'
        : modelFamilyFor(targetId, choice.value, choice.primaryLabel);
      const opt = el('button', 'braid-model-option');
      opt.type = 'button';
      opt.setAttribute('role', 'option');
      opt.setAttribute('aria-selected', String(isSelected));
      opt.dataset.value = choice.value;
      opt.title = choice.fullTitle;

      const iconBox = el('span', 'braid-model-option-icon');
      iconBox.dataset.family = family;
      iconBox.setAttribute('aria-hidden', 'true');
      iconBox.appendChild(svgNode(MODEL_FAMILY_SVGS[family] || MODEL_FAMILY_SVGS.gemini));
      opt.appendChild(iconBox);

      const lineWrap = el('span', 'braid-model-option-line');
      lineWrap.appendChild(el('span', 'braid-model-option-main', choice.primaryLabel));
      if (choice.isInherit) {
        lineWrap.appendChild(el('span', 'braid-model-option-sub', choice.secondaryLabel));
      } else if (isSelected && effortMeta && effortMeta.hasEfforts) {
        const effortSpan = el(
          'span',
          'braid-model-option-effort',
          effortMeta.isEffortInherit ? '' : formatEffortLabel(effortMeta.effectiveEffort)
        );
        effortSpan.dataset.inherit = String(effortMeta.isEffortInherit);
        lineWrap.appendChild(effortSpan);
        selectedEffortEl = effortSpan;
      }
      opt.appendChild(lineWrap);

      if (isSelected) {
        const check = el('span', 'braid-model-option-check');
        check.setAttribute('aria-hidden', 'true');
        check.appendChild(svgNode(CHECK_INLINE_SVG));
        opt.appendChild(check);
      }

      opt.addEventListener('click', () => {
        onSelect(choice.value);
      });
      opt.addEventListener('keydown', (ev) => {
        if (!ev) return;
        const move = (nextIdx) => {
          if (typeof ev.preventDefault === 'function') ev.preventDefault();
          focusSafe(optionEls[nextIdx]);
        };
        if (ev.key === 'ArrowDown') move((idx + 1) % optionEls.length);
        else if (ev.key === 'ArrowUp') move((idx - 1 + optionEls.length) % optionEls.length);
        else if (ev.key === 'Home') move(0);
        else if (ev.key === 'End') move(optionEls.length - 1);
        else if (ev.key === 'Escape') {
          if (typeof ev.preventDefault === 'function') ev.preventDefault();
          if (typeof ev.stopPropagation === 'function') ev.stopPropagation();
          closeModelMenu(true);
        } else if (ev.key === 'Tab') {
          closeModelMenu(false);
        }
      });

      optionEls.push(opt);
      listbox.appendChild(opt);
    });

    if (
      pendingModelFocus &&
      pendingModelFocus.kind === 'option' &&
      pendingModelFocus.key === menuKey
    ) {
      const targetIdx =
        pendingModelFocus.index >= 0 && pendingModelFocus.index < optionEls.length
          ? pendingModelFocus.index
          : Math.max(
              0,
              choices.findIndex((c) => c.value === effectiveModel)
            );
      deferredFocusEl = optionEls[targetIdx] || null;
    }

    return { listbox, selectedEffortEl };
  }

  function buildEffortControl(
    tr,
    targetId,
    kind,
    kindLabel,
    efforts,
    currentEffort,
    triggerEffortEl,
    selectedEffortEl
  ) {
    const isAsk = kind === 'ask';
    const effortKey = `${targetId}:${kind}`;
    const effectiveEffort =
      currentEffort !== 'inherit' && efforts.includes(currentEffort) ? currentEffort : 'inherit';
    const isInherit = effectiveEffort === 'inherit';

    const effortBox = el('div', 'braid-effort-select');
    effortBox.setAttribute('role', 'group');
    effortBox.setAttribute('aria-label', `${targetId} ${kindLabel} effort`);
    effortBox.dataset.inherit = String(isInherit);
    effortBox.dataset.selected = String(!isInherit);

    const activeIdx = isInherit ? 0 : Math.max(0, efforts.indexOf(effectiveEffort));
    const maxIdx = Math.max(0, efforts.length - 1);

    const head = el('div', 'braid-effort-head');
    const labelEl = el('span', 'braid-effort-label', tr.effortLabel);

    const valueEl = el(
      'span',
      'braid-effort-value',
      isInherit ? tr.effortDefaultChip : formatEffortLabel(effectiveEffort)
    );
    valueEl.dataset.inherit = String(isInherit);
    valueEl.setAttribute('aria-hidden', 'true');

    const chip = el('button', 'braid-effort-chip', tr.effortDefaultChip);
    chip.type = 'button';
    chip.title = tr.inheritLabel;
    chip.dataset.active = String(isInherit);
    chip.setAttribute('aria-pressed', String(isInherit));
    chip.setAttribute('aria-label', `${targetId} ${kindLabel} effort: ${tr.inheritLabel}`);

    const headRight = el('span', 'braid-effort-head-right');
    headRight.append(chip, valueEl);
    head.append(labelEl, headRight);

    const track = el('div', 'braid-effort-track');
    track.dataset.inherit = String(isInherit);

    const rail = el('div', 'braid-effort-rail');
    rail.setAttribute('aria-hidden', 'true');
    const fill = el('div', 'braid-effort-fill');
    rail.appendChild(fill);
    const tickEls = [];
    if (efforts.length > 1) {
      const ticks = el('div', 'braid-effort-ticks');
      for (let i = 0; i < efforts.length; i += 1) {
        const tick = el('span', 'braid-effort-tick');
        const tickRatio = effortFillRatio(i, efforts.length, false);
        setStyleProp(
          tick,
          'left',
          `calc(${EFFORT_RAIL_HALF}px + ${tickRatio} * (100% - ${EFFORT_RAIL_H}px))`
        );
        tickEls.push(tick);
        ticks.appendChild(tick);
      }
      rail.appendChild(ticks);
    }

    const slider = el('input', 'braid-effort-slider');
    slider.type = 'range';
    slider.min = '0';
    slider.max = String(maxIdx);
    slider.step = '1';
    slider.value = String(activeIdx);
    slider.setAttribute('aria-label', `${targetId} ${kindLabel} effort`);
    slider.setAttribute('aria-valuemin', '0');
    slider.setAttribute('aria-valuemax', String(maxIdx));

    const thumb = el('span', 'braid-effort-thumb');
    thumb.setAttribute('aria-hidden', 'true');

    const applyEffortRatio = (ratio) => {
      const pct = `${Number((ratio * 100).toFixed(2))}%`;
      setStyleProp(track, '--braid-effort-ratio', String(ratio));
      setStyleProp(track, '--braid-effort-pct', pct);
      setStyleProp(slider, '--braid-effort-pct', pct);
    };

    const syncEffortVisual = (idx, inheritState) => {
      const level = efforts[idx];
      const ratio = effortFillRatio(idx, efforts.length, inheritState);
      const isApex = !inheritState && efforts.length > 1 && idx === efforts.length - 1;
      const display = inheritState ? tr.effortDefaultChip : formatEffortLabel(level);
      effortBox.dataset.inherit = String(inheritState);
      effortBox.dataset.selected = String(!inheritState);
      effortBox.dataset.apex = String(isApex);
      track.dataset.inherit = String(inheritState);
      track.dataset.apex = String(isApex);
      applyEffortRatio(ratio);
      slider.dataset.inherit = String(inheritState);
      slider.title = inheritState ? tr.inheritLabel : display;
      slider.setAttribute('aria-valuenow', String(idx));
      slider.setAttribute('aria-valuetext', inheritState ? tr.inheritLabel : level);
      chip.dataset.active = String(inheritState);
      chip.setAttribute('aria-pressed', String(inheritState));
      valueEl.textContent = display;
      valueEl.dataset.inherit = String(inheritState);
      for (let i = 0; i < tickEls.length; i += 1) {
        tickEls[i].dataset.filled = String(!inheritState && i <= idx);
      }
      if (triggerEffortEl) {
        triggerEffortEl.textContent = display;
        triggerEffortEl.dataset.inherit = String(inheritState);
      }
      if (selectedEffortEl) {
        selectedEffortEl.textContent = inheritState ? '' : display;
        selectedEffortEl.dataset.inherit = String(inheritState);
      }
    };

    syncEffortVisual(activeIdx, isInherit);
    track.append(rail, slider, thumb);

    const readSliderLevel = () => {
      const raw = Number(slider.value);
      const idx = Math.min(Math.max(0, Number.isFinite(raw) ? raw : 0), maxIdx);
      return { idx, level: efforts[idx] };
    };

    // Events from a slider that teardown already detached are stale; never save from them.
    const mountSeq = teardownSeq;
    const isLive = () => !tearingDown && teardownSeq === mountSeq && ownedPopovers.size > 0;
    // `change` and `pointerup` both follow a release; only the first one may save.
    let lastSavedLevel = null;
    const commitEffort = (level) => {
      if (level === lastSavedLevel) return;
      lastSavedLevel = level;
      pendingModelFocus = { kind: 'effort-slider', key: effortKey };
      void saveModelDefault(targetId, isAsk ? 'askEffort' : 'effort', level).then(
        flushDeferredDragRender,
        flushDeferredDragRender
      );
      flushDeferredDragRender();
    };

    const onEscape = (ev) => {
      if (ev && ev.key === 'Escape') {
        if (typeof ev.preventDefault === 'function') ev.preventDefault();
        if (typeof ev.stopPropagation === 'function') ev.stopPropagation();
        closeModelMenu(true);
      }
    };

    let pendingInheritPick = false;

    chip.addEventListener('click', () => {
      pendingModelFocus = { kind: 'effort-chip', key: effortKey };
      if (currentEffort !== 'inherit') {
        void saveModelDefault(targetId, isAsk ? 'askEffort' : 'effort', 'inherit');
      } else if (slider.dataset.inherit !== 'true') {
        bumpModelsRev();
        renderModels();
      }
    });
    chip.addEventListener('keydown', onEscape);

    let dragging = false;

    // Follow the pointer pixel by pixel while the range only knows whole levels; the release snaps.
    const previewDrag = (ev) => {
      if (!dragging || typeof track.getBoundingClientRect !== 'function') return;
      const rect = track.getBoundingClientRect();
      const span = rect.width - EFFORT_RAIL_H;
      if (!(span > 0)) return;
      const ratio = Math.min(1, Math.max(0, (ev.clientX - rect.left - EFFORT_RAIL_HALF) / span));
      syncEffortVisual(Math.round(ratio * maxIdx), false);
      applyEffortRatio(ratio);
    };

    slider.addEventListener('input', () => {
      if (dragging || !isLive()) return;
      const { idx } = readSliderLevel();
      syncEffortVisual(idx, false);
    });

    slider.addEventListener('change', () => {
      pendingInheritPick = false;
      if (!isLive()) return;
      const { level } = readSliderLevel();
      if (level === effectiveEffort) {
        flushDeferredDragRender();
        return;
      }
      commitEffort(level);
    });
    slider.addEventListener('keydown', onEscape);

    // A native range fires nothing when the value does not move, so an inherit slider parked at 0
    // would swallow the click that picks the first level.
    slider.addEventListener('pointerdown', (ev) => {
      dragging = true;
      effortDragging = true;
      cancelHoverClose();
      track.dataset.dragging = 'true';
      pendingInheritPick = slider.dataset.inherit === 'true';
      previewDrag(ev);
    });
    slider.addEventListener('pointermove', previewDrag);
    slider.addEventListener('pointercancel', () => {
      dragging = false;
      effortDragging = false;
      track.dataset.dragging = 'false';
      flushDeferredDragRender();
    });
    slider.addEventListener('pointerup', (ev) => {
      dragging = false;
      effortDragging = false;
      track.dataset.dragging = 'false';
      if (!isLive()) return;
      const { idx, level } = readSliderLevel();
      syncEffortVisual(idx, false);
      if (
        openMenuSource === 'hover' &&
        openPopoverEl &&
        typeof openPopoverEl.getBoundingClientRect === 'function' &&
        ev &&
        Number.isFinite(ev.clientX) &&
        Number.isFinite(ev.clientY)
      ) {
        const popRect = openPopoverEl.getBoundingClientRect();
        if (
          ev.clientX < popRect.left ||
          ev.clientX > popRect.right ||
          ev.clientY < popRect.top ||
          ev.clientY > popRect.bottom
        ) {
          scheduleHoverClose();
        }
      }
      if (!pendingInheritPick) return;
      pendingInheritPick = false;
      if (level === effectiveEffort) {
        flushDeferredDragRender();
        return;
      }
      commitEffort(level);
    });

    effortBox.append(head, track);

    if (pendingModelFocus && pendingModelFocus.key === effortKey) {
      if (pendingModelFocus.kind === 'effort-chip') deferredFocusEl = chip;
      else if (pendingModelFocus.kind === 'effort-slider') deferredFocusEl = slider;
    }

    return effortBox;
  }

  function buildModelLine(tr, targetId, kind, models, targetDefaults, targetMappings) {
    const isAsk = kind === 'ask';
    const kindLabel = isAsk ? tr.askLabel : tr.sendLabel;
    const menuKey = `${targetId}:${kind}`;
    const listboxId = `braid-model-listbox-${targetId}-${kind}`;
    const line = el('div', 'braid-model-line');
    line.appendChild(el('span', 'braid-model-kind', kindLabel));

    const choices = [
      {
        value: 'inherit',
        isInherit: true,
        shortLabel: tr.inheritLabel,
        primaryLabel: tr.effortDefaultChip,
        secondaryLabel: tr.inheritSub,
        fullTitle: `${tr.effortDefaultChip} · ${tr.inheritSub}`,
        efforts: [],
      },
      ...models.map((model) => {
        const shortLabel = formatPickerModelLabel(model);
        const secondaryLabel =
          model.label && model.label !== model.id && model.label !== shortLabel
            ? `${model.id} · ${model.label}`
            : model.id;
        const fullTitle =
          model.label && model.label !== model.id ? `${model.id} · ${model.label}` : model.id;
        return {
          value: model.id,
          isInherit: false,
          shortLabel,
          primaryLabel: shortLabel,
          secondaryLabel,
          fullTitle,
          efforts: model.efforts || [],
        };
      }),
    ];

    const currentModel = (isAsk ? targetDefaults.askModel : targetDefaults.model) || 'inherit';
    const currentEffort = (isAsk ? targetDefaults.askEffort : targetDefaults.effort) || 'inherit';
    let chosen = matchModelChoice(targetId, choices, currentModel, targetMappings);
    if (!chosen && currentModel && currentModel !== 'inherit') {
      const syntheticLabel = formatPickerModelLabel({ id: currentModel, label: currentModel });
      chosen = {
        value: currentModel,
        isInherit: false,
        shortLabel: syntheticLabel,
        primaryLabel: syntheticLabel,
        secondaryLabel: currentModel,
        fullTitle: currentModel,
        efforts: [],
      };
      choices.splice(1, 0, chosen);
    }
    if (!chosen) chosen = choices[0];
    const effectiveModel = chosen.value;
    const efforts = chosen.efforts || [];
    const hasEfforts = efforts.length > 0;
    const effectiveEffort =
      hasEfforts && currentEffort !== 'inherit' && efforts.includes(currentEffort)
        ? currentEffort
        : 'inherit';
    const isEffortInherit = effectiveEffort === 'inherit';
    const isSelected = effectiveModel !== 'inherit';
    const isOpen = state.openMenuKey === menuKey;

    const modelWrap = el('div', 'braid-select-wrap is-model');
    modelWrap.dataset.selected = String(isSelected);
    modelWrap.dataset.open = String(isOpen);

    const trigger = el('button', 'braid-model-select');
    trigger.type = 'button';
    trigger.dataset.value = effectiveModel;
    trigger.dataset.selected = String(isSelected);
    trigger.title =
      isSelected && hasEfforts
        ? `${chosen.fullTitle} · ${isEffortInherit ? tr.effortDefaultChip : formatEffortLabel(effectiveEffort)}`
        : chosen.fullTitle;
    trigger.setAttribute('aria-label', `${targetId} ${kindLabel}`);
    trigger.setAttribute('aria-haspopup', 'listbox');
    trigger.setAttribute('aria-expanded', String(isOpen));
    trigger.setAttribute('aria-controls', listboxId);

    const chosenFamily = isSelected
      ? modelFamilyFor(targetId, effectiveModel, chosen.shortLabel)
      : 'inherit';
    const iconSpan = el('span', 'braid-model-select-icon');
    iconSpan.dataset.family = chosenFamily;
    iconSpan.setAttribute('aria-hidden', 'true');
    iconSpan.appendChild(svgNode(MODEL_FAMILY_SVGS[chosenFamily] || MODEL_FAMILY_SVGS.gemini));
    trigger.appendChild(iconSpan);

    const valueLabel = el('span', 'braid-model-select-label', chosen.shortLabel);
    trigger.appendChild(valueLabel);

    let triggerEffortEl = null;
    if (hasEfforts) {
      triggerEffortEl = el(
        'span',
        'braid-model-select-effort',
        isEffortInherit ? tr.effortDefaultChip : formatEffortLabel(effectiveEffort)
      );
      triggerEffortEl.dataset.inherit = String(isEffortInherit);
      trigger.appendChild(triggerEffortEl);
    }

    const caretEl = el('span', 'braid-model-select-caret');
    caretEl.setAttribute('aria-hidden', 'true');
    caretEl.appendChild(svgNode(CHEVRON_DOWN_SVG));
    trigger.appendChild(caretEl);

    // Cold hover never opens (it races the click that follows); hovering only switches menus
    // while another one is already open.
    trigger.addEventListener('mouseenter', () => {
      if (state.destroyed) return;
      if (state.openMenuKey === menuKey) {
        cancelHoverClose();
        return;
      }
      if (!state.openMenuKey || Date.now() < hoverSuppressUntil) return;
      cancelHoverClose();
      openModelMenu(menuKey, 'hover', null);
    });

    trigger.addEventListener('mouseleave', () => {
      if (state.openMenuKey === menuKey) scheduleHoverClose();
    });

    trigger.addEventListener('click', () => {
      cancelHoverClose();
      if (state.openMenuKey === menuKey) {
        closeModelMenu(true);
      } else {
        openModelMenu(menuKey, 'click', {
          kind: 'option',
          key: menuKey,
          index: choices.findIndex((c) => c.value === effectiveModel),
        });
      }
    });

    trigger.addEventListener('keydown', (ev) => {
      if (!ev) return;
      if (ev.key === 'ArrowDown' || ev.key === 'ArrowUp') {
        if (typeof ev.preventDefault === 'function') ev.preventDefault();
        const curIdx = Math.max(
          0,
          choices.findIndex((c) => c.value === effectiveModel)
        );
        const nextIdx = ev.key === 'ArrowDown' ? curIdx : Math.max(0, choices.length - 1);
        openModelMenu(menuKey, 'keyboard', { kind: 'option', key: menuKey, index: nextIdx });
      } else if (ev.key === 'Escape' && isOpen) {
        if (typeof ev.preventDefault === 'function') ev.preventDefault();
        closeModelMenu(true);
      }
    });

    modelWrap.appendChild(trigger);
    if (
      pendingModelFocus &&
      pendingModelFocus.kind === 'trigger' &&
      pendingModelFocus.key === menuKey
    ) {
      deferredFocusEl = trigger;
    }

    if (isOpen) {
      const popover = el('div', 'braid-model-popover');
      popover.dataset.braidHost = host;
      const explicitTheme =
        (root.dataset && root.dataset.braidTheme) ||
        (typeof document !== 'undefined' &&
          document.documentElement &&
          document.documentElement.dataset &&
          document.documentElement.dataset.braidTheme) ||
        '';
      if (explicitTheme) popover.dataset.braidTheme = explicitTheme;

      popover.appendChild(el('div', 'braid-model-menu-title', tr.modelsMenuTitle));

      const { listbox, selectedEffortEl } = buildModelListbox(
        targetId,
        choices,
        effectiveModel,
        { hasEfforts, effectiveEffort, isEffortInherit, tr },
        menuKey,
        listboxId,
        `${targetId} ${kindLabel}`,
        (nextValue) => {
          clearMenuTimers();
          effortDragging = false;
          hoverSuppressUntil = Date.now() + HOVER_SUPPRESS_MS;
          state.openMenuKey = null;
          openMenuSource = null;
          renderedMenuKey = null;
          removePopover(true);
          // Defensive: never let this option's own popover outlive the selection.
          detachPopoverNode(popover);
          syncModelMenuListeners();
          pendingModelFocus = { kind: 'trigger', key: menuKey };
          const shouldSaveModel =
            nextValue !== effectiveModel || (nextValue === 'inherit' && currentModel !== 'inherit');
          if (shouldSaveModel) {
            const nextChoice = choices.find((c) => c.value === nextValue);
            const nextEfforts = (nextChoice && nextChoice.efforts) || [];
            const shouldResetEffort =
              currentEffort !== 'inherit' &&
              (nextValue === 'inherit' || !nextEfforts.includes(currentEffort));
            void saveModelDefault(targetId, isAsk ? 'askModel' : 'model', nextValue);
            if (shouldResetEffort) {
              void saveModelDefault(targetId, isAsk ? 'askEffort' : 'effort', 'inherit');
            }
            notifyMenuClosed();
          } else {
            bumpModelsRev();
            if (!notifyMenuClosed()) renderModels();
          }
        }
      );
      popover.appendChild(listbox);

      if (hasEfforts) {
        popover.appendChild(
          buildEffortControl(
            tr,
            targetId,
            kind,
            kindLabel,
            efforts,
            currentEffort,
            triggerEffortEl,
            selectedEffortEl
          )
        );
      }

      popover.addEventListener('mouseenter', () => {
        cancelHoverClose();
      });
      popover.addEventListener('mouseleave', () => {
        scheduleHoverClose();
      });

      if (canPortalPopover(trigger)) {
        popover.dataset.portal = 'true';
        document.body.appendChild(popover);
      } else {
        popover.dataset.portal = 'false';
        modelWrap.appendChild(popover);
      }
      ownedPopovers.add(popover);
      openTriggerEl = trigger;
      openPopoverEl = popover;
    }

    line.dataset.open = String(isOpen);
    line.dataset.hasEfforts = String(hasEfforts);
    line.appendChild(modelWrap);

    return line;
  }

  function hasTargetOverride(targetDefaults) {
    if (!targetDefaults) return false;
    return ['model', 'effort', 'askModel', 'askEffort'].some(
      (k) => targetDefaults[k] && targetDefaults[k] !== 'inherit'
    );
  }

  function finalizeRenderedPopover(animateOpen) {
    if (state.openMenuKey && !openPopoverEl) {
      state.openMenuKey = null;
      openMenuSource = null;
      renderedMenuKey = null;
      syncModelMenuListeners();
    } else if (openPopoverEl) {
      if (openTriggerEl && openPopoverEl.dataset.portal === 'true') {
        positionPopover(openPopoverEl, openTriggerEl);
      }
      const activePop = openPopoverEl;
      if (animateOpen) {
        activePop.dataset.state = 'entering';
        void activePop.offsetWidth;
        window.requestAnimationFrame(() => {
          if (!state.destroyed && openPopoverEl === activePop) {
            activePop.dataset.state = 'open';
          }
        });
      } else {
        activePop.dataset.state = 'open';
      }
      renderedMenuKey = state.openMenuKey;
    } else {
      renderedMenuKey = null;
    }
    if (deferredFocusEl) {
      focusSafe(deferredFocusEl);
      deferredFocusEl = null;
    }
    pendingModelFocus = null;
  }

  function renderInlineSlots(tr, animateOpen) {
    const discovered = (state.models && state.models.targets) || {};
    const defaults = (state.models && state.models.defaults) || {};
    const mappings = (state.models && state.models.mappings) || {};
    for (const targetId of MODEL_ORDER) {
      const slot = activeSlots[targetId];
      if (!slot) continue;
      slot.textContent = '';
      if (isTargetEnabled && !isTargetEnabled(targetId)) {
        slot.hidden = true;
        continue;
      }
      slot.hidden = false;
      if (state.modelsLoading) {
        const l = el('div', 'braid-model-hint is-inline', tr.modelsLoading);
        l.dataset.state = 'loading';
        slot.appendChild(l);
        continue;
      }
      if (state.modelsError) {
        const e = el('div', 'braid-model-hint is-inline', state.modelsError);
        e.dataset.state = 'error';
        slot.appendChild(e);
        continue;
      }
      const info = discovered[targetId];
      const models = Array.isArray(info && info.models) ? info.models : [];
      if (!models.length) {
        const emptyHint = el(
          'div',
          'braid-model-hint is-inline',
          (info && (info.warning || info.error)) || tr.modelsEmpty
        );
        emptyHint.dataset.state = info && info.error ? 'error' : 'empty';
        slot.appendChild(emptyHint);
        continue;
      }
      const targetDefaults = defaults[targetId] || {};
      const targetMappings = mappings[targetId] || null;
      const lines = el('div', 'braid-model-lines is-inline-grid');
      lines.append(
        buildModelLine(tr, targetId, 'send', models, targetDefaults, targetMappings),
        buildModelLine(tr, targetId, 'ask', models, targetDefaults, targetMappings)
      );
      slot.appendChild(lines);
    }
    finalizeRenderedPopover(animateOpen);
  }

  function renderSavedBadges(tr) {
    if (!activeSavedSlots) return;
    for (const targetId of MODEL_ORDER) {
      const slot = activeSavedSlots[targetId];
      if (!slot) continue;
      slot.textContent = '';
      const show = state.lastSavedTarget === targetId && state.modelsNoticeTone === 'ok';
      slot.hidden = !show;
      if (!show) continue;
      const savedBadge = el('span', 'braid-model-saved-badge is-inline-saved', tr.modelSaved);
      savedBadge.dataset.seq = String(state.lastSavedSeq);
      slot.appendChild(savedBadge);
    }
  }

  function renderModels(force) {
    // Nested sync events during DOM teardown must never mount a second popover: coalesce instead.
    if (isRendering) {
      needsRerender = true;
      return;
    }
    isRendering = true;
    try {
      do {
        needsRerender = false;
        // Rebuilding mid-drag would detach the focused range input; defer until release.
        if (effortDragging && openPopoverEl) {
          deferredDragRender = true;
          break;
        }
        renderModelsNow(force);
        force = false;
      } while (needsRerender && !state.destroyed);
    } finally {
      isRendering = false;
    }
  }

  function renderModelsNow(force) {
    const tr = t();
    const available = Boolean(adapter && typeof adapter.listModels === 'function');
    if (activeSlots) {
      if (!available) return;
      const animateOpen = Boolean(
        state.openMenuKey && state.openMenuKey !== renderedMenuKey && canAnimateDom()
      );
      removePopover(false);
      deferredFocusEl = null;
      renderInlineSlots(tr, animateOpen);
      renderSavedBadges(tr);
      sweepOwnedPopovers(openPopoverEl);
      return;
    }
    ensureModelSection();
    modelSection.hidden = !available;
    if (!available) return;

    const enabledSig = MODEL_ORDER.map((id) =>
      isTargetEnabled ? (isTargetEnabled(id) ? '1' : '0') : '1'
    ).join('');
    const sig = `${state.lang}|${state.modelsExpanded}|${state.modelsLoading}|${Boolean(state.modelsRefreshing)}|${state.modelsError}|${state.modelsNotice}|${state.modelsNoticeTone}|${state.openMenuKey || ''}|${state.modelsRenderRev}|${enabledSig}`;
    if (!force && sig === lastModelsSig) return;
    lastModelsSig = sig;

    modelTitle.textContent = tr.modelsTitle;
    modelChevron.dataset.open = String(state.modelsExpanded);
    modelToggle.setAttribute('aria-expanded', String(state.modelsExpanded));
    modelToggle.title = tr.modelsHint;
    modelCollapse.dataset.open = String(state.modelsExpanded);
    modelCollapse.setAttribute('aria-hidden', String(!state.modelsExpanded));
    modelNotice.textContent = state.modelsNotice || '';
    modelNotice.dataset.tone = state.modelsNoticeTone || 'ok';
    modelNotice.dataset.seq = String(state.lastSavedSeq);
    modelNotice.hidden = !state.modelsExpanded || !state.modelsNotice;

    const animateOpen = Boolean(
      state.openMenuKey && state.openMenuKey !== renderedMenuKey && canAnimateDom()
    );
    removePopover(false);
    deferredFocusEl = null;

    if (!state.modelsExpanded) {
      renderedMenuKey = null;
      if (state.openMenuKey) {
        state.openMenuKey = null;
        openMenuSource = null;
        syncModelMenuListeners();
      }
      pendingModelFocus = null;
      return;
    }

    modelBody.textContent = '';
    if (state.modelsLoading) {
      const loadingEl = el('div', 'braid-model-hint', tr.modelsLoading);
      loadingEl.dataset.state = 'loading';
      modelBody.appendChild(loadingEl);
      pendingModelFocus = null;
      return;
    }
    if (state.modelsError) {
      const errEl = el('div', 'braid-model-hint', state.modelsError);
      errEl.dataset.state = 'error';
      modelBody.appendChild(errEl);
      pendingModelFocus = null;
      return;
    }
    const discovered = (state.models && state.models.targets) || {};
    const defaults = (state.models && state.models.defaults) || {};
    const mappings = (state.models && state.models.mappings) || {};
    let rendered = 0;
    for (const targetId of MODEL_ORDER) {
      if (isTargetEnabled && !isTargetEnabled(targetId)) continue;
      const info = discovered[targetId];
      if (!info) continue;
      rendered += 1;
      const targetDefaults = defaults[targetId] || {};
      const row = el('div', 'braid-model-row');
      row.dataset.configured = String(hasTargetOverride(targetDefaults));

      const head = el('div', 'braid-model-head');
      const headTop = el('div', 'braid-model-head-top');
      const anchor = el('span', 'braid-model-anchor');
      if (info.source) anchor.title = `${targetId} · ${info.source}`;
      if (TARGET_PIXEL_SVGS[targetId]) {
        const icon = el('span', 'braid-model-icon');
        icon.appendChild(svgNode(TARGET_PIXEL_SVGS[targetId]));
        anchor.appendChild(icon);
      }
      anchor.appendChild(el('span', 'braid-model-target braid-mono', targetId));
      headTop.appendChild(anchor);

      const headMeta = el('span', 'braid-model-head-meta');
      if (state.lastSavedTarget === targetId && state.modelsNoticeTone === 'ok') {
        const savedBadge = el('span', 'braid-model-saved-badge', tr.modelSaved);
        savedBadge.dataset.seq = String(state.lastSavedSeq);
        headMeta.appendChild(savedBadge);
      }
      if (headMeta.children.length) headTop.appendChild(headMeta);
      head.appendChild(headTop);

      row.appendChild(head);

      const models = Array.isArray(info.models) ? info.models : [];
      if (!models.length) {
        const emptyHint = el(
          'div',
          'braid-model-hint is-inline',
          info.warning || info.error || tr.modelsEmpty
        );
        emptyHint.dataset.state = info.error ? 'error' : 'empty';
        row.appendChild(emptyHint);
        modelBody.appendChild(row);
        continue;
      }
      const targetMappings = mappings[targetId] || null;
      const lines = el('div', 'braid-model-lines');
      lines.append(
        buildModelLine(tr, targetId, 'send', models, targetDefaults, targetMappings),
        buildModelLine(tr, targetId, 'ask', models, targetDefaults, targetMappings)
      );
      row.appendChild(lines);
      modelBody.appendChild(row);
    }
    if (!rendered) {
      const emptyEl = el('div', 'braid-model-hint', tr.modelsEmpty);
      emptyEl.dataset.state = 'empty';
      modelBody.appendChild(emptyEl);
    }
    finalizeRenderedPopover(animateOpen);
    sweepOwnedPopovers(openPopoverEl);
  }

  function ensureLoaded(refresh) {
    if (refresh) {
      void loadModels(true);
      return;
    }
    if (
      !state.modelsLoading &&
      !state.modelsRefreshing &&
      (!state.models || !hasFetchedThisMount)
    ) {
      void loadModels(false);
    }
  }

  function setSlots(nextSlots) {
    activeSlots = nextSlots || null;
  }

  function setSavedSlots(nextSlots) {
    activeSavedSlots = nextSlots || null;
  }

  function closeMenu() {
    clearMenuTimers();
    effortDragging = false;
    state.openMenuKey = null;
    openMenuSource = null;
    renderedMenuKey = null;
    removePopover(true);
    sweepOwnedPopovers(null);
    syncModelMenuListeners();
  }

  function destroy() {
    clearMenuTimers();
    effortDragging = false;
    state.openMenuKey = null;
    openMenuSource = null;
    renderedMenuKey = null;
    removePopover(false);
    sweepOwnedPopovers(null);
    syncModelMenuListeners();
  }

  return {
    render: renderModels,
    ensureLoaded,
    setSlots,
    setSavedSlots,
    closeMenu,
    hasOpenMenu: () => Boolean(state.openMenuKey),
    destroy,
  };
}
