function createModelPickerLine(ctx) {
  const { state, host, root, draft } = ctx;

  function buildModelLine(tr, targetId, kind, models, targetDefaults, targetMappings) {
    const isAsk = kind === 'ask';
    const kindLabel = isAsk ? tr.askLabel : tr.sendLabel;
    const menuKey = `${targetId}:${kind}`;
    const listboxId = `braid-model-listbox-${targetId}-${kind}`;
    const line = el('div', 'braid-model-line');
    line.appendChild(el('span', 'braid-model-kind', kindLabel));

    const catalog = new Map(models.map((model) => [model.id, model]));
    const ordered = ctx.order
      ? ctx.order.models(targetId, models)
      : mergeDisplayOrder(state.uiPrefs?.modelOrder?.[targetId], catalog.keys())
          .filter((id) => id !== 'inherit')
          .map((id) => catalog.get(id));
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
      ...ordered.map((model) => {
        const shortLabel = formatPickerModelLabel(model);
        const secondaryLabel =
          model.label && model.label !== model.id && model.label !== shortLabel
            ? `${model.id} · ${model.label}`
            : model.id;
        const fullTitle =
          model.label && model.label !== model.id ? `${model.id} · ${model.label}` : model.id;
        return {
          value: model.id,
          movable: Boolean(ctx.order),
          isInherit: false,
          shortLabel,
          primaryLabel: shortLabel,
          secondaryLabel,
          fullTitle,
          efforts: model.efforts || [],
        };
      }),
    ];

    const info = state.models?.effective?.[targetId];
    const resolved = info?.[kind];
    const currentModel =
      draft?.model ||
      (resolved ? resolved.model : isAsk ? targetDefaults.askModel : targetDefaults.model) ||
      'inherit';
    const rawSavedEffort = isAsk ? targetDefaults.askEffort : targetDefaults.effort;
    const suffixedModel = splitChoiceEffortSuffix(
      choices,
      currentModel,
      info?.effortEncodedInModel ? info?.efforts : []
    );
    const currentEffort =
      draft?.effort ||
      (resolved ? resolved.effort : rawSavedEffort) ||
      suffixedModel?.effort ||
      'inherit';
    const resolvedBase = draft?.model ? null : resolved?.baseModel || null;
    let chosen = matchModelChoice(targetId, choices, currentModel, targetMappings, resolvedBase);
    const resolvedEfforts =
      !draft?.model && Array.isArray(resolved?.efforts) && resolved.efforts.length
        ? resolved.efforts
        : info?.efforts || [];
    if (!chosen && currentModel && currentModel !== 'inherit') {
      const syntheticLabel = formatPickerModelLabel({ id: currentModel, label: currentModel });
      chosen = {
        value: currentModel,
        isInherit: false,
        shortLabel: syntheticLabel,
        primaryLabel: syntheticLabel,
        secondaryLabel: currentModel,
        fullTitle: currentModel,
        efforts: resolvedEfforts,
      };
      choices.splice(1, 0, chosen);
    }
    if (!chosen) chosen = choices[0];
    const effectiveModel = chosen.value;
    const efforts = chosen.isInherit
      ? info?.efforts || []
      : chosen.efforts.length
        ? chosen.efforts
        : resolvedEfforts;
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
      if (state.destroyed || ctx.order?.active) return;
      if (state.openMenuKey === menuKey) {
        ctx.cancelHoverClose();
        return;
      }
      if (!state.openMenuKey || Date.now() < ctx.hoverSuppressUntil) return;
      ctx.cancelHoverClose();
      ctx.openModelMenu(menuKey, 'hover', null);
    });

    trigger.addEventListener('mouseleave', () => {
      if (state.openMenuKey === menuKey) ctx.scheduleHoverClose();
    });

    trigger.addEventListener('click', () => {
      ctx.cancelHoverClose();
      if (state.openMenuKey === menuKey) {
        ctx.closeModelMenu(true);
      } else {
        ctx.openModelMenu(menuKey, 'click', {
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
        ctx.openModelMenu(menuKey, 'keyboard', { kind: 'option', key: menuKey, index: nextIdx });
      } else if (ev.key === 'Escape' && isOpen) {
        if (typeof ev.preventDefault === 'function') ev.preventDefault();
        ctx.closeModelMenu(true);
      }
    });

    modelWrap.appendChild(trigger);
    if (
      ctx.pendingModelFocus &&
      ctx.pendingModelFocus.kind === 'trigger' &&
      ctx.pendingModelFocus.key === menuKey
    ) {
      ctx.deferredFocusEl = trigger;
    }

    if (isOpen) {
      const popover = el('div', 'braid-model-popover');
      popover.dataset.braidHost = host;
      popover.appendChild(el('div', 'braid-model-menu-title', tr.modelsMenuTitle));

      const { listbox, selectedEffortEl } = buildModelListbox(
        ctx,
        targetId,
        choices,
        effectiveModel,
        { hasEfforts, effectiveEffort, isEffortInherit, tr },
        menuKey,
        listboxId,
        `${targetId} ${kindLabel}`,
        (nextValue) => {
          ctx.clearMenuTimers();
          ctx.effortDragging = false;
          ctx.hoverSuppressUntil = Date.now() + HOVER_SUPPRESS_MS;
          state.openMenuKey = null;
          ctx.openMenuSource = null;
          ctx.renderedMenuKey = null;
          ctx.removePopover(true);
          // Defensive: never let this option's own popover outlive the selection.
          ctx.detachPopoverNode(popover);
          ctx.syncModelMenuListeners();
          ctx.pendingModelFocus = { kind: 'trigger', key: menuKey };
          const shouldSaveModel =
            nextValue !== effectiveModel || (nextValue === 'inherit' && currentModel !== 'inherit');
          if (shouldSaveModel) {
            const nextChoice = choices.find((c) => c.value === nextValue);
            const nextEfforts = (nextChoice && nextChoice.efforts) || [];
            const shouldResetEffort =
              currentEffort !== 'inherit' &&
              (nextValue === 'inherit' || !nextEfforts.includes(currentEffort));
            void ctx.saveModelDefault(targetId, isAsk ? 'askModel' : 'model', nextValue);
            if (shouldResetEffort) {
              void ctx.saveModelDefault(targetId, isAsk ? 'askEffort' : 'effort', 'inherit');
            }
            ctx.notifyMenuClosed();
          } else {
            ctx.bumpModelsRev();
            if (!ctx.notifyMenuClosed()) ctx.renderModels();
          }
        }
      );
      popover.appendChild(listbox);
      ctx.order?.feedback(popover, targetId);
      const custom = el('input', 'braid-model-select');
      custom.placeholder = tr.customModel;
      custom.setAttribute('aria-label', tr.customModel);
      const apply = el('button', 'braid-mini-btn', '✓');
      apply.type = 'button';
      apply.setAttribute('aria-label', tr.customModel);
      const accept = () => {
        const value = custom.value.trim();
        if (!value) return;
        ctx.closeModelMenu(true);
        const split = splitChoiceEffortSuffix(
          choices,
          value,
          info?.effortEncodedInModel ? info?.efforts : []
        );
        if (split?.effort) {
          void ctx.saveModelDefault(targetId, isAsk ? 'askModel' : 'model', split.base);
          void ctx.saveModelDefault(targetId, isAsk ? 'askEffort' : 'effort', split.effort);
          return;
        }
        void ctx.saveModelDefault(targetId, isAsk ? 'askModel' : 'model', value);
      };
      apply.addEventListener('click', accept);
      custom.addEventListener('keydown', (ev) => {
        if (ev.key !== 'Enter' || ev.isComposing) return;
        ev.preventDefault();
        accept();
      });
      const customRow = el('div', 'braid-model-line');
      customRow.append(custom, apply);
      popover.appendChild(customRow);

      if (hasEfforts) {
        popover.appendChild(
          buildEffortControl(
            ctx,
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
        ctx.cancelHoverClose();
      });
      popover.addEventListener('mouseleave', () => {
        ctx.scheduleHoverClose();
      });

      if (ctx.canPortalPopover(trigger)) {
        popover.dataset.portal = 'true';
        (root.closest?.('dialog') || document.body).appendChild(popover);
      } else {
        popover.dataset.portal = 'false';
        modelWrap.appendChild(popover);
      }
      ctx.ownedPopovers.add(popover);
      ctx.openTriggerEl = trigger;
      ctx.openPopoverEl = popover;
    }

    line.dataset.open = String(isOpen);
    line.dataset.hasEfforts = String(hasEfforts);
    line.appendChild(modelWrap);
    if (resolved) {
      const sources = new Set([draft?.model ? 'draft' : resolved.modelSource]);
      if (hasEfforts) sources.add(draft?.effort ? 'draft' : resolved.effortSource);
      const fullLabel = [...sources].map(tr.modelScope).join(' / ');
      trigger.title = `${trigger.title} · ${fullLabel}`;
      const overrides = [...sources].filter((s) => s && s !== 'global' && s !== 'builtin');
      if (overrides.length > 0) {
        const label = overrides.map(tr.modelScope).join(' / ');
        const source = el('small', 'braid-ins-muted braid-model-scope-badge', label);
        source.title = trigger.title;
        line.appendChild(source);
      }
    }

    return line;
  }

  return { buildModelLine };
}
