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
    currentJob = nextJob;
    if (ctrl) ctrl.setJob(nextJob);
    if (typeof opts.onSelectJobId === 'function') opts.onSelectJobId(jobId, turnHint);
  }
  const close = () => {
    if (closed) return;
    closed = true;
    if (typeof document.removeEventListener === 'function') {
      document.removeEventListener('keydown', onKey);
    }
    if (ctrl) ctrl.destroy();
    if (overlay.parentNode) overlay.parentNode.removeChild(overlay);
    trigger?.focus?.();
  };
  const onKey = (ev) => {
    if (ev && ev.key === 'Escape') {
      if (typeof ev.preventDefault === 'function') ev.preventDefault();
      if (typeof ev.stopPropagation === 'function') ev.stopPropagation();
      close();
    }
  };
  overlay.addEventListener('click', (ev) => {
    if (ev && ev.target === overlay) close();
  });
  if (typeof document.addEventListener === 'function') {
    document.addEventListener('keydown', onKey);
  }
  document.body.appendChild(overlay);
  ctrl = createInspectorController(dialog, {
    adapter: opts.adapter,
    getLang: opts.getLang,
    getEnabledAgents: opts.getEnabledAgents,
    getUiPrefs: opts.getUiPrefs,
    getParentTitle: opts.getParentTitle,
    trajectoryId: opts.trajectoryId,
    onSelectJobId: selectJobInModal,
    onDeleted: (id) => {
      if (typeof opts.onDeleted === 'function') opts.onDeleted(id);
      close();
    },
    onChanged: opts.onChanged,
    onClose: close,
  });
  ctrl.setJob(opts.job, opts.initialTab);
  dialog.focus?.();
  return { close };
}
