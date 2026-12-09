/* Inspector banners: lifecycle stepper, approval gate, verification and recovery diagnostics. */
function buildLifecycleStepper(job, tr) {
  const status = String((job && job.status) || 'running');
  const isRunning = status === 'running' || status === 'queued';
  const isDone = status === 'done';
  const isAttention = status === 'attention';
  const isErr = status === 'error' || status === 'crashed';
  const isCanceled = status === 'canceled' || status === 'cancelled';
  const finalLabel = isAttention
    ? tr.insStepAttention || tr.insStepError
    : isErr
      ? tr.insStepError
      : isCanceled
        ? tr.insStepCanceled
        : tr.insStepDone;
  const finalState = isRunning
    ? 'pending'
    : isDone
      ? 'done'
      : isAttention
        ? 'attention'
        : isErr
          ? 'error'
          : 'muted';

  const steps = [
    { label: tr.insStepDispatched, state: 'done' },
    { label: tr.insStepRunning, state: isRunning ? 'active' : 'done' },
    {
      label: tr.insStepResult,
      state: isRunning ? 'pending' : isDone ? 'done' : isErr ? 'error' : 'muted',
    },
    { label: finalLabel, state: finalState },
  ];
  const bar = el('div', 'braid-stepper');
  steps.forEach((step, idx) => {
    if (idx > 0) {
      const conn = el('span', 'braid-stepper-line');
      if (step.state === 'done' || step.state === 'active') conn.classList.add('is-lit');
      bar.appendChild(conn);
    }
    const item = el('div', `braid-stepper-node is-${step.state}`);
    const dot = el('span', 'braid-stepper-dot');
    dot.textContent = step.state === 'done' ? '✓' : step.state === 'error' ? '!' : '';
    item.appendChild(dot);
    item.appendChild(el('span', 'braid-stepper-label', step.label));
    bar.appendChild(item);
  });
  return bar;
}

function extractUsageSummary(job) {
  const u = job && job.usage && typeof job.usage === 'object' ? job.usage : null;
  if (!u) return null;
  const input = u.input_tokens ?? u.inputTokens ?? u.prompt_tokens ?? u.promptTokens ?? null;
  const output =
    u.output_tokens ?? u.outputTokens ?? u.completion_tokens ?? u.completionTokens ?? null;
  const cached =
    u.cached_input_tokens ??
    u.cached_tokens ??
    u.cache_read_input_tokens ??
    u.cachedTokens ??
    u.cacheReadTokens ??
    null;
  if (input === null && output === null && cached === null) return null;
  return { input, output, cached };
}

function formatStatusWord(status, tr) {
  if (status === 'running' || status === 'queued') return tr.insStepRunning;
  if (status === 'done') return tr.insStepDone;
  if (status === 'attention') return tr.insStepAttention || tr.insStepError;
  if (status === 'canceled' || status === 'cancelled') return tr.insStepCanceled;
  return tr.insStepError;
}

function describeRecoveryCopy({ job, rec, failure, tr }) {
  const status = String((job && job.status) || '');
  const isAttention = status === 'attention';
  const reason = String((job && job.reason) || (failure && failure.reason) || '');
  const isTimeout = /timeout/iu.test(reason);
  const suggested = rec && rec.suggested_timeout ? String(rec.suggested_timeout) : '';
  const atCeiling = Boolean(rec && rec.at_timeout_ceiling);
  if (job && job.target === 'flow') {
    return {
      isAttention,
      title: isAttention ? tr.recFlowTitle : tr.recErrorTitle,
      desc: isAttention ? tr.recFlowDesc : (failure && failure.headline) || tr.recErrorDesc,
    };
  }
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
  const {
    st,
    adapter,
    activeTrajectoryId,
    render,
    emitCmd,
    getEnabledAgents,
    onSelectJobId,
    onChanged,
  } = ctx;

  function renderApprovalBanner(tr) {
    const wf = (st.detail && st.detail.workflow) || (st.job && st.job.workflow) || null;
    if (!wf || wf.phase !== 'waiting_approval') return null;
    const waitingStage = (Array.isArray(wf.stages) ? wf.stages : []).find(
      (s) => s.phase === 'waiting_approval'
    );
    const stageKey = (waitingStage && waitingStage.key) || wf.waiting_stage || 'next';
    const bar = el('div', 'braid-approval-bar');
    const head = el('div', 'braid-approval-head');
    const copy = el('div', 'braid-approval-copy');
    copy.appendChild(el('div', 'braid-approval-title', tr.approvalWaitingTitle(stageKey)));
    copy.appendChild(el('div', 'braid-ins-muted', tr.approvalWaitingSub));
    head.appendChild(copy);
    if (adapter && adapter.approveWorkflowStage) {
      const btn = el(
        'button',
        'braid-ins-btn is-primary',
        st.approving ? tr.approvingStageBtn : tr.approveStageBtn
      );
      btn.type = 'button';
      btn.disabled = st.approving;
      btn.setAttribute('data-approve-stage', stageKey);
      btn.addEventListener('click', () => void ctx.handleApproveStage(stageKey));
      head.appendChild(btn);
    }
    bar.appendChild(head);

    const ev = st.detail && st.detail.workflow_approval_evidence;
    if (ev) {
      const evBox = el('div', 'braid-approval-evidence');
      evBox.setAttribute('data-approval-evidence', 'true');
      const prev = ev.previous_stage;
      if (prev) {
        evBox.appendChild(
          el('div', 'braid-approval-ev-title', tr.approvalPrevStageLabel(prev.title || prev.key))
        );
        if (Array.isArray(prev.tasks) && prev.tasks.length > 0) {
          const tList = el('div', 'braid-approval-ev-tasks');
          for (const tk of prev.tasks) {
            const tRow = el('div', 'braid-approval-ev-task');
            const tTop = el('div', 'braid-approval-ev-task-top');
            if (tk.target) tTop.appendChild(brandIcon(tk.target, 13));
            const labelBtn = el(
              tk.job_id && typeof onSelectJobId === 'function' ? 'button' : 'span',
              'braid-approval-ev-task-name braid-mono',
              `${tk.task_key}${tk.model ? ` · ${shortModelLabel(tk.model)}` : ''}`
            );
            if (tk.job_id && typeof onSelectJobId === 'function') {
              labelBtn.type = 'button';
              labelBtn.addEventListener('click', () => onSelectJobId(tk.job_id));
            }
            tTop.appendChild(labelBtn);
            tTop.appendChild(el('span', 'braid-pill-tag braid-mono', tk.status || 'done'));
            if (tk.verification) {
              const v = tk.verification;
              const isStale = v.freshness === 'stale';
              const tone = !v.ok ? 'is-fail' : isStale ? 'is-stale' : 'is-pass';
              const vTxt = !v.ok
                ? tr.verifyFailedBadge
                : isStale
                  ? tr.verifyStaleBadge
                  : tr.verifyPassedBadge;
              const vPill = el('span', `braid-verify-badge ${tone}`, vTxt);
              vPill.title = v.command || '';
              tTop.appendChild(vPill);
            }
            tRow.appendChild(tTop);
            if (tk.summary_excerpt) {
              tRow.appendChild(el('div', 'braid-approval-ev-excerpt', tk.summary_excerpt));
            }
            tList.appendChild(tRow);
          }
          evBox.appendChild(tList);
        }
        const files = Array.isArray(ev.changed_files) ? ev.changed_files : [];
        if (files.length > 0) {
          const totalFiles = Number(ev.changed_files_total) || files.length;
          const fRow = el('div', 'braid-approval-ev-files');
          fRow.appendChild(el('span', 'braid-ins-muted', tr.approvalChangedFilesLabel(totalFiles)));
          for (const fp of files.slice(0, 8)) {
            fRow.appendChild(el('span', 'braid-pill-tag braid-mono', fp));
          }
          if (totalFiles > 8) {
            fRow.appendChild(el('span', 'braid-ins-muted', `+${totalFiles - 8}`));
          }
          evBox.appendChild(fRow);
        }
      } else {
        evBox.appendChild(el('div', 'braid-ins-muted', tr.approvalNoPriorStage));
      }
      bar.appendChild(evBox);
    }
    return bar;
  }

  function renderVerificationBanner(tr) {
    const v = (st.detail && st.detail.verification) || (st.job && st.job.verification) || null;
    if (!v) return null;
    const freshness = (st.detail && st.detail.verification_freshness) || null;
    const isStale = freshness === 'stale';
    const tone = !v.ok ? 'is-fail' : isStale ? 'is-stale' : 'is-pass';
    const badgeText = !v.ok
      ? `${tr.verifyFailedBadge} (exit ${v.exit_code})`
      : isStale
        ? tr.verifyStaleBadge
        : tr.verifyPassedBadge;
    const box = el('div', `braid-verify-banner ${tone}`);
    box.setAttribute('data-verify-state', !v.ok ? 'fail' : isStale ? 'stale' : 'pass');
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
    const isFlow = st.job.target === 'flow';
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
    if (isFlow) {
      const wf = (st.detail && st.detail.workflow) || st.job.workflow || null;
      if (wf && wf.phase !== 'done') {
        const resBtn = el('button', 'braid-ins-btn is-primary', tr.recContinue);
        resBtn.type = 'button';
        resBtn.addEventListener('click', () => emitCmd(`braid flow resume ${st.job.id}`));
        actions.appendChild(resBtn);
      }
      const rerunCmd =
        (rec && rec.rerun) ||
        `braid flow ${st.job.flow_specifier || st.job.model || '<flow>'} --prompt "..."`;
      const rerunBtn = el('button', 'braid-ins-btn', tr.recRetrySame);
      rerunBtn.type = 'button';
      rerunBtn.addEventListener('click', () => emitCmd(rerunCmd));
      actions.appendChild(rerunBtn);
      box.appendChild(actions);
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
    if (st.job.conversation_id) {
      const canDirect = Boolean(adapter && typeof adapter.continueJob === 'function');
      const contLabel = suggested ? tr.recContinueWithTimeout(suggested) : tr.recContinue;
      const contBtn = el('button', 'braid-ins-btn is-primary', contLabel);
      contBtn.type = 'button';
      contBtn.disabled = Boolean(st.dispatchingAction);
      contBtn.addEventListener('click', async () => {
        if (!canDirect) {
          emitCmd((rec && rec.continue) || buildContinueCmd(st.job));
          return;
        }
        st.dispatchingAction = true;
        render();
        try {
          const res = await adapter.continueJob({
            id: st.job.id,
            prompt: 'Continue after inspecting partial workspace changes.',
            timeout: (rec && rec.suggested_timeout) || undefined,
            trajectoryId: activeTrajectoryId(),
          });
          if (res && res.ok) {
            showBraidToast(tr.quickFollowupSentToast, 'ok');
            if (typeof onChanged === 'function') onChanged(res.job_id);
          } else {
            showBraidToast((res && res.error) || tr.diffReviewErrToast, 'error');
          }
        } catch (err) {
          showBraidToast((err && err.message) || tr.diffReviewErrToast, 'error');
        } finally {
          st.dispatchingAction = false;
          if (!st.destroyed) render();
        }
      });
      actions.appendChild(contBtn);
    }
    const canRestart = Boolean(adapter && typeof adapter.restartJob === 'function');
    const retryLabel =
      !st.job.conversation_id && suggested ? tr.recRetryWithTimeout(suggested) : tr.recRetrySame;
    const retryPrimary = certainty === 'definite' && !st.job.conversation_id;
    const retryBtn = el('button', `braid-ins-btn${retryPrimary ? ' is-primary' : ''}`, retryLabel);
    retryBtn.type = 'button';
    retryBtn.disabled = Boolean(st.dispatchingAction);
    retryBtn.addEventListener('click', async () => {
      if (!canRestart) {
        emitCmd((rec && rec.restart) || `braid restart ${st.job.id}`);
        return;
      }
      st.dispatchingAction = true;
      render();
      try {
        const res = await adapter.restartJob({
          id: st.job.id,
          timeout: (rec && rec.suggested_timeout) || undefined,
          trajectoryId: activeTrajectoryId(),
        });
        if (res && res.ok) {
          showBraidToast(tr.directRestartSentToast, 'ok');
          if (typeof onChanged === 'function') onChanged(res.job_id);
        } else {
          showBraidToast((res && res.error) || tr.diffReviewErrToast, 'error');
        }
      } catch (err) {
        showBraidToast((err && err.message) || tr.diffReviewErrToast, 'error');
      } finally {
        st.dispatchingAction = false;
        if (!st.destroyed) render();
      }
    });
    actions.appendChild(retryBtn);

    const alts = enabledAgentAlternatives(st.job.target, getEnabledAgents());
    if (alts.length > 0) {
      const swBtn = el('button', 'braid-ins-btn', tr.recSwitchAgent);
      swBtn.type = 'button';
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
        b.disabled = Boolean(st.dispatchingAction);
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

  // A stalled job still reads "running": cancel first, then restart (a live pid would race us).
  async function cancelAndRetryStalled(tr) {
    if (st.dispatchingAction) return;
    st.dispatchingAction = true;
    const jobId = st.job.id;
    const opts = { trajectoryId: activeTrajectoryId() };
    try {
      const canCancel = adapter && typeof adapter.cancelJob === 'function';
      const cancelRes = canCancel ? await adapter.cancelJob(jobId, opts) : null;
      // A failed cancel must never fall through to restart: that would run two workers at once.
      if (cancelRes && cancelRes.ok === false) {
        showBraidToast(cancelRes.error || cancelRes.message || tr.diffReviewErrToast, 'error');
        return;
      }
      if (adapter && typeof adapter.restartJob === 'function') {
        const res = await adapter.restartJob({ id: jobId, ...opts });
        if (res && res.ok) {
          showBraidToast(tr.directRestartSentToast, 'ok');
          if (typeof onChanged === 'function') onChanged(res.job_id);
        } else showBraidToast((res && res.error) || tr.diffReviewErrToast, 'error');
        return;
      }
      emitCmd(`braid restart ${jobId}`);
    } catch (err) {
      showBraidToast((err && err.message) || tr.diffReviewErrToast, 'error');
    } finally {
      st.dispatchingAction = false;
    }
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

  /** Inline reconnecting notice, stalled intervention strip and the high-context banner meter. */
  function renderLiveNotices(tr) {
    const out = [];
    const reconnecting = renderReconnectingNotice(st.job, st.detail, tr);
    if (reconnecting) out.push(reconnecting);
    const stalled = renderStalledStrip(st.job, st.detail, tr, {
      onViewLog: () => openTab('trace'),
      onCancelRetry: () => void cancelAndRetryStalled(tr),
      onHandoff: openHandoff,
    });
    if (stalled) out.push(stalled);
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
    renderApprovalBanner,
    renderVerificationBanner,
    renderRecoveryBanner,
    renderLiveNotices,
  };
}
