/* Inspector banners: approval gate, verification and recovery diagnostics. */

function describeRecoveryCopy({ job, rec, failure, tr }) {
  const status = String((job && job.status) || '');
  const isAttention = status === 'attention';
  const reason = String((job && job.reason) || (failure && failure.reason) || '');
  const isTimeout = /timeout/iu.test(reason);
  const suggested = rec && rec.suggested_timeout ? String(rec.suggested_timeout) : '';
  const atCeiling = Boolean(rec && rec.at_timeout_ceiling);
  if (isAttention && isTimeout) {
    return {
      isAttention: true,
      title: tr.recAttentionTimeoutTitle,
      desc: job.conversation_id
        ? tr.recAttentionTimeoutDesc(suggested, atCeiling)
        : tr.recAttentionTimeoutNoConvDesc(suggested),
    };
  }
  if (isAttention) {
    return { isAttention: true, title: tr.recAttentionTitle, desc: tr.recAttentionDesc };
  }
  const errDesc = (failure && failure.headline) || reason || tr.recErrorDesc;
  return { isAttention: false, title: tr.recErrorTitle, desc: errDesc };
}

function renderRecoveryDiagnosticsFoot(failure, tr, rawOpen, onToggleRaw) {
  const foot = el('div', 'braid-rec-foot');
  const rawBtn = el('button', 'braid-link-btn braid-err-raw-toggle');
  rawBtn.type = 'button';
  rawBtn.dataset.action = 'raw-diagnostics';
  rawBtn.setAttribute('aria-expanded', String(rawOpen));
  rawBtn.textContent = rawOpen ? tr.errRawDiagnosticsHide : tr.errRawDiagnosticsShow;
  rawBtn.addEventListener('click', (ev) => {
    ev.stopPropagation();
    onToggleRaw();
  });
  foot.appendChild(rawBtn);
  if (rawOpen) {
    if (failure.chips.length > 0) {
      const chipRow = el('div', 'braid-err-chips');
      for (const chip of failure.chips) {
        const chipEl = el('span', 'braid-err-chip');
        chipEl.appendChild(el('span', 'braid-err-chip-key', chip.label));
        chipEl.appendChild(el('span', 'braid-err-chip-val braid-mono', chip.value));
        chipRow.appendChild(chipEl);
      }
      foot.appendChild(chipRow);
    }
    if (failure.hint) {
      foot.appendChild(el('div', 'braid-err-hint braid-mono', failure.hint));
    }
    foot.appendChild(el('pre', 'braid-err-raw braid-mono', failure.payloadText));
  }
  return foot;
}

function createInspectorBanners(ctx) {
  const { st, adapter, render, emitCmd, getEnabledAgents, getUiPrefs, onChanged } = ctx;

  function renderVerificationBanner(tr) {
    const v = (st.detail && st.detail.verification) || (st.job && st.job.verification) || null;
    if (!v) return null;
    const freshness = (st.detail && st.detail.verification_freshness) || null;
    const { state } = verificationTone(v, freshness);
    const tone = `is-${state}`;
    const badgeText = verificationBadgeText(v, freshness, tr);
    const box = el('div', `braid-verify-banner ${tone}`);
    box.setAttribute('data-verify-state', state);
    const row = el('div', 'braid-verify-row');
    row.appendChild(el('span', `braid-verify-badge ${tone}`, badgeText));
    row.appendChild(el('code', 'braid-verify-cmd braid-mono', v.command || ''));
    if (v.duration_ms !== undefined) {
      row.appendChild(el('span', 'braid-ins-muted braid-mono', formatClockDuration(v.duration_ms)));
    }
    box.appendChild(row);
    if (v.stdout_tail) {
      const det = el('details', 'braid-verify-details');
      det.appendChild(el('summary', 'braid-ins-muted', tr.verifyLogsToggle));
      det.appendChild(el('pre', 'braid-ins-raw braid-mono', v.stdout_tail));
      box.appendChild(det);
    }
    return box;
  }

  function renderRecoveryBanner(tr, failure) {
    const status = String((st.job && st.job.status) || '');
    const isErr = status === 'error' || status === 'crashed' || status === 'attention';
    if (!isErr) return null;
    const diag = st.detail && st.detail.diagnostics;
    const rec = (diag && diag.recovery) || (failure && failure.recovery) || null;
    const certainty = st.job.failure_certainty || (diag && diag.failure_certainty) || null;
    const copy = describeRecoveryCopy({ job: st.job, rec, failure, tr });
    const box = el(
      'div',
      copy.isAttention ? 'braid-rec-banner is-attention' : 'braid-rec-banner is-error'
    );
    box.setAttribute('data-braid-recovery-tone', copy.isAttention ? 'attention' : 'error');
    const head = el('div', 'braid-rec-head');
    const top = el('div', 'braid-rec-top');
    top.appendChild(el('span', 'braid-rec-dot'));
    top.appendChild(el('strong', 'braid-rec-title', copy.title));
    head.appendChild(top);
    if (copy.desc) head.appendChild(el('div', 'braid-rec-msg', String(copy.desc)));
    box.appendChild(head);
    attachCertaintyNote(box, certainty, tr, { onViewDiff: () => openTab('diff') });
    const actions = el('div', 'braid-rec-actions');
    const suggested = rec && rec.suggested_timeout ? String(rec.suggested_timeout) : '';
    if (st.job.conversation_id) {
      const canDirect = Boolean(adapter && typeof adapter.continueJob === 'function');
      const contLabel = suggested ? tr.recContinueWithTimeout(suggested) : tr.recContinue;
      const contBtn = el('button', 'braid-ins-btn is-primary', contLabel);
      contBtn.type = 'button';
      if (ctx.recoveryBlocked('continue'))
        contBtn.title = recoveryMessage(ctx.recoveryBlocked('continue'), tr);
      contBtn.disabled = Boolean(ctx.recoveryBlocked('continue')) || Boolean(st.dispatchingAction);
      contBtn.addEventListener('click', async () => {
        if (Boolean(ctx.recoveryBlocked('continue')) || st.dispatchingAction) return;
        if (!canDirect) {
          emitCmd((rec && rec.continue) || buildContinueCmd(st.job));
          return;
        }
        const current = ctx.beginAction();
        render();
        try {
          const res = await adapter.continueJob({
            id: st.job.id,
            prompt: 'Continue after inspecting partial workspace changes.',
            timeout: (rec && rec.suggested_timeout) || undefined,
            ...recoveryTarget(st.job, st.detail),
          });
          if (!current()) return;
          if (res && res.ok) {
            showBraidToast(tr.quickFollowupSentToast, 'ok');
            if (typeof onChanged === 'function') onChanged(res.job_id);
          } else {
            showBraidToast((res && res.error) || tr.diffReviewErrToast, 'error');
          }
        } catch (err) {
          if (!current()) return;
          showBraidToast((err && err.message) || tr.diffReviewErrToast, 'error');
        } finally {
          if (current()) {
            st.dispatchingAction = null;
            render();
          }
        }
      });
      actions.appendChild(contBtn);
    }
    const canRestart = Boolean(adapter && typeof adapter.restartJob === 'function');
    const retryLabel =
      !st.job.conversation_id && suggested ? tr.recRetryWithTimeout(suggested) : tr.recRetrySame;
    const retryPrimary =
      certainty === 'definite' && !st.job.conversation_id && !ctx.recoveryBlocked('restart');
    const retryBtn = el('button', `braid-ins-btn${retryPrimary ? ' is-primary' : ''}`, retryLabel);
    retryBtn.type = 'button';
    if (ctx.recoveryBlocked('restart'))
      retryBtn.title = recoveryMessage(ctx.recoveryBlocked('restart'), tr);
    retryBtn.disabled = Boolean(ctx.recoveryBlocked('restart')) || Boolean(st.dispatchingAction);
    retryBtn.addEventListener('click', async () => {
      if (Boolean(ctx.recoveryBlocked('restart')) || st.dispatchingAction) return;
      if (!canRestart) {
        emitCmd((rec && rec.restart) || `braid restart ${st.job.id}`);
        return;
      }
      const current = ctx.beginAction();
      render();
      try {
        const res = await adapter.restartJob({
          id: st.job.id,
          timeout: (rec && rec.suggested_timeout) || undefined,
          ...recoveryTarget(st.job, st.detail),
        });
        if (!current()) return;
        if (res && res.ok) {
          showBraidToast(tr.directRestartSentToast, 'ok');
          if (typeof onChanged === 'function') onChanged(res.job_id);
        } else {
          showBraidToast((res && res.error) || tr.diffReviewErrToast, 'error');
        }
      } catch (err) {
        if (!current()) return;
        showBraidToast((err && err.message) || tr.diffReviewErrToast, 'error');
      } finally {
        if (current()) {
          st.dispatchingAction = null;
          render();
        }
      }
    });
    actions.appendChild(retryBtn);

    const alts = enabledAgentAlternatives(st.job.target, getEnabledAgents(), getUiPrefs());
    if (alts.length > 0) {
      const swBtn = el('button', 'braid-ins-btn', tr.recSwitchAgent);
      swBtn.type = 'button';
      if (ctx.recoveryBlocked('handoff'))
        swBtn.title = recoveryMessage(ctx.recoveryBlocked('handoff'), tr);
      swBtn.disabled = Boolean(ctx.recoveryBlocked('handoff'));
      swBtn.setAttribute('data-action', 'switch-agent');
      swBtn.addEventListener('click', () => {
        st.showRetryMenu = !st.showRetryMenu;
        render();
      });
      actions.appendChild(swBtn);
    }
    box.appendChild(actions);

    if (st.showRetryMenu && alts.length > 0) {
      const altRow = el('div', 'braid-rec-alts');
      for (const alt of alts) {
        const b = el('button', 'braid-mini-btn', `→ ${alt}`);
        b.type = 'button';
        b.disabled = Boolean(ctx.recoveryBlocked('handoff')) || Boolean(st.dispatchingAction);
        b.setAttribute('data-retry-agent', alt);
        b.addEventListener('click', () => void ctx.triggerHandoffTo(alt));
        altRow.appendChild(b);
      }
      box.appendChild(altRow);
    }
    if (failure && !st.rawReply) {
      box.appendChild(
        renderRecoveryDiagnosticsFoot(failure, tr, Boolean(st.rawDiagOpen), () => {
          st.rawDiagOpen = !st.rawDiagOpen;
          render();
        })
      );
    }
    return box;
  }

  function openTab(tab) {
    st.activeTab = tab;
    if (tab === 'diff') void ctx.ensureDiff();
    render();
  }

  function openHandoff() {
    st.showHandoffMenu = true;
    render();
  }

  // A stalled job still reads "running": cancel first, then restart so a live worker cannot race
  // a second execution. Keep this compatibility action alongside the read-only steer preview.
  async function cancelAndRetryStalled(tr) {
    if (st.dispatchingAction || ctx.recoveryBlocked('cancel') || ctx.recoveryBlocked('restart'))
      return;
    const current = ctx.beginAction();
    const target = recoveryTarget(st.job, st.detail);
    render();
    try {
      const cancelRes =
        adapter && typeof adapter.cancelJob === 'function'
          ? await adapter.cancelJob(st.job.id, target)
          : null;
      if (!current()) return;
      if (!cancelRes?.ok) {
        showBraidToast(cancelRes?.error || cancelRes?.message || tr.diffReviewErrToast, 'error');
        return;
      }
      if (adapter && typeof adapter.restartJob === 'function') {
        const res = await adapter.restartJob({ id: st.job.id, ...target });
        if (!current()) return;
        if (res && res.ok) {
          showBraidToast(tr.directRestartSentToast, 'ok');
          if (typeof onChanged === 'function') onChanged(res.job_id);
        } else showBraidToast((res && res.error) || tr.diffReviewErrToast, 'error');
        return;
      }
      emitCmd(`braid restart ${st.job.id}`);
    } catch (err) {
      if (current()) showBraidToast((err && err.message) || tr.diffReviewErrToast, 'error');
    } finally {
      if (current()) {
        st.dispatchingAction = null;
        render();
      }
    }
  }

  /** Inline reconnecting notice, stalled intervention strip and the high-context banner meter. */
  function renderLiveNotices(tr) {
    const out = [];
    const reconnecting = renderReconnectingNotice(st.job, st.detail, tr);
    if (reconnecting) out.push(reconnecting);
    // A quiet remote LLM is legitimately thinking: show a calm note, never the harsh stall strip.
    const slowSignal =
      (st.job && st.job.stall_signal) ||
      (st.detail && st.detail.progress && st.detail.progress.stall_signal) ||
      null;
    if (slowSignal && slowSignal.kind === 'slow_thinking') {
      const note = el('div', 'braid-live-notice is-slow');
      note.setAttribute('data-live-notice', 'slow-thinking');
      note.appendChild(el('span', 'braid-live-notice-dot'));
      const copy = el('div', 'braid-live-notice-copy');
      copy.appendChild(el('strong', 'braid-live-notice-title', tr.liveStateSlowThinking));
      if (typeof tr.liveSlowThinkingNotice === 'function') {
        copy.appendChild(
          el(
            'span',
            'braid-live-notice-text',
            tr.liveSlowThinkingNotice(slowSignal.silence_seconds)
          )
        );
      }
      note.appendChild(copy);
      out.push(note);
    } else if (!reconnecting) {
      const stalled = renderStalledStrip(st.job, st.detail, tr, {
        onViewLog: () => openTab('trace'),
        // 绑定执行的恢复操作不能拿取消前的版本重启；先复查终态，再显式选择重启。
        onCancelRetry: st.job.recovery ? null : () => void cancelAndRetryStalled(tr),
        onHandoff: st.job.recovery ? null : openHandoff,
        onSteer: () => ctx.root.querySelector('.braid-followup-input')?.focus(),
      });
      if (stalled) out.push(stalled);
    }
    const ctxWin = resolveContextWindow(st.job, st.detail);
    if (ctxWin && ctxWin.suggest_handoff && !st.asideOpen) {
      const meter = renderContextWatermarkBar(ctxWin, tr, {
        compact: true,
        onHandoff: handoffAction(st.job, openHandoff),
      });
      if (meter) out.push(meter);
    }
    return out;
  }

  return {
    renderVerificationBanner,
    renderRecoveryBanner,
    renderLiveNotices,
  };
}
