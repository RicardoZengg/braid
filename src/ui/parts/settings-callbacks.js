/* Runtime settings: lightweight callback terminals and the DSH report-reinject toggle. */
function renderSettingsCallbacksSection(ctx, tr) {
  const { st } = ctx;
  const cfg = st.config || {};
  const callbacks = cfg.callbacks && typeof cfg.callbacks === 'object' ? cfg.callbacks : {};

  const frag = el('div', 'braid-set-section');
  const hdr = el('div', 'braid-set-group-hdr');
  hdr.appendChild(el('div', 'braid-set-group-title', tr.setCallbacksGroup));
  hdr.appendChild(el('div', 'braid-set-group-desc', tr.setCallbacksDesc));
  frag.appendChild(hdr);

  const card = el('div', 'braid-set-card braid-set-form');
  const committed = {
    webhook: String(callbacks.webhookUrl || ''),
    command: String(callbacks.command || ''),
  };

  const makeRow = (label, hintText, control) => {
    const row = el('div', 'braid-set-form-row');
    const lCol = el('div', 'braid-set-form-label-col');
    lCol.appendChild(el('label', 'braid-set-form-label', label));
    if (hintText) lCol.appendChild(el('div', 'braid-set-form-hint', hintText));
    row.appendChild(lCol);
    row.appendChild(control);
    card.appendChild(row);
  };

  // An emptied field must patch `null`, never `""`: the config validator rejects empty strings.
  const bindText = (input, committedKey, patchKey) => {
    const commit = () => {
      const next = String(input.value || '').trim();
      if (next === committed[committedKey]) return;
      const prev = committed[committedKey];
      committed[committedKey] = next;
      void ctx.applyPatch({ callbacks: { [patchKey]: next || null } }).then((ok) => {
        if (ok) return;
        committed[committedKey] = prev;
        input.value = prev;
      });
    };
    input.addEventListener('change', commit);
    input.addEventListener('blur', commit);
    input.addEventListener('keydown', (ev) => {
      if (!ev || ev.key !== 'Enter') return;
      commit();
      if (typeof input.blur === 'function') input.blur();
    });
  };

  const webhookInp = el('input', 'braid-set-input braid-mono');
  webhookInp.type = 'text';
  webhookInp.value = committed.webhook;
  webhookInp.placeholder = 'https://...';
  webhookInp.setAttribute('data-setting-input', 'callback-webhook');
  bindText(webhookInp, 'webhook', 'webhookUrl');
  makeRow(tr.setCallbackWebhookLabel, tr.setCallbackWebhookHint, webhookInp);

  const commandInp = el('input', 'braid-set-input braid-mono');
  commandInp.type = 'text';
  commandInp.value = committed.command;
  commandInp.placeholder = 'bash -lc "echo done"';
  commandInp.setAttribute('data-setting-input', 'callback-command');
  bindText(commandInp, 'command', 'command');
  makeRow(tr.setCallbackCommandLabel, tr.setCallbackCommandHint, commandInp);

  card.appendChild(el('div', 'braid-set-divider'));
  const reinjectRow = el('div', 'braid-set-form-row');
  const rInfo = el('div', 'braid-set-agent-info');
  rInfo.appendChild(el('span', 'braid-set-form-label', tr.setDshReportReinjectLabel));
  rInfo.appendChild(el('div', 'braid-set-agent-sub', tr.setDshReportReinjectHint));
  reinjectRow.appendChild(rInfo);
  const reinjectToggle = buildSettingsToggle(
    cfg.dshReportReinject === true,
    tr.setDshReportReinjectLabel,
    (next) => {
      void ctx.applyPatch({ dshReportReinject: Boolean(next) });
    }
  );
  reinjectToggle.setAttribute('data-setting-toggle', 'dsh-report-reinject');
  reinjectRow.appendChild(reinjectToggle);
  card.appendChild(reinjectRow);

  frag.appendChild(card);
  return frag;
}
