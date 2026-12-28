function buildModelListbox(
  ctx,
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
  const handle = ctx.order?.bind(listbox, targetId);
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
        ctx.closeModelMenu(true);
      } else if (ev.key === 'Tab' && !handle) {
        ctx.closeModelMenu(false);
      }
    });

    optionEls.push(opt);
    if (handle && choice.movable) {
      const row = el('div', 'braid-model-order-row');
      row.setAttribute('role', 'presentation');
      const grip = handle(row, choice.value, choice.fullTitle);
      grip.addEventListener('pointerdown', ctx.cancelHoverClose);
      row.append(grip, opt);
      listbox.appendChild(row);
    } else listbox.appendChild(opt);
  });

  if (
    ctx.pendingModelFocus &&
    ctx.pendingModelFocus.kind === 'option' &&
    ctx.pendingModelFocus.key === menuKey
  ) {
    const targetIdx =
      ctx.pendingModelFocus.index >= 0 && ctx.pendingModelFocus.index < optionEls.length
        ? ctx.pendingModelFocus.index
        : Math.max(
            0,
            choices.findIndex((c) => c.value === effectiveModel)
          );
    ctx.deferredFocusEl = optionEls[targetIdx] || null;
  }

  return { listbox, selectedEffortEl };
}

function buildEffortControl(
  ctx,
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
  const mountSeq = ctx.teardownSeq;
  const isLive = () =>
    !ctx.tearingDown && ctx.teardownSeq === mountSeq && ctx.ownedPopovers.size > 0;
  // `change` and `pointerup` both follow a release; only the first one may save.
  let lastSavedLevel = null;
  const commitEffort = (level) => {
    if (level === lastSavedLevel) return;
    lastSavedLevel = level;
    ctx.pendingModelFocus = { kind: 'effort-slider', key: effortKey };
    void ctx
      .saveModelDefault(targetId, isAsk ? 'askEffort' : 'effort', level)
      .then(ctx.flushDeferredDragRender, ctx.flushDeferredDragRender);
    ctx.flushDeferredDragRender();
  };

  const onEscape = (ev) => {
    if (ev && ev.key === 'Escape') {
      if (typeof ev.preventDefault === 'function') ev.preventDefault();
      if (typeof ev.stopPropagation === 'function') ev.stopPropagation();
      ctx.closeModelMenu(true);
    }
  };

  let pendingInheritPick = false;

  chip.addEventListener('click', () => {
    ctx.pendingModelFocus = { kind: 'effort-chip', key: effortKey };
    if (currentEffort !== 'inherit') {
      void ctx.saveModelDefault(targetId, isAsk ? 'askEffort' : 'effort', 'inherit');
    } else if (slider.dataset.inherit !== 'true') {
      ctx.bumpModelsRev();
      ctx.renderModels();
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
      ctx.flushDeferredDragRender();
      return;
    }
    commitEffort(level);
  });
  slider.addEventListener('keydown', onEscape);

  // A native range fires nothing when the value does not move, so an inherit slider parked at 0
  // would swallow the click that picks the first level.
  slider.addEventListener('pointerdown', (ev) => {
    dragging = true;
    ctx.effortDragging = true;
    ctx.cancelHoverClose();
    track.dataset.dragging = 'true';
    pendingInheritPick = slider.dataset.inherit === 'true';
    previewDrag(ev);
  });
  slider.addEventListener('pointermove', previewDrag);
  slider.addEventListener('pointercancel', () => {
    dragging = false;
    ctx.effortDragging = false;
    track.dataset.dragging = 'false';
    ctx.flushDeferredDragRender();
  });
  slider.addEventListener('pointerup', (ev) => {
    dragging = false;
    ctx.effortDragging = false;
    track.dataset.dragging = 'false';
    if (!isLive()) return;
    const { idx, level } = readSliderLevel();
    syncEffortVisual(idx, false);
    if (
      ctx.openMenuSource === 'hover' &&
      ctx.openPopoverEl &&
      typeof ctx.openPopoverEl.getBoundingClientRect === 'function' &&
      ev &&
      Number.isFinite(ev.clientX) &&
      Number.isFinite(ev.clientY)
    ) {
      const popRect = ctx.openPopoverEl.getBoundingClientRect();
      if (
        ev.clientX < popRect.left ||
        ev.clientX > popRect.right ||
        ev.clientY < popRect.top ||
        ev.clientY > popRect.bottom
      ) {
        ctx.scheduleHoverClose();
      }
    }
    if (!pendingInheritPick) return;
    pendingInheritPick = false;
    if (level === effectiveEffort) {
      ctx.flushDeferredDragRender();
      return;
    }
    commitEffort(level);
  });

  effortBox.append(head, track);

  if (ctx.pendingModelFocus && ctx.pendingModelFocus.key === effortKey) {
    if (ctx.pendingModelFocus.kind === 'effort-chip') ctx.deferredFocusEl = chip;
    else if (ctx.pendingModelFocus.kind === 'effort-slider') ctx.deferredFocusEl = slider;
  }

  return effortBox;
}
