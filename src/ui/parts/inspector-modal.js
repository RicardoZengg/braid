function openInspector(opts) {
  if (typeof document === 'undefined' || !document.body) return null;
  const host = opts && opts.adapter && opts.adapter.host === 'dsh' ? 'dsh' : 'agy';
  const overlay = el('div', 'braid-modal-overlay');
  overlay.setAttribute('data-braid-host', host);
  overlay.setAttribute('data-braid-palette', readSavedPalette());
  const dialog = el('div', 'braid-modal-dialog');
  overlay.appendChild(dialog);

  let ctrl = null;
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    if (typeof document.removeEventListener === 'function') {
      document.removeEventListener('keydown', onKey);
    }
    if (ctrl) ctrl.destroy();
    if (overlay.parentNode) overlay.parentNode.removeChild(overlay);
  };
  const onKey = (ev) => {
    if (ev && ev.key === 'Escape') close();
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
    getParentTitle: opts.getParentTitle,
    trajectoryId: opts.trajectoryId,
    onDeleted: (id) => {
      if (typeof opts.onDeleted === 'function') opts.onDeleted(id);
      close();
    },
    onChanged: opts.onChanged,
    onClose: close,
  });
  ctrl.setJob(opts.job, opts.initialTab || 'conversation');
  return { close };
}
