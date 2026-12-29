function braidTabStops(panel) {
  return Array.from(
    panel.querySelectorAll('button,input,textarea,select,a[href],summary,[tabindex]')
  ).filter(
    (node) =>
      !node.disabled &&
      node.tabIndex >= 0 &&
      !node.closest?.('[inert]') &&
      node.getClientRects().length
  );
}

function trapBraidTab(ev, panel) {
  const controls = braidTabStops(panel);
  const first = controls[0];
  const last = controls.at(-1);
  const active = document.activeElement;
  if (!controls.includes(active) || active === (ev.shiftKey ? first : last)) {
    ev.preventDefault();
    ((ev.shiftKey ? last : first) || panel).focus?.();
  }
}

const braidModalStack = [];

function bindModalKeys(dialog, close) {
  braidModalStack.push(dialog);
  const onKey = (ev) => {
    if (
      ev?.isComposing ||
      ev?.keyCode === 229 ||
      ev?.defaultPrevented ||
      braidModalStack.at(-1) !== dialog
    )
      return;
    if (ev?.key === 'Tab') trapBraidTab(ev, dialog);
    if (ev?.key === 'Escape') {
      ev.preventDefault?.();
      ev.stopImmediatePropagation?.();
      ev.stopPropagation?.();
      close();
    }
  };
  document.addEventListener?.('keydown', onKey);
  return () => {
    document.removeEventListener?.('keydown', onKey);
    const index = braidModalStack.indexOf(dialog);
    if (index >= 0) braidModalStack.splice(index, 1);
  };
}

function openInspector(opts) {
  if (typeof document === 'undefined' || !document.body) return null;
  const host = opts?.adapter?.host || 'agy';
  const trigger = document.activeElement;
  const overlay = el('div', 'braid-modal-overlay');
  overlay.setAttribute('data-braid-host', host);
  overlay.setAttribute('data-braid-palette', readSavedPalette());
  const dialog = el('div', 'braid-modal-dialog');
  dialog.tabIndex = -1;
  dialog.setAttribute('role', 'dialog');
  dialog.setAttribute('aria-modal', 'true');
  dialog.setAttribute(
    'aria-label',
    (I18N[opts.getLang?.() || readSavedLang()] || I18N.en).insMetaTitle
  );
  overlay.appendChild(dialog);

  let ctrl = null;
  let closed = false;
  let currentJob = opts.job || null;
  // Turn chips re-target the open modal in place: a turn the board has not loaded still resolves
  // through its thread summary, and ensureDetail() then hydrates the authoritative job record.
  function selectJobInModal(jobId, turnHint) {
    const nextJob =
      (typeof opts.resolveJob === 'function' && opts.resolveJob(jobId)) ||
      (turnHint && typeof turnHint === 'object'
        ? Object.assign({}, turnHint, {
            _trajectory_id:
              turnHint._trajectory_id ||
              turnHint.trajectory_id ||
              (currentJob && currentJob._trajectory_id) ||
              opts.trajectoryId ||
              null,
          })
        : {
            id: jobId,
            target: (currentJob && currentJob.target) || DEFAULT_TARGET_ID,
            status: 'done',
            _trajectory_id: (currentJob && currentJob._trajectory_id) || opts.trajectoryId || null,
          });
    if (
      (turnHint?.execution_id && nextJob.execution_id !== turnHint.execution_id) ||
      (turnHint?.trajectory_id && nextJob.trajectory_id !== turnHint.trajectory_id)
    ) {
      const tr = I18N[opts.getLang?.() || readSavedLang()] || I18N.en;
      showBraidToast(tr.recoveryStale, 'info');
      return;
    }
    currentJob = nextJob;
    if (ctrl) ctrl.setJob(nextJob);
    if (typeof opts.onSelectJobId === 'function') opts.onSelectJobId(jobId, turnHint);
  }
  const close = () => {
    if (closed) return;
    closed = true;
    unbindKeys();
    unsubscribe();
    if (ctrl) ctrl.destroy();
    if (overlay.parentNode) overlay.parentNode.removeChild(overlay);
    restoreFocusSafely(trigger, () => {
      if (opts.restoreFocus) opts.restoreFocus();
      else braidTabStops(document.body)[0]?.focus?.();
    });
  };
  const unsubscribe = subscribeSharedUi((next, prev) => {
    const change = next.jobsRemoved;
    if (change !== prev.jobsRemoved && isRemovedJob(currentJob, change, opts.trajectoryId)) close();
  });
  const unbindKeys = bindModalKeys(dialog, close);
  overlay.addEventListener('click', (ev) => {
    if (ev && ev.target === overlay) close();
  });
  document.body.appendChild(overlay);
  ctrl = createInspectorController(dialog, {
    adapter: opts.adapter,
    getLang: opts.getLang,
    getEnabledAgents: opts.getEnabledAgents,
    getUiPrefs: opts.getUiPrefs,
    getParentTitle: opts.getParentTitle,
    trajectoryId: opts.trajectoryId,
    onSelectJobId: selectJobInModal,
    deleteSessionJob: opts.deleteSessionJob,
    onDeleted: (id) => {
      if (typeof opts.onDeleted === 'function') opts.onDeleted(id);
      if (currentJob?.id === id) close();
    },
    onChanged: opts.onChanged,
    onClose: close,
  });
  ctrl.setJob(opts.job, opts.initialTab, opts.recoveryReason);
  dialog.focus?.();
  return { close };
}
