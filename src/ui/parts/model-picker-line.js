function createModelPickerLine(ctx) {
  const { state, host, root } = ctx;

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
        document.body.appendChild(popover);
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

    return line;
  }

  return { buildModelLine };
}
