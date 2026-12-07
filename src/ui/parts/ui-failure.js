/* Shared worker-failure parsing and callout for the board cards and the inspector. */
// Worker failure replies are "Job failed:\n<detail>\n\n{ ...40-line JSON... }". Split them so the
// sidebar can show a compact callout and keep the raw diagnostic payload collapsed.
function parseJobFailureReply(text) {
  const raw = String(text || '');
  const match =
    /^(Job failed|Job needs attention):\r?\n([\s\S]*?)\r?\n\r?\n(\{[\s\S]*\})\s*$/u.exec(raw);
  if (!match) return null;
  let payload;
  try {
    payload = JSON.parse(match[3]);
  } catch {
    return null;
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
  const headline = match[2].trim();
  const chips = [];
  const pushChip = (label, value) => {
    const v = String(value ?? '').trim();
    if (v) chips.push({ label, value: v });
  };
  pushChip('status', payload.status);
  pushChip('exit_code', payload.exit_code);
  if (Number.isFinite(Number(payload.elapsed_seconds))) {
    pushChip('elapsed', formatClockDuration(Number(payload.elapsed_seconds) * 1000));
  }
  const model = [payload.model, payload.effort].filter(Boolean).join(' · ');
  pushChip('model', model);
  const recovery = payload.recovery;
  const hint =
    recovery && typeof recovery === 'object'
      ? String(recovery.continue || recovery.restart || '')
      : '';
  return {
    headline,
    chips,
    hint,
    payloadText: match[3].trim(),
    isAttention: match[1] === 'Job needs attention' || payload.status === 'attention',
    reason: String(payload.reason || ''),
    recovery: recovery && typeof recovery === 'object' ? recovery : null,
  };
}

function buildFailureCallout(failure, tr, rawOpen, onToggleRaw) {
  const box = el(
    'div',
    failure.isAttention ? 'braid-err-callout is-attention' : 'braid-err-callout'
  );
  box.setAttribute('data-braid-error', 'true');
  if (failure.isAttention) box.setAttribute('data-braid-tone', 'attention');
  box.appendChild(el('div', 'braid-err-headline', failure.headline));
  if (failure.chips.length > 0) {
    const chipRow = el('div', 'braid-err-chips');
    for (const chip of failure.chips) {
      const chipEl = el('span', 'braid-err-chip');
      chipEl.appendChild(el('span', 'braid-err-chip-key', chip.label));
      chipEl.appendChild(el('span', 'braid-err-chip-val braid-mono', chip.value));
      chipRow.appendChild(chipEl);
    }
    box.appendChild(chipRow);
  }
  if (failure.hint) {
    box.appendChild(el('div', 'braid-err-hint braid-mono', failure.hint));
  }
  const rawBtn = el('button', 'braid-link-btn braid-err-raw-toggle');
  rawBtn.type = 'button';
  rawBtn.dataset.action = 'raw-diagnostics';
  rawBtn.setAttribute('aria-expanded', String(rawOpen));
  rawBtn.textContent = rawOpen ? tr.errRawDiagnosticsHide : tr.errRawDiagnosticsShow;
  rawBtn.addEventListener('click', (ev) => {
    ev.stopPropagation();
    onToggleRaw();
  });
  box.appendChild(rawBtn);
  if (rawOpen) {
    box.appendChild(el('pre', 'braid-err-raw braid-mono', failure.payloadText));
  }
  return box;
}
