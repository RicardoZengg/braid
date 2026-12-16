/* Board query/reply cards: memoised viewports, expand bars and raw/recovery modes. */
function createBoardQa(ctx) {
  const { state, t, adapter } = ctx;

  function createQaCardRecord(kind, jobId, blockKey, isReply) {
    const card = el('div', 'braid-qa-card');
    card.dataset.kind = kind;

    const head = el('div', 'braid-qa-head');
    const badge = el('span', 'braid-qa-badge');
    const glyph = el('span', 'braid-qa-glyph');
    glyph.dataset.kind = kind;
    if (!isReply) glyph.appendChild(svgNode(QUERY_GLYPH_SVG));
    const labelEl = el('span', 'braid-qa-badge-text');
    badge.append(glyph, labelEl);

    const actions = el('div', 'braid-qa-actions');
    const auxBtn = el('button', 'braid-link-btn');
    auxBtn.type = 'button';
    auxBtn.dataset.action = isReply ? 'mode' : 'envelope';
    auxBtn.hidden = !isReply;

    const copyKey = `copy:${blockKey}`;
    const copyBtn = el('button', 'braid-link-btn');
    copyBtn.type = 'button';
    copyBtn.dataset.action = 'copy';

    const envBox = isReply ? null : el('div', 'braid-envelope-box braid-mono');
    if (envBox) envBox.hidden = true;

    const viewport = el('div', 'braid-qa-viewport');
    viewport.dataset.kind = kind;

    // Single unified footer control: loads the full text when the server truncated it, and
    // toggles expand/collapse once everything is loaded.
    const expBar = el('button', 'braid-expand-bar');
    expBar.type = 'button';
    expBar.hidden = true;
    expBar.dataset.action = 'expand';
    expBar.addEventListener('click', (ev) => {
      ev.stopPropagation();
      if (qaRec.truncSig === 'truncated') {
        state.expandedBlocks.add(blockKey);
        void ctx.loadDetail(jobId, true, { full: true });
        return;
      }
      if (state.expandedBlocks.has(blockKey)) state.expandedBlocks.delete(blockKey);
      else state.expandedBlocks.add(blockKey);
      ctx.renderCardById(jobId);
    });

    const qaRec = {
      card,
      glyph,
      labelEl,
      auxBtn,
      copyBtn,
      envBox,
      viewport,
      expBar,
      isReply,
      jobId,
      blockKey,
      copyKey,
      currentText: '',
      glyphTarget: '',
      labelText: '',
      auxSig: '',
      expLabel: '',
      copySig: '',
      textSig: null,
      viewState: '',
      truncSig: '',
    };

    auxBtn.addEventListener('click', (ev) => {
      ev.stopPropagation();
      if (isReply) {
        if (state.rawReplyMode.has(jobId)) state.rawReplyMode.delete(jobId);
        else state.rawReplyMode.add(jobId);
      } else if (state.expandedEnvelopes.has(jobId)) {
        state.expandedEnvelopes.delete(jobId);
      } else {
        state.expandedEnvelopes.add(jobId);
      }
      ctx.renderCardById(jobId);
    });

    copyBtn.addEventListener('click', (ev) => {
      ev.stopPropagation();
      void copyTextSafe(qaRec.currentText).then((ok) => {
        if (ok && !state.destroyed) ctx.markCopied(copyKey);
      });
    });

    actions.append(auxBtn, copyBtn);
    head.append(badge, actions);
    if (envBox) card.append(head, envBox, viewport, expBar);
    else card.append(head, viewport, expBar);
    return qaRec;
  }

  function updateQaCardRecord(qaRec, text, meta) {
    const tr = t();
    const safeText = String(text || '');
    qaRec.currentText = safeText;

    if (qaRec.isReply) {
      const targetId = (meta && meta.targetId) || DEFAULT_TARGET_ID;
      if (qaRec.glyphTarget !== targetId) {
        qaRec.glyph.textContent = '';
        qaRec.glyph.appendChild(
          svgNode(TARGET_PIXEL_SVGS[targetId] || TARGET_PIXEL_SVGS[DEFAULT_TARGET_ID])
        );
        qaRec.glyphTarget = targetId;
      }
    }

    const nextLabel = (meta && meta.label) || (qaRec.isReply ? tr.replyLabel : tr.queryLabel);
    if (qaRec.labelText !== nextLabel) {
      qaRec.labelEl.textContent = nextLabel;
      qaRec.labelText = nextLabel;
    }

    const isRawMode = qaRec.isReply && state.rawReplyMode.has(qaRec.jobId);
    if (qaRec.isReply) {
      const auxLabel = isRawMode ? tr.modeRendered : tr.modeRaw;
      const nextAuxSig = `mode:${isRawMode}:${auxLabel}`;
      if (qaRec.auxSig !== nextAuxSig) {
        qaRec.auxSig = nextAuxSig;
        qaRec.auxBtn.hidden = false;
        qaRec.auxBtn.dataset.active = String(isRawMode);
        qaRec.auxBtn.textContent = auxLabel;
      }
    } else {
      const hasEnv = Boolean(meta && meta.hasEnvelope && meta.envelope);
      const envOpen = hasEnv && state.expandedEnvelopes.has(qaRec.jobId);
      const auxLabel = envOpen ? tr.envelopeHide : tr.envelopeShow;
      const nextAuxSig = `env:${hasEnv}:${envOpen}:${auxLabel}`;
      if (qaRec.auxSig !== nextAuxSig) {
        qaRec.auxSig = nextAuxSig;
        qaRec.auxBtn.hidden = !hasEnv;
        qaRec.auxBtn.dataset.active = String(envOpen);
        qaRec.auxBtn.textContent = auxLabel;
      }
      if (qaRec.envBox) {
        qaRec.envBox.hidden = !envOpen;
        if (envOpen) qaRec.envBox.textContent = meta.envelope;
      }
    }

    const failure = qaRec.isReply && !isRawMode ? parseJobFailureReply(safeText) : null;
    const long = failure
      ? false
      : qaRec.isReply
        ? isLongBlock(safeText, 8, 360)
        : isLongBlock(safeText, 5, 220);
    const isExp = state.expandedBlocks.has(qaRec.blockKey);

    const showTrunc = Boolean(
      meta && meta.truncated && !meta.isFull && adapter && typeof adapter.fetchDetail === 'function'
    );
    const fullBusy = state.fullLoading.has(qaRec.jobId);
    qaRec.truncSig = showTrunc ? 'truncated' : '';
    qaRec.expBar.hidden = !(showTrunc || long);
    if (showTrunc || long) {
      const expandWord = qaRec.isReply ? tr.expandText : tr.expandPrompt;
      const nextExpLabel = fullBusy
        ? tr.loadingFull
        : showTrunc
          ? `${tr.expandPrompt} ▾`
          : isExp
            ? `${tr.collapseText} ▴`
            : `${expandWord} ▾`;
      if (qaRec.expLabel !== nextExpLabel) {
        qaRec.expBar.textContent = nextExpLabel;
        qaRec.expLabel = nextExpLabel;
      }
      qaRec.expBar.disabled = fullBusy;
    }

    const copied = state.copiedKeys.has(qaRec.copyKey);
    const copyLabel = copied ? tr.copiedInline : tr.copyText;
    const nextCopySig = `${copied}:${copyLabel}`;
    if (qaRec.copySig !== nextCopySig) {
      qaRec.copySig = nextCopySig;
      qaRec.copyBtn.dataset.copied = String(copied);
      qaRec.copyBtn.textContent = '';
      if (copied) {
        qaRec.copyBtn.append(svgNode(CHECK_INLINE_SVG), el('span', '', copyLabel));
      } else {
        qaRec.copyBtn.appendChild(el('span', '', copyLabel));
      }
    }

    const nextState = !long ? 'short' : isExp ? 'expanded' : 'collapsed';
    if (qaRec.viewState !== nextState) {
      qaRec.viewport.dataset.state = nextState;
      qaRec.viewState = nextState;
      if (nextState !== 'expanded') {
        qaRec.viewport.scrollTop = 0;
      }
    }

    const rawOpen = failure && state.expandedDiagnostics.has(qaRec.blockKey);
    const renderKey = qaRec.isReply
      ? `${isRawMode ? 'raw' : failure ? `err:${rawOpen}` : 'md'}:${state.lang}:${safeText}`
      : safeText;
    if (qaRec.textSig !== renderKey) {
      const prevTop = qaRec.viewport.scrollTop || 0;
      if (qaRec.isReply) {
        let contentNode;
        if (isRawMode) {
          contentNode = el('pre', 'braid-md-raw', safeText);
        } else if (failure) {
          contentNode = buildFailureCallout(failure, tr, rawOpen, () => {
            if (state.expandedDiagnostics.has(qaRec.blockKey)) {
              state.expandedDiagnostics.delete(qaRec.blockKey);
            } else {
              state.expandedDiagnostics.add(qaRec.blockKey);
            }
            ctx.renderCardById(qaRec.jobId);
          });
        } else {
          contentNode = renderFormattedMarkdown(safeText, {
            copyLabel: tr.copyText,
            copiedLabel: tr.copiedInline,
          });
        }
        if (typeof qaRec.viewport.replaceChildren === 'function') {
          qaRec.viewport.replaceChildren(contentNode);
        } else {
          qaRec.viewport.textContent = '';
          qaRec.viewport.appendChild(contentNode);
        }
      } else {
        qaRec.viewport.textContent = safeText;
      }
      if (nextState === 'expanded' && prevTop > 0) {
        qaRec.viewport.scrollTop = prevTop;
      }
      qaRec.textSig = renderKey;
    }
  }

  return { createQaCardRecord, updateQaCardRecord };
}
