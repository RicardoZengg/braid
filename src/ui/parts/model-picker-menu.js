function createModelPickerMenu(ctx) {
  const { state, scrollEl, onMenuClosed } = ctx;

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
    for (const entry of ctx.exitingPopovers) {
      clearTimeout(entry.timer);
      detachPopoverNode(entry.node);
    }
    ctx.exitingPopovers.clear();
  }

  // Detaching a focused <input type="range"> can fire `change` synchronously, which re-enters
  // renderModels() while the outer pass is still tearing down. Suppress those phantom events.
  function detachPopoverNode(node) {
    if (!node) return;
    ctx.ownedPopovers.delete(node);
    ctx.teardownSeq += 1;
    ctx.tearingDown = true;
    try {
      removeNodeSafe(node);
    } finally {
      ctx.tearingDown = false;
    }
  }

  // Every popover this instance created is tracked, so a stale one can never survive a re-render.
  function sweepOwnedPopovers(keep) {
    for (const node of [...ctx.ownedPopovers]) {
      if (keep && node === keep) continue;
      detachPopoverNode(node);
    }
    flushExitingPopovers();
  }

  function cancelHoverClose() {
    if (ctx.hoverCloseTimer) {
      clearTimeout(ctx.hoverCloseTimer);
      ctx.hoverCloseTimer = null;
    }
  }

  function clearMenuTimers() {
    cancelHoverClose();
  }

  function scheduleHoverClose() {
    cancelHoverClose();
    if (state.destroyed || !state.openMenuKey || ctx.effortDragging || ctx.order?.active) return;
    if (ctx.openMenuSource !== 'hover') return;
    ctx.hoverCloseTimer = setTimeout(() => {
      ctx.hoverCloseTimer = null;
      if (state.destroyed || !state.openMenuKey || ctx.effortDragging || ctx.order?.active) return;
      if (ctx.openMenuSource === 'hover') closeModelMenu(false);
    }, HOVER_CLOSE_MS);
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
    const node = ctx.openPopoverEl;
    ctx.openPopoverEl = null;
    ctx.openTriggerEl = null;
    // Sweep first: any popover this instance ever mounted must go, animated or not.
    for (const stale of [...ctx.ownedPopovers]) {
      if (stale !== node) detachPopoverNode(stale);
    }
    if (!node) return;
    if (animate && node.dataset && node.dataset.portal === 'true' && canAnimateDom()) {
      // Hand off to the exiting set so the next render does not cut the animation short.
      ctx.ownedPopovers.delete(node);
      node.dataset.state = 'closing';
      const entry = { node, timer: null };
      entry.timer = setTimeout(() => {
        ctx.exitingPopovers.delete(entry);
        detachPopoverNode(node);
      }, POPOVER_EXIT_MS);
      ctx.exitingPopovers.add(entry);
    } else {
      detachPopoverNode(node);
    }
  }

  function openModelMenu(menuKey, source, focusSpec) {
    clearMenuTimers();
    flushExitingPopovers();
    ctx.effortDragging = false;
    state.openMenuKey = menuKey;
    ctx.openMenuSource = source;
    if (focusSpec) ctx.pendingModelFocus = focusSpec;
    syncModelMenuListeners();
    ctx.bumpModelsRev();
    ctx.renderModels();
  }

  function closeModelMenu(restoreFocus) {
    clearMenuTimers();
    ctx.effortDragging = false;
    ctx.hoverSuppressUntil = Date.now() + HOVER_SUPPRESS_MS;
    const prevKey = state.openMenuKey;
    ctx.renderedMenuKey = null;
    if (!prevKey) {
      removePopover(false);
      syncModelMenuListeners();
      return;
    }
    state.openMenuKey = null;
    ctx.openMenuSource = null;
    removePopover(true);
    syncModelMenuListeners();
    if (restoreFocus) ctx.pendingModelFocus = { kind: 'trigger', key: prevKey };
    ctx.bumpModelsRev();
    if (!notifyMenuClosed()) ctx.renderModels();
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
    if (state.destroyed || !state.openMenuKey || ctx.order?.active) return;
    const target = ev && ev.target;
    const insideTrigger =
      ctx.openTriggerEl &&
      target &&
      typeof ctx.openTriggerEl.contains === 'function' &&
      ctx.openTriggerEl.contains(target);
    const insidePopover =
      ctx.openPopoverEl &&
      target &&
      typeof ctx.openPopoverEl.contains === 'function' &&
      ctx.openPopoverEl.contains(target);
    if (insideTrigger || insidePopover) return;
    closeModelMenu(false);
  }

  function onModelMenuPointerMove(ev) {
    if (state.destroyed || !state.openMenuKey || ctx.effortDragging || ctx.order?.active) return;
    if (ctx.openMenuSource !== 'hover') return;
    const target = ev && ev.target;
    const insideTrigger =
      ctx.openTriggerEl &&
      target &&
      typeof ctx.openTriggerEl.contains === 'function' &&
      ctx.openTriggerEl.contains(target);
    const insidePopover =
      ctx.openPopoverEl &&
      target &&
      typeof ctx.openPopoverEl.contains === 'function' &&
      ctx.openPopoverEl.contains(target);
    if (insideTrigger || insidePopover) {
      cancelHoverClose();
    } else if (!ctx.hoverCloseTimer) {
      scheduleHoverClose();
    }
  }

  function onModelMenuWindowBlur() {
    if (state.destroyed || !state.openMenuKey || ctx.effortDragging || ctx.order?.active) return;
    closeModelMenu(false);
  }

  function onModelMenuReposition(ev) {
    if (ctx.order?.active) return;
    if (state.destroyed || !state.openMenuKey || !ctx.openPopoverEl || !ctx.openTriggerEl) return;
    // Scrolling inside the portaled popover itself must never close or move it.
    const evTarget = ev && ev.target;
    if (
      evTarget &&
      evTarget.nodeType &&
      typeof ctx.openPopoverEl.contains === 'function' &&
      ctx.openPopoverEl.contains(evTarget)
    ) {
      return;
    }
    if (
      typeof scrollEl.getBoundingClientRect === 'function' &&
      typeof ctx.openTriggerEl.getBoundingClientRect === 'function'
    ) {
      const scRect = scrollEl.getBoundingClientRect();
      const trRect = ctx.openTriggerEl.getBoundingClientRect();
      if (
        Number.isFinite(scRect.height) &&
        scRect.height > 0 &&
        (trRect.bottom < scRect.top || trRect.top > scRect.bottom)
      ) {
        closeModelMenu(false);
        return;
      }
    }
    if (ctx.openPopoverEl.dataset.portal === 'true') {
      positionPopover(ctx.openPopoverEl, ctx.openTriggerEl);
    }
  }

  function syncModelMenuListeners() {
    if (typeof document === 'undefined') return;
    const shouldAttach = Boolean(state.openMenuKey && !state.destroyed);
    if (shouldAttach && !ctx.menuListenersAttached) {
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
        ctx.menuListenersAttached = true;
      }
    } else if (!shouldAttach && ctx.menuListenersAttached) {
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
      ctx.menuListenersAttached = false;
    }
  }

  function notifyMenuClosed() {
    if (typeof onMenuClosed === 'function') return Boolean(onMenuClosed());
    return false;
  }

  function closeMenu() {
    clearMenuTimers();
    ctx.effortDragging = false;
    state.openMenuKey = null;
    ctx.openMenuSource = null;
    ctx.renderedMenuKey = null;
    removePopover(true);
    sweepOwnedPopovers(null);
    syncModelMenuListeners();
  }

  function destroy() {
    clearMenuTimers();
    ctx.effortDragging = false;
    state.openMenuKey = null;
    ctx.openMenuSource = null;
    ctx.renderedMenuKey = null;
    removePopover(false);
    sweepOwnedPopovers(null);
    syncModelMenuListeners();
  }

  return {
    canAnimateDom,
    canPortalPopover,
    cancelHoverClose,
    clearMenuTimers,
    closeMenu,
    closeModelMenu,
    destroy,
    detachPopoverNode,
    notifyMenuClosed,
    openModelMenu,
    positionPopover,
    removePopover,
    scheduleHoverClose,
    sweepOwnedPopovers,
    syncModelMenuListeners,
  };
}
