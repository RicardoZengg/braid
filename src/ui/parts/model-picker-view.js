function createModelPickerView(ctx) {
  const { state, adapter, t, mountHost } = ctx;

  function ensureModelSection() {
    if (ctx.modelSection) return;
    ctx.modelSection = el('div', 'braid-model-section');
    const header = el('div', 'braid-model-header');
    ctx.modelToggle = el('button', 'braid-model-toggle');
    ctx.modelToggle.type = 'button';
    ctx.modelChevron = createDisclosureEl(false, 'sm');
    ctx.modelTitle = el('span', 'braid-model-title');
    ctx.modelToggle.append(ctx.modelChevron, ctx.modelTitle);
    header.appendChild(ctx.modelToggle);
    ctx.modelCollapse = el('div', 'braid-collapse');
    ctx.modelCollapse.dataset.open = 'false';
    ctx.modelCollapse.setAttribute('aria-hidden', 'true');
    const modelCollapseInner = el('div', 'braid-collapse-inner');
    ctx.modelBody = el('div', 'braid-model-body');
    modelCollapseInner.appendChild(ctx.modelBody);
    ctx.modelCollapse.appendChild(modelCollapseInner);
    ctx.modelNotice = el('div', 'braid-model-notice');
    ctx.modelNotice.hidden = true;
    ctx.modelSection.append(header, ctx.modelCollapse, ctx.modelNotice);
    mountHost.appendChild(ctx.modelSection);
    ctx.modelToggle.addEventListener('click', () => {
      state.modelsExpanded = !state.modelsExpanded;
      if (!state.modelsExpanded && state.openMenuKey) {
        ctx.clearMenuTimers();
        ctx.effortDragging = false;
        state.openMenuKey = null;
        ctx.openMenuSource = null;
        ctx.renderedMenuKey = null;
        ctx.removePopover(true);
        ctx.syncModelMenuListeners();
      }
      if (state.modelsExpanded && !state.models && !state.modelsLoading) {
        void ctx.loadModels(false);
      }
      bumpModelsRev();
      renderModels();
    });
  }

  function finalizeRenderedPopover(animateOpen) {
    if (state.openMenuKey && !ctx.openPopoverEl) {
      state.openMenuKey = null;
      ctx.openMenuSource = null;
      ctx.renderedMenuKey = null;
      ctx.syncModelMenuListeners();
    } else if (ctx.openPopoverEl) {
      if (ctx.openTriggerEl && ctx.openPopoverEl.dataset.portal === 'true') {
        ctx.positionPopover(ctx.openPopoverEl, ctx.openTriggerEl);
      }
      const activePop = ctx.openPopoverEl;
      if (animateOpen) {
        activePop.dataset.state = 'entering';
        void activePop.offsetWidth;
        window.requestAnimationFrame(() => {
          if (!state.destroyed && ctx.openPopoverEl === activePop) {
            activePop.dataset.state = 'open';
          }
        });
      } else {
        activePop.dataset.state = 'open';
      }
      ctx.renderedMenuKey = state.openMenuKey;
    } else {
      ctx.renderedMenuKey = null;
    }
    if (ctx.deferredFocusEl) {
      focusSafe(ctx.deferredFocusEl);
      ctx.deferredFocusEl = null;
    }
    ctx.pendingModelFocus = null;
  }

  function probeHint(tr, targetId, probe) {
    const hint = el('div', 'braid-model-hint is-inline');
    hint.dataset.state = probe.status === 'probing' ? 'loading' : 'error';
    hint.dataset.probeState = probe.status;
    hint.appendChild(
      el(
        'span',
        'braid-model-probe-text',
        probe.status === 'probing'
          ? tr.setProbeProbing
          : `${tr.setProbeError}: ${probe.reason || tr.modelsError}`
      )
    );
    if (probe.status !== 'probing') {
      const retry = el('button', 'braid-mini-btn braid-model-probe-retry', tr.setProbeRetry);
      retry.type = 'button';
      retry.setAttribute('data-action', 'settings-retry-probe');
      retry.setAttribute('data-target', targetId);
      retry.addEventListener('click', () => ctx.retryProbe(targetId));
      hint.appendChild(retry);
    }
    return hint;
  }

  function renderInlineSlots(tr, animateOpen) {
    const discovered = (state.models && state.models.targets) || {};
    const defaults = (state.models && state.models.defaults) || {};
    const mappings = (state.models && state.models.mappings) || {};
    for (const targetId of MODEL_ORDER) {
      const slot = ctx.activeSlots[targetId];
      if (!slot) continue;
      slot.textContent = '';
      if (ctx.isTargetEnabled && !ctx.isTargetEnabled(targetId)) {
        slot.hidden = true;
        continue;
      }
      slot.hidden = false;
      const probe = state.modelProbe && state.modelProbe[targetId];
      slot.dataset.probeState = probe ? probe.status : 'cached';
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
      if (!info && !defaults[targetId]) {
        slot.appendChild(el('div', 'braid-model-hint is-inline', tr.modelsEmpty));
        continue;
      }
      const models = Array.isArray(info && info.models) ? info.models : [];
      const targetDefaults = defaults[targetId] || {};
      const targetMappings = mappings[targetId] || null;
      const lines = el('div', 'braid-model-lines is-inline-grid');
      lines.appendChild(
        ctx.buildModelLine(tr, targetId, 'send', models, targetDefaults, targetMappings)
      );
      if (!ctx.draft)
        lines.appendChild(
          ctx.buildModelLine(tr, targetId, 'ask', models, targetDefaults, targetMappings)
        );
      slot.appendChild(lines);
      if (!state.openMenuKey?.startsWith(targetId + ':')) ctx.order?.feedback(slot, targetId);
      if (probe && probe.status !== 'cached') slot.appendChild(probeHint(tr, targetId, probe));
      if (
        state.modelsNoticeTone === 'error' &&
        (!state.lastSavedTarget || state.lastSavedTarget === targetId)
      ) {
        slot.appendChild(el('div', 'braid-model-hint is-inline', state.modelsNotice));
      }
    }
    finalizeRenderedPopover(animateOpen);
  }

  function renderSavedBadges(tr) {
    if (!ctx.activeSavedSlots) return;
    for (const targetId of MODEL_ORDER) {
      const slot = ctx.activeSavedSlots[targetId];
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

  function bumpModelsRev() {
    state.modelsRenderRev += 1;
  }

  function flushDeferredDragRender() {
    if (!ctx.deferredDragRender) return;
    ctx.deferredDragRender = false;
    if (state.destroyed) return;
    renderModels(true);
  }

  function renderModels(force) {
    if (state.destroyed) return;
    // Nested sync events during DOM teardown must never mount a second popover: coalesce instead.
    if (ctx.isRendering) {
      ctx.needsRerender = true;
      return;
    }
    ctx.isRendering = true;
    try {
      do {
        ctx.needsRerender = false;
        // Rebuilding mid-drag would detach the focused range input; defer until release.
        if (ctx.order?.active || (ctx.effortDragging && ctx.openPopoverEl)) {
          ctx.deferredDragRender = true;
          break;
        }
        ctx.deferredDragRender = false;
        ctx.order?.rememberFocus();
        renderModelsNow(force);
        ctx.order?.restoreFocus(true);
        force = false;
      } while (ctx.needsRerender && !state.destroyed);
    } finally {
      ctx.isRendering = false;
    }
  }

  function renderModelsNow(force) {
    const tr = t();
    const available = Boolean(adapter && typeof adapter.listModels === 'function');
    if (ctx.activeSlots) {
      if (!available) return;
      const animateOpen = Boolean(
        state.openMenuKey && state.openMenuKey !== ctx.renderedMenuKey && ctx.canAnimateDom()
      );
      ctx.removePopover(false);
      ctx.deferredFocusEl = null;
      renderInlineSlots(tr, animateOpen);
      renderSavedBadges(tr);
      ctx.sweepOwnedPopovers(ctx.openPopoverEl);
      return;
    }
    ensureModelSection();
    ctx.modelSection.hidden = !available;
    if (!available) return;

    const visibleOrder = visibleAgentIds(state.uiPrefs, MODEL_ORDER);
    const enabledSig =
      JSON.stringify([visibleOrder, state.uiPrefs?.modelOrder]) +
      visibleOrder
        .map((id) => (ctx.isTargetEnabled ? (ctx.isTargetEnabled(id) ? '1' : '0') : '1'))
        .join('');
    const sig = `${state.lang}|${state.modelsExpanded}|${state.modelsLoading}|${Boolean(state.modelsRefreshing)}|${state.modelsError}|${state.modelsNotice}|${state.modelsNoticeTone}|${state.openMenuKey || ''}|${state.modelsRenderRev}|${showSecondaryAgentsEnabled(state.uiPrefs)}|${enabledSig}`;
    if (!force && sig === ctx.lastModelsSig) return;
    ctx.lastModelsSig = sig;

    ctx.modelTitle.textContent = tr.modelsTitle;
    ctx.modelChevron.dataset.open = String(state.modelsExpanded);
    ctx.modelToggle.setAttribute('aria-expanded', String(state.modelsExpanded));
    ctx.modelToggle.title = tr.modelsHint;
    ctx.modelCollapse.dataset.open = String(state.modelsExpanded);
    ctx.modelCollapse.setAttribute('aria-hidden', String(!state.modelsExpanded));
    ctx.modelNotice.textContent = state.modelsNotice || '';
    ctx.modelNotice.dataset.tone = state.modelsNoticeTone || 'ok';
    ctx.modelNotice.dataset.seq = String(state.lastSavedSeq);
    ctx.modelNotice.hidden = !state.modelsExpanded || !state.modelsNotice;

    const animateOpen = Boolean(
      state.openMenuKey && state.openMenuKey !== ctx.renderedMenuKey && ctx.canAnimateDom()
    );
    ctx.removePopover(false);
    ctx.deferredFocusEl = null;

    if (!state.modelsExpanded) {
      ctx.renderedMenuKey = null;
      if (state.openMenuKey) {
        state.openMenuKey = null;
        ctx.openMenuSource = null;
        ctx.syncModelMenuListeners();
      }
      ctx.pendingModelFocus = null;
      return;
    }

    ctx.modelBody.textContent = '';
    if (state.modelsLoading) {
      const loadingEl = el('div', 'braid-model-hint', tr.modelsLoading);
      loadingEl.dataset.state = 'loading';
      ctx.modelBody.appendChild(loadingEl);
      ctx.pendingModelFocus = null;
      return;
    }
    if (state.modelsError) {
      const errEl = el('div', 'braid-model-hint', state.modelsError);
      errEl.dataset.state = 'error';
      ctx.modelBody.appendChild(errEl);
      ctx.pendingModelFocus = null;
      return;
    }
    const discovered = (state.models && state.models.targets) || {};
    const defaults = (state.models && state.models.defaults) || {};
    const mappings = (state.models && state.models.mappings) || {};
    let rendered = 0;
    for (const targetId of visibleOrder) {
      if (ctx.isTargetEnabled && !ctx.isTargetEnabled(targetId)) continue;
      const info = discovered[targetId];
      if (!info) continue;
      rendered += 1;
      const probe = state.modelProbe && state.modelProbe[targetId];
      const targetDefaults = defaults[targetId] || {};
      const row = el('div', 'braid-model-row');
      row.dataset.configured = String(hasTargetOverride(targetDefaults));
      row.dataset.probeState = probe ? probe.status : 'cached';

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
        if (probe) {
          row.appendChild(probeHint(tr, targetId, probe));
          ctx.modelBody.appendChild(row);
          continue;
        }
        const emptyHint = el(
          'div',
          'braid-model-hint is-inline',
          info.warning || info.error || tr.modelsEmpty
        );
        emptyHint.dataset.state = info.error ? 'error' : 'empty';
        row.appendChild(emptyHint);
        ctx.modelBody.appendChild(row);
        continue;
      }
      const targetMappings = mappings[targetId] || null;
      const lines = el('div', 'braid-model-lines');
      lines.append(
        ctx.buildModelLine(tr, targetId, 'send', models, targetDefaults, targetMappings),
        ctx.buildModelLine(tr, targetId, 'ask', models, targetDefaults, targetMappings)
      );
      row.appendChild(lines);
      if (probe && probe.status === 'error') row.appendChild(probeHint(tr, targetId, probe));
      ctx.modelBody.appendChild(row);
    }
    if (!rendered) {
      const emptyEl = el('div', 'braid-model-hint', tr.modelsEmpty);
      emptyEl.dataset.state = 'empty';
      ctx.modelBody.appendChild(emptyEl);
    }
    finalizeRenderedPopover(animateOpen);
    ctx.sweepOwnedPopovers(ctx.openPopoverEl);
  }

  return { bumpModelsRev, flushDeferredDragRender, renderModels };
}
