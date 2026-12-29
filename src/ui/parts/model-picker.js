// 派发面板只持有本次的修改。关闭后销毁选择器，重新打开时再取有效配置。
function mountDispatchPicker(root, adapter, target, draft, lang, uiPrefs) {
  const state = { lang, uiPrefs, modelsRenderRev: 0, modelProbe: {}, lastSavedSeq: 0 };
  const picker = createModelPicker({
    state,
    draft,
    root,
    host: adapter.host,
    scrollEl: root,
    slotMap: { [target]: root },
    t: () => I18N[lang],
    adapter: { listModels: (options) => adapter.listModels({ ...options, target }) },
  });
  picker.ensureLoaded(false);
  return () => {
    state.destroyed = true;
    picker.destroy();
  };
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
  order,
  draft,
}) {
  // One shared ctx carries this instance's mutable state; the factories below close over it, so
  // they can call each other regardless of part order.
  const ctx = {
    state,
    adapter,
    host,
    root,
    scrollEl,
    mountHost,
    t,
    isTargetEnabled,
    onMenuClosed,
    onRefreshStateChange,
    order,
    draft,
    activeSlots: slotMap || null,
    activeSavedSlots: savedSlotMap || null,
    modelSection: null,
    modelToggle: null,
    modelChevron: null,
    modelTitle: null,
    modelCollapse: null,
    modelBody: null,
    modelNotice: null,
    lastModelsSig: '',
    pendingModelFocus: null,
    deferredFocusEl: null,
    openTriggerEl: null,
    openPopoverEl: null,
    openMenuSource: null,
    renderedMenuKey: null,
    hoverCloseTimer: null,
    hoverSuppressUntil: 0,
    effortDragging: false,
    menuListenersAttached: false,
    isRendering: false,
    needsRerender: false,
    tearingDown: false,
    teardownSeq: 0,
    deferredDragRender: false,
    loadSeq: 0,
    hasFetchedThisMount: false,
    ownedPopovers: new Set(),
    exitingPopovers: new Set(),
    confirmedModelDefaults: new Map(),
    modelSaveSeq: new Map(),
    inFlightSaves: new Set(),
  };

  Object.assign(
    ctx,
    createModelPickerMenu(ctx),
    createModelPickerData(ctx),
    createModelPickerLine(ctx),
    createModelPickerView(ctx)
  );

  return {
    render: ctx.renderModels,
    flushDeferredDragRender: ctx.flushDeferredDragRender,
    ensureLoaded: ctx.ensureLoaded,
    retryProbe: ctx.retryProbe,
    setSlots: ctx.setSlots,
    setSavedSlots: ctx.setSavedSlots,
    closeMenu: ctx.closeMenu,
    hasOpenMenu: () => Boolean(state.openMenuKey),
    destroy() {
      state.destroyed = true;
      ctx.loadSeq += 1;
      ctx.destroy();
    },
  };
}
